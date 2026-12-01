//! Large log files (CLAUDE.md §9).
//!
//! - The file is **mmap'd**, never read whole: first paint touches only the
//!   pages it shows.
//! - A **sparse line index** holds the byte offset of every [`STRIDE`]th line:
//!   ~390 KB for 50 M lines. A window of lines is one index lookup and at most
//!   `STRIDE - 1` newline skips.
//! - The index is built in **parallel** over newline-aligned chunks, on the
//!   caller's thread (the app runs it off the UI thread). Until it finishes,
//!   lines are still served by scanning from the start.
//! - Building is split into [`LogFile::plan_index`] (`&self`, all the work)
//!   and [`LogFile::apply_index`] (`&mut self`, an append). Behind a
//!   `RwLock`, the scan holds only a read lock, so lines keep being served
//!   while a large file indexes; the write lock lasts as long as the append.
//! - **Search** is `memmem` for literals and the regex lazy DFA otherwise,
//!   in parallel over the same chunks, matches mapped to line numbers and
//!   capped.
//! - **Follow**: growth is indexed incrementally; a file that shrank or was
//!   replaced (rotation) is reopened from scratch.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use memmap2::Mmap;

/// Lines between index anchors.
pub const STRIDE: u64 = 1024;
/// Bytes of one line returned for display; the rest is cut (a minified JSON
/// line can be megabytes).
pub const MAX_LINE: usize = 4096;

/// Bumped on every open, so a plan made for one opening of a path is never
/// applied to a later one (rotation reopens under the same path).
static GENERATION: AtomicU64 = AtomicU64::new(1);

/// Anchors and counts for the bytes `from..to`, computed by
/// [`LogFile::plan_index`] without changing the file.
#[derive(Debug)]
pub struct IndexPlan {
    generation: u64,
    from: u64,
    to: u64,
    anchors: Vec<u64>,
    lines: u64,
    at_line_start: bool,
}

pub struct LogFile {
    path: PathBuf,
    file: File,
    map: Option<Mmap>,
    /// Which opening this is (see [`GENERATION`]).
    generation: u64,
    /// Identity of the file opened, to notice rotation.
    ino: u64,
    /// `index[k]` is the byte offset where line `k * STRIDE` starts.
    index: Vec<u64>,
    /// Lines whose start is known (complete lines, plus a trailing partial
    /// line if the file does not end in a newline).
    lines: u64,
    /// Bytes indexed so far.
    indexed: u64,
    /// The last indexed byte was a newline (or nothing indexed yet), so the
    /// next byte starts a line.
    at_line_start: bool,
}

impl LogFile {
    /// Map the file. Does not index: call [`LogFile::index`] (off the UI
    /// thread). O(1).
    pub fn open(path: &Path) -> Result<LogFile, String> {
        let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if !meta.is_file() {
            return Err(format!("{}: not a regular file", path.display()));
        }
        let mut log = LogFile {
            path: path.to_path_buf(),
            file,
            map: None,
            generation: GENERATION.fetch_add(1, Ordering::Relaxed),
            ino: inode(&meta),
            index: Vec::new(),
            lines: 0,
            indexed: 0,
            at_line_start: true,
        };
        log.remap()?;
        Ok(log)
    }

    fn remap(&mut self) -> Result<(), String> {
        let len = self.file.metadata().map_err(|e| e.to_string())?.len();
        // An empty file cannot be mapped on every platform.
        self.map = if len == 0 {
            None
        } else {
            // SAFETY: the map is read-only. Another process truncating the
            // file underneath it would fault on access; `refresh` checks the
            // size first and reopens on shrink, which bounds that window to a
            // race no log viewer can close (the same holds for `less`).
            Some(unsafe { Mmap::map(&self.file) }.map_err(|e| format!("{}: {e}", self.path.display()))?)
        };
        Ok(())
    }

    fn bytes(&self) -> &[u8] {
        self.map.as_deref().unwrap_or(&[])
    }

    pub fn size(&self) -> u64 {
        self.bytes().len() as u64
    }

    /// Lines indexed so far (all of them once [`LogFile::is_indexed`]).
    pub fn lines(&self) -> u64 {
        self.lines
    }

    pub fn is_indexed(&self) -> bool {
        self.indexed == self.size()
    }

    /// Index whatever is not indexed yet. Parallel over `threads` chunks.
    /// O(new bytes / threads).
    pub fn index(&mut self, threads: usize) {
        if let Some(plan) = self.plan_index(threads) {
            self.apply_index(plan);
        }
    }

    /// The work of [`LogFile::index`], without changing anything: `None` if
    /// everything mapped is indexed. O(new bytes / threads).
    pub fn plan_index(&self, threads: usize) -> Option<IndexPlan> {
        let data = self.bytes();
        let start = self.indexed as usize;
        if start >= data.len() {
            return None;
        }
        let tail = &data[start..];
        let chunks = split_at_newlines(tail, threads.max(1));
        // Pass 1: newlines per chunk.
        let counts: Vec<u64> = std::thread::scope(|s| {
            let hs: Vec<_> = chunks.iter().map(|c| s.spawn(move || memchr::memchr_iter(b'\n', c).count() as u64)).collect();
            hs.into_iter().map(|h| h.join().unwrap_or(0)).collect()
        });
        // Line number of the first line starting in each chunk.
        let mut first = Vec::with_capacity(chunks.len());
        let mut lines = self.lines;
        let mut line_start = self.at_line_start;
        let mut offset = start as u64;
        for (c, &n) in chunks.iter().zip(&counts) {
            first.push((lines, line_start, offset));
            // A chunk starting at a line start opens one line; each newline
            // except a final one opens another.
            let opens = line_start as u64 + n - (c.last() == Some(&b'\n')) as u64;
            lines += opens;
            line_start = c.last() == Some(&b'\n');
            offset += c.len() as u64;
        }
        // Pass 2: anchors, i.e. starts of lines whose number is a multiple
        // of STRIDE.
        let per_chunk: Vec<Vec<u64>> = std::thread::scope(|s| {
            let hs: Vec<_> = chunks
                .iter()
                .zip(&first)
                .map(|(c, &(l0, starts, off))| s.spawn(move || anchors_in(c, l0, starts, off)))
                .collect();
            hs.into_iter().map(|h| h.join().unwrap_or_default()).collect()
        });
        Some(IndexPlan {
            generation: self.generation,
            from: start as u64,
            to: data.len() as u64,
            anchors: per_chunk.concat(),
            lines,
            at_line_start: data.last() == Some(&b'\n'),
        })
    }

    /// Apply a plan from [`LogFile::plan_index`]. Refused (false) if the file
    /// was reopened or indexed further since the plan was made; plan again.
    /// Growth in between is fine: the planned prefix is unchanged, and the
    /// rest is the next plan's. O(anchors in the plan).
    pub fn apply_index(&mut self, plan: IndexPlan) -> bool {
        if plan.generation != self.generation || plan.from != self.indexed || plan.to > self.size() {
            return false;
        }
        self.index.extend(plan.anchors);
        self.lines = plan.lines;
        self.indexed = plan.to;
        self.at_line_start = plan.at_line_start;
        true
    }

    /// Byte offset where line `n` starts, if it exists. Uses the index as far
    /// as it goes, then scans. O(STRIDE) with a complete index.
    fn line_offset(&self, n: u64) -> Option<usize> {
        let data = self.bytes();
        let k = ((n / STRIDE) as usize).min(self.index.len().saturating_sub(1));
        let (mut line, mut at) = match self.index.get(k) {
            Some(&o) => (k as u64 * STRIDE, o as usize),
            None => (0, 0),
        };
        if data.is_empty() {
            return None;
        }
        while line < n {
            let nl = memchr::memchr(b'\n', &data[at..])?;
            at += nl + 1;
            line += 1;
            if at >= data.len() {
                return None;
            }
        }
        Some(at)
    }

    /// The line containing byte `at`: the nearest anchor at or before it
    /// (binary search), then newlines counted from there. O(log anchors +
    /// one stride of bytes).
    fn line_of(&self, at: usize) -> u64 {
        let k = self.index.partition_point(|&o| o as usize <= at).saturating_sub(1);
        let (line, from) = self.index.get(k).map_or((0, 0), |&o| (k as u64 * STRIDE, o as usize));
        line + count_newlines(&self.bytes()[from..at])
    }

    /// Lines `from .. from + count`, lossy UTF-8, each cut at [`MAX_LINE`]
    /// bytes, trailing CR removed. O(STRIDE + bytes returned).
    pub fn window(&self, from: u64, count: usize) -> Vec<String> {
        let data = self.bytes();
        let mut out = Vec::with_capacity(count);
        let Some(mut at) = self.line_offset(from) else { return out };
        while out.len() < count && at < data.len() {
            let end = memchr::memchr(b'\n', &data[at..]).map_or(data.len(), |n| at + n);
            let mut line = &data[at..end];
            if line.last() == Some(&b'\r') {
                line = &line[..line.len() - 1];
            }
            let cut = &line[..line.len().min(MAX_LINE)];
            out.push(String::from_utf8_lossy(cut).into_owned());
            at = end + 1;
        }
        out
    }

    /// Search the indexed part. Literal unless `regex`; `ignore_case` for
    /// both. Returns matching line numbers (ascending, at most `cap`), and
    /// the total count of matching lines.
    pub fn search(&self, query: &str, regex: bool, ignore_case: bool, cap: usize, threads: usize) -> Result<Found, String> {
        let started = Instant::now();
        if query.is_empty() {
            return Ok(Found::default());
        }
        let data = &self.bytes()[..self.indexed as usize];
        let pattern = if regex { query.to_string() } else { regex::escape(query) };
        // A literal search without case folding is memmem: SIMD, sublinear.
        let literal = (!regex && !ignore_case).then(|| memchr::memmem::Finder::new(query.as_bytes()).into_owned());
        let re = if literal.is_none() {
            Some(
                regex::bytes::RegexBuilder::new(&pattern)
                    .case_insensitive(ignore_case)
                    // A plain-text query in ASCII folds ASCII case only: same
                    // answers on log text (Unicode folding adds only oddities
                    // like the Kelvin sign for K), and a far smaller automaton
                    // that keeps the literal prefilter. Regex mode keeps full
                    // Unicode, where `\w` must match `é`.
                    .unicode(regex || !query.is_ascii())
                    .multi_line(true)
                    .size_limit(32 << 20)
                    .build()
                    .map_err(|e| e.to_string())?,
            )
        } else {
            None
        };
        let chunks = split_at_newlines(data, threads.max(1));
        // Each worker returns byte offsets of matching lines (up to `cap`)
        // and its exact count; no newline counting over the whole file.
        let mut offsets_at = Vec::with_capacity(chunks.len());
        let mut off = 0usize;
        for c in &chunks {
            offsets_at.push(off);
            off += c.len();
        }
        // First line of each chunk: one anchor lookup each.
        let first_lines: Vec<u64> = offsets_at.iter().map(|&o| self.line_of(o)).collect();
        let per: Vec<(Vec<u64>, u64)> = std::thread::scope(|s| {
            let hs: Vec<_> = chunks
                .iter()
                .zip(&first_lines)
                .map(|(c, &l0)| {
                    let (lit, re) = (literal.as_ref(), re.as_ref());
                    s.spawn(move || match_lines(c, l0, lit, re, cap))
                })
                .collect();
            hs.into_iter().map(|h| h.join().unwrap_or_default()).collect()
        });
        let mut found = Found::default();
        for (lines, total) in per {
            found.total += total;
            for l in lines {
                if found.lines.len() < cap {
                    found.lines.push(l);
                }
            }
        }
        found.truncated = found.total > found.lines.len() as u64;
        found.ms = started.elapsed().as_secs_f64() * 1000.0;
        Ok(found)
    }

    /// Follow the file: index growth, or reopen if it shrank or was replaced
    /// (log rotation). Returns true if anything changed.
    pub fn refresh(&mut self, threads: usize) -> Result<bool, String> {
        let changed = self.refresh_map()?;
        if changed {
            self.index(threads);
        }
        Ok(changed)
    }

    /// The cheap half of [`LogFile::refresh`]: remap growth, or reopen a file
    /// that shrank or was replaced, without indexing. True if anything
    /// changed, after which [`LogFile::plan_index`] has work to do. O(1).
    pub fn refresh_map(&mut self) -> Result<bool, String> {
        let meta = match std::fs::metadata(&self.path) {
            Ok(m) => m,
            Err(_) => return Ok(false), // rotated away, not yet recreated
        };
        if inode(&meta) != self.ino || meta.len() < self.size() {
            *self = LogFile::open(&self.path)?;
            return Ok(true);
        }
        if meta.len() == self.size() {
            return Ok(false);
        }
        self.remap()?;
        Ok(true)
    }
}

#[derive(Debug, Default, Clone, PartialEq, serde::Serialize)]
pub struct Found {
    pub lines: Vec<u64>,
    pub total: u64,
    pub truncated: bool,
    pub ms: f64,
}

/// Split into about `n` pieces, each ending just after a newline (except the
/// last). O(n) newline searches.
fn split_at_newlines(data: &[u8], n: usize) -> Vec<&[u8]> {
    let mut out = Vec::with_capacity(n);
    let target = (data.len() / n).max(64 * 1024);
    let mut at = 0;
    while at < data.len() {
        let want = (at + target).min(data.len());
        let end = if want == data.len() {
            want
        } else {
            memchr::memchr(b'\n', &data[want..]).map_or(data.len(), |p| want + p + 1)
        };
        out.push(&data[at..end]);
        at = end;
    }
    out
}

/// Starts of lines numbered `≡ 0 (mod STRIDE)` in `c`, whose first line is
/// `l0` if `starts`, as absolute offsets from `off`.
fn anchors_in(c: &[u8], l0: u64, starts: bool, off: u64) -> Vec<u64> {
    let mut out = Vec::new();
    let mut line = l0;
    if starts {
        if line % STRIDE == 0 {
            out.push(off);
        }
        line += 1;
    }
    for p in memchr::memchr_iter(b'\n', c) {
        let next = p + 1;
        // A newline ending the chunk opens a line that belongs to the next
        // chunk (or to no one, at end of file).
        if next < c.len() {
            if line % STRIDE == 0 {
                out.push(off + next as u64);
            }
            line += 1;
        }
    }
    out
}

/// Matching lines in one chunk whose first line is `l0`: (line numbers of the
/// first `cap`, number of matching lines). A line counts once however often
/// it matches. Newlines are counted only between recorded matches, here in
/// the worker: converting each offset from its index anchor instead measured
/// 300 ms for 10,000 hits in 1 GB. O(chunk).
fn match_lines(
    c: &[u8],
    l0: u64,
    lit: Option<&memchr::memmem::Finder<'static>>,
    re: Option<&regex::bytes::Regex>,
    cap: usize,
) -> (Vec<u64>, u64) {
    let mut offs = Vec::new();
    let mut total = 0u64;
    // End of the line of the last counted match: later matches before it
    // are on the same line.
    let mut line_end = 0usize;
    // Line number at byte `scanned` of the chunk.
    let (mut line, mut scanned) = (l0, 0usize);
    let mut hit = |at: usize, line_end: &mut usize, offs: &mut Vec<u64>, total: &mut u64| {
        if at < *line_end {
            return;
        }
        *total += 1;
        if offs.len() < cap {
            line += count_newlines(&c[scanned..at]);
            scanned = at;
            offs.push(line);
        }
        *line_end = memchr::memchr(b'\n', &c[at..]).map_or(c.len(), |n| at + n + 1);
    };
    match (lit, re) {
        // memmem can jump straight to the next line.
        (Some(f), _) => {
            let mut pos = 0;
            while let Some(m) = f.find(&c[pos..]) {
                hit(pos + m, &mut line_end, &mut offs, &mut total);
                pos = line_end.max(pos + m + 1);
                if pos >= c.len() {
                    break;
                }
            }
        }
        // One pass of the regex engine: restarting it per line (find_at)
        // measured 2x slower.
        (None, Some(re)) => {
            for m in re.find_iter(c) {
                hit(m.start(), &mut line_end, &mut offs, &mut total);
            }
        }
        _ => {}
    }
    (offs, total)
}

/// Newlines in `b`. A plain byte compare the compiler vectorises: several
/// GB/s, faster than iterating memchr matches when lines are short.
fn count_newlines(b: &[u8]) -> u64 {
    b.iter().filter(|&&x| x == b'\n').count() as u64
}

#[cfg(unix)]
fn inode(m: &std::fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    m.ino()
}

#[cfg(not(unix))]
fn inode(_: &std::fs::Metadata) -> u64 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp(name: &str, body: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("opspilot-log-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("app.log");
        std::fs::write(&p, body).unwrap();
        p
    }

    fn numbered(n: usize) -> String {
        (0..n).map(|i| format!("line {i}\n")).collect()
    }

    #[test]
    fn windows_are_right_everywhere_including_across_anchors() {
        let p = temp("win", numbered(5000).as_bytes());
        let mut log = LogFile::open(&p).unwrap();
        // Before indexing, lines are still served (by scanning).
        assert_eq!(log.window(0, 2), vec!["line 0", "line 1"]);
        log.index(4);
        assert!(log.is_indexed());
        assert_eq!(log.lines(), 5000);
        for from in [0u64, 1, 1023, 1024, 1025, 2047, 2048, 4999] {
            let w = log.window(from, 3);
            let want: Vec<String> = (from..(from + 3).min(5000)).map(|i| format!("line {i}")).collect();
            assert_eq!(w, want, "window at {from}");
        }
        assert!(log.window(5000, 3).is_empty());
    }

    #[test]
    fn crlf_blank_lines_and_a_missing_final_newline() {
        let p = temp("edge", b"a\r\n\r\nb\n\nlast");
        let mut log = LogFile::open(&p).unwrap();
        log.index(2);
        assert_eq!(log.lines(), 5);
        assert_eq!(log.window(0, 10), vec!["a", "", "b", "", "last"]);
    }

    #[test]
    fn a_parallel_index_matches_a_sequential_one() {
        // Lines of varying length so chunk splits land mid-stride.
        let body: String = (0..200_000).map(|i| format!("{i} {}\n", "x".repeat(i % 37))).collect();
        let p = temp("par", body.as_bytes());
        let mut a = LogFile::open(&p).unwrap();
        a.index(1);
        let mut b = LogFile::open(&p).unwrap();
        b.index(8);
        assert_eq!(a.lines(), 200_000);
        assert_eq!((a.lines(), &a.index), (b.lines(), &b.index));
        assert_eq!(b.window(123_456, 1), vec![format!("123456 {}", "x".repeat(123_456 % 37))]);
    }

    #[test]
    fn search_finds_lines_by_literal_and_regex_with_a_cap_and_a_true_total() {
        let body: String = (0..10_000).map(|i| if i % 100 == 7 { format!("{i} ERROR disk full\n") } else { format!("{i} ok\n") }).collect();
        let p = temp("search", body.as_bytes());
        let mut log = LogFile::open(&p).unwrap();
        log.index(4);
        let f = log.search("ERROR", false, false, 1000, 4).unwrap();
        assert_eq!(f.total, 100);
        assert_eq!(&f.lines[..3], &[7, 107, 207]);
        assert!(!f.truncated);
        let f = log.search("error", false, true, 1000, 4).unwrap();
        assert_eq!(f.total, 100, "case folding");
        let f = log.search(r"^\d*7 ERROR", true, false, 1000, 4).unwrap();
        assert_eq!(f.total, 100);
        let f = log.search("ok", false, false, 10, 4).unwrap();
        assert_eq!((f.lines.len(), f.total, f.truncated), (10, 9_900, true));
        // Two matches on one line count once.
        let p2 = temp("twice", b"a a\nb\na\n");
        let mut l2 = LogFile::open(&p2).unwrap();
        l2.index(1);
        assert_eq!(l2.search("a", false, false, 10, 1).unwrap().lines, vec![0, 2]);
        assert!(log.search("(", true, false, 10, 1).is_err(), "a bad regex is an error");
    }

    #[test]
    fn a_plan_applies_once_and_never_to_a_reopened_file() {
        let p = temp("plan", numbered(3000).as_bytes());
        let mut log = LogFile::open(&p).unwrap();
        let plan = log.plan_index(4).unwrap();
        // Planning changed nothing: lines are still served by scanning.
        assert_eq!((log.lines(), log.is_indexed()), (0, false));
        assert_eq!(log.window(2999, 1), vec!["line 2999"]);
        assert!(log.apply_index(plan));
        let mut whole = LogFile::open(&p).unwrap();
        whole.index(1);
        assert_eq!((log.lines(), &log.index), (whole.lines(), &whole.index));
        assert!(log.plan_index(4).is_none(), "nothing left to plan");

        // Growth between plan and apply: the planned prefix still applies,
        // and the next plan covers the rest.
        let mut log = LogFile::open(&p).unwrap();
        let plan = log.plan_index(2).unwrap();
        std::fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(b"line 3000\n").unwrap();
        assert!(log.refresh_map().unwrap());
        assert!(log.apply_index(plan));
        assert!(!log.is_indexed());
        log.index(2);
        assert_eq!((log.lines(), log.window(3000, 1)), (3001, vec!["line 3000".to_string()]));

        // Applied twice, or applied after a reopen: refused.
        let mut log = LogFile::open(&p).unwrap();
        let plan = log.plan_index(2).unwrap();
        let again = log.plan_index(2).unwrap();
        assert!(log.apply_index(plan));
        assert!(!log.apply_index(again), "already indexed past it");
        let old = LogFile::open(&p).unwrap().plan_index(2).unwrap();
        std::fs::write(&p, b"rotated\n").unwrap();
        let mut log = LogFile::open(&p).unwrap();
        assert!(!log.apply_index(old), "a plan from another opening");
        log.index(1);
        assert_eq!(log.window(0, 5), vec!["rotated"]);
    }

    #[test]
    fn follow_handles_growth_truncation_and_rotation() {
        let p = temp("follow", numbered(10).as_bytes());
        let mut log = LogFile::open(&p).unwrap();
        log.index(2);
        assert!(!log.refresh(2).unwrap(), "nothing changed");
        std::fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(&numbered(15).as_bytes()[70..]).unwrap();
        assert!(log.refresh(2).unwrap());
        assert_eq!(log.lines(), 15);
        assert_eq!(log.window(14, 1), vec!["line 14"]);
        // Truncated: start over.
        std::fs::write(&p, b"fresh\n").unwrap();
        assert!(log.refresh(2).unwrap());
        assert_eq!((log.lines(), log.window(0, 5)), (1, vec!["fresh".to_string()]));
        // Rotated: a new file under the same name.
        let rotated = p.with_extension("log.1");
        std::fs::rename(&p, &rotated).unwrap();
        std::fs::write(&p, b"new 1\nnew 2\n").unwrap();
        assert!(log.refresh(2).unwrap());
        assert_eq!(log.window(0, 5), vec!["new 1", "new 2"]);
    }
}

/// §4's rows: "Open 1 GB log, first paint < 120 ms" and "Regex search, 1 GB
/// log, warm index < 80 ms". `cargo test -p opspilot-core-log --release --
/// --ignored --nocapture`. Writes (and removes) a 1 GB file in the temp dir.
#[cfg(test)]
mod bench {
    use super::*;
    use std::io::Write;

    #[test]
    #[ignore = "benchmark: writes a 1 GB file"]
    fn one_gigabyte() {
        let p = std::env::temp_dir().join(format!("opspilot-log-bench-{}.log", std::process::id()));
        {
            let mut w = std::io::BufWriter::with_capacity(8 << 20, std::fs::File::create(&p).unwrap());
            let mut i = 0u64;
            let mut written = 0u64;
            while written < 1 << 30 {
                let level = if i % 997 == 0 { "ERROR" } else if i % 31 == 0 { "WARN " } else { "INFO " };
                let line = format!("2026-11-28T12:{:02}:{:02}.{:03}Z {level} worker-{} request id={i:016x} took {}ms path=/api/v1/items/{}\n", (i / 60) % 60, i % 60, i % 1000, i % 16, i % 500, i % 10_000);
                w.write_all(line.as_bytes()).unwrap();
                written += line.len() as u64;
                i += 1;
            }
        }
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
        let t = Instant::now();
        let mut log = LogFile::open(&p).unwrap();
        let first = log.window(0, 60);
        let paint = t.elapsed();
        assert_eq!(first.len(), 60);
        let t = Instant::now();
        log.index(threads);
        let index = t.elapsed();
        let t = Instant::now();
        let _ = log.window(log.lines() / 2, 60);
        let mid = t.elapsed();
        let lit = log.search("id=00000000000a4b2c", false, false, 10_000, threads).unwrap();
        let re = log.search(r"ERROR worker-\d+ request id=[0-9a-f]+ took 4\d\dms", true, false, 10_000, threads).unwrap();
        let ci = log.search("error", false, true, 10_000, threads).unwrap();
        println!("1 GiB, {} lines, {threads} threads", log.lines());
        println!("  open + first window: {paint:?}   (budget 120 ms)");
        println!("  full index:          {index:?}  ({} anchors, {} KB)", log.index.len(), log.index.len() * 8 / 1024);
        println!("  window mid-file:     {mid:?}");
        println!("  literal search:      {:.1} ms, {} hits", lit.ms, lit.total);
        println!("  regex search:        {:.1} ms, {} hits   (budget 80 ms)", re.ms, re.total);
        println!("  ignore-case search:  {:.1} ms, {} hits", ci.ms, ci.total);
        let _ = std::fs::remove_file(&p);
    }
}

