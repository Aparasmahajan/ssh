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
//! - **Filter**: a search can also keep only lines of chosen severities
//!   ([`level`]), read from the level word near the start of the line.
//! - **Time**: [`LogFile::seek_time`] binary-searches the line index for an
//!   ISO-8601 timestamp, assuming (like every log) that time only goes up.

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
        self.filter(&Filter { query, regex, ignore_case, levels: 0 }, cap, threads)
    }

    /// Lines matching `f.query` (if any) whose severity is one of `f.levels`
    /// (if any), over the indexed part. Line numbers ascending, at most
    /// `cap`, plus the true total. Parallel over `threads` chunks:
    /// O(bytes / threads) with a query (one engine pass per chunk, the level
    /// read only on matching lines), O(lines / threads) for levels alone.
    pub fn filter(&self, f: &Filter, cap: usize, threads: usize) -> Result<Found, String> {
        let started = Instant::now();
        if f.query.is_empty() && f.levels == 0 {
            return Ok(Found::default());
        }
        let data = &self.bytes()[..self.indexed as usize];
        let (literal, re) = if f.query.is_empty() {
            (None, None)
        } else {
            let query = f.query;
            let pattern = if f.regex { query.to_string() } else { regex::escape(query) };
            // A literal search without case folding is memmem: SIMD, sublinear.
            let literal = (!f.regex && !f.ignore_case).then(|| memchr::memmem::Finder::new(query.as_bytes()).into_owned());
            let re = if literal.is_none() {
                Some(
                    regex::bytes::RegexBuilder::new(&pattern)
                        .case_insensitive(f.ignore_case)
                        // A plain-text query in ASCII folds ASCII case only: same
                        // answers on log text (Unicode folding adds only oddities
                        // like the Kelvin sign for K), and a far smaller automaton
                        // that keeps the literal prefilter. Regex mode keeps full
                        // Unicode, where `\w` must match `é`.
                        .unicode(f.regex || !query.is_ascii())
                        .multi_line(true)
                        .size_limit(32 << 20)
                        .build()
                        .map_err(|e| e.to_string())?,
                )
            } else {
                None
            };
            (literal, re)
        };
        let chunks = split_at_newlines(data, threads.max(1));
        // Each worker returns line numbers of matching lines (up to `cap`)
        // and its exact count; no newline counting over the whole file.
        let mut offsets_at = Vec::with_capacity(chunks.len());
        let mut off = 0usize;
        for c in &chunks {
            offsets_at.push(off);
            off += c.len();
        }
        // First line of each chunk: one anchor lookup each.
        let first_lines: Vec<u64> = offsets_at.iter().map(|&o| self.line_of(o)).collect();
        let levels = f.levels;
        let per: Vec<(Vec<u64>, u64)> = std::thread::scope(|s| {
            let hs: Vec<_> = chunks
                .iter()
                .zip(&first_lines)
                .map(|(c, &l0)| {
                    let (lit, re) = (literal.as_ref(), re.as_ref());
                    s.spawn(move || {
                        if lit.is_none() && re.is_none() {
                            level_lines(c, l0, levels, cap)
                        } else {
                            match_lines(c, l0, lit, re, levels, cap)
                        }
                    })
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

    /// Line `n` whole (up to `max` bytes, lossy UTF-8, trailing CR removed),
    /// for a details view: [`LogFile::window`] cuts at [`MAX_LINE`].
    /// O(STRIDE + line length).
    pub fn line(&self, n: u64, max: usize) -> Option<String> {
        let data = self.bytes();
        let at = self.line_offset(n)?;
        let end = memchr::memchr(b'\n', &data[at..]).map_or(data.len(), |e| at + e);
        let mut line = &data[at..end];
        if line.last() == Some(&b'\r') {
            line = &line[..line.len() - 1];
        }
        Some(String::from_utf8_lossy(&line[..line.len().min(max)]).into_owned())
    }

    /// The first line stamped at or after `ts` (ISO 8601, any prefix of
    /// `YYYY-MM-DD HH:MM:SS.fff`; `T` or a space between date and time). Lines
    /// without a timestamp are skipped. Assumes timestamps never go down, as
    /// in any appended log; `None` if every stamped line is earlier, or `ts`
    /// is not a timestamp. A probe looks up to `PROBE` lines ahead for a stamp,
    /// so a longer unstamped run (a huge stack trace) can end the search
    /// early. O(log lines × (STRIDE + PROBE)) on an indexed file.
    pub fn seek_time(&self, ts: &str) -> Option<u64> {
        const PROBE: u64 = 4096;
        let want = normalize_ts(ts.trim().as_bytes())?;
        // The stamp of the first stamped line at or after `n`, within PROBE.
        let stamp_from = |n: u64| -> Option<(u64, [u8; 23], usize)> {
            let data = self.bytes();
            let mut at = self.line_offset(n)?;
            for k in 0..PROBE {
                let end = memchr::memchr(b'\n', &data[at..]).map_or(data.len(), |e| at + e);
                if let Some((t, len)) = timestamp(&data[at..end]) {
                    return Some((n + k, t, len));
                }
                if end >= data.len() {
                    return None;
                }
                at = end + 1;
            }
            None
        };
        let earlier = |t: &[u8; 23], len: usize| t[..len.min(want.1)] < want.0[..len.min(want.1)];
        let (mut lo, mut hi) = (0u64, self.lines);
        // Invariant: every stamped line before `lo` is earlier than `ts`; the
        // answer, if any, is the first stamped line at or after `lo` that is
        // not earlier, and it lies before `hi` or nowhere.
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            match stamp_from(mid) {
                Some((line, t, len)) if earlier(&t, len) => lo = line + 1,
                _ => hi = mid,
            }
        }
        match stamp_from(lo) {
            Some((line, t, len)) if !earlier(&t, len) => Some(line),
            _ => None,
        }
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

/// Severities for [`Filter::levels`], as bits. A line's severity is the first
/// level word in its first [`LEVEL_SPAN`] bytes.
pub mod level {
    pub const ERROR: u8 = 1; // ERROR, ERR, FATAL, CRIT, CRITICAL, PANIC, EMERG, ALERT
    pub const WARN: u8 = 2; // WARN, WARNING
    pub const INFO: u8 = 4; // INFO, NOTICE
    pub const DEBUG: u8 = 8; // DEBUG, TRACE
}

/// Bytes at the start of a line searched for a level word: past a timestamp,
/// a host and a process name, short of the message.
pub const LEVEL_SPAN: usize = 64;

/// What [`LogFile::filter`] keeps. An empty query means "any line"; zero
/// `levels` means "any severity".
pub struct Filter<'a> {
    pub query: &'a str,
    pub regex: bool,
    pub ignore_case: bool,
    pub levels: u8,
}

/// The severity bit of a line, or 0. Words are runs of ASCII letters;
/// case-insensitive. ANSI CSI sequences count as breaks, or `ESC[31mERROR`
/// reads as the word `mERROR`; they do not count toward the span either, so
/// a coloured prefix finds the same word as a plain one. O(LEVEL_SPAN + escape
/// bytes), no allocation.
pub fn level_of(line: &[u8]) -> u8 {
    // The span measured in visible bytes: extend it by the escapes inside.
    let mut visible = 0;
    let mut end = 0;
    while end < line.len() && visible < LEVEL_SPAN {
        if line[end] == 0x1b {
            end = skip_csi(line, end);
        } else {
            visible += 1;
            end += 1;
        }
    }
    let head = &line[..end];
    let mut i = 0;
    while i < head.len() {
        if head[i] == 0x1b {
            i = skip_csi(head, i);
            continue;
        }
        if !head[i].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let start = i;
        while i < head.len() && head[i].is_ascii_alphabetic() {
            i += 1;
        }
        // A word cut by the span might be longer than it looks; skip it.
        if i == head.len() && line.len() > head.len() && line[i].is_ascii_alphabetic() {
            break;
        }
        let w = &head[start..i];
        if w.len() < 3 || w.len() > 8 {
            continue;
        }
        let mut up = [0u8; 8];
        for (d, s) in up.iter_mut().zip(w) {
            *d = s.to_ascii_uppercase();
        }
        let bit = match &up[..w.len()] {
            b"ERROR" | b"ERR" | b"FATAL" | b"CRIT" | b"CRITICAL" | b"PANIC" | b"EMERG" | b"ALERT" => level::ERROR,
            b"WARN" | b"WARNING" => level::WARN,
            b"INFO" | b"NOTICE" => level::INFO,
            b"DEBUG" | b"TRACE" => level::DEBUG,
            _ => 0,
        };
        if bit != 0 {
            return bit;
        }
    }
    0
}

/// Index just past an escape sequence starting at `i` (which holds ESC):
/// `ESC [ params intermediates final` for CSI, else ESC and one byte.
fn skip_csi(b: &[u8], i: usize) -> usize {
    let mut j = i + 1;
    if b.get(j) != Some(&b'[') {
        return (j + 1).min(b.len());
    }
    j += 1;
    while j < b.len() && (0x20..0x40).contains(&b[j]) {
        j += 1;
    }
    (j + 1).min(b.len())
}

/// An ISO-8601-ish stamp normalised to `YYYY-MM-DD HH:MM:SS.fff` and how
/// many of those 23 bytes are present. `T` becomes a space so both
/// separators compare equal. `None` unless it starts with a full date.
fn normalize_ts(b: &[u8]) -> Option<([u8; 23], usize)> {
    // Shape of each position: d = digit, or the literal byte.
    const SHAPE: &[u8; 23] = b"dddd-dd-dd dd:dd:dd.ddd";
    let mut out = [0u8; 23];
    let mut n = 0;
    for (k, &want) in SHAPE.iter().enumerate() {
        let Some(&c) = b.get(k) else { break };
        let c = if k == 10 && c == b'T' { b' ' } else { c };
        let ok = if want == b'd' { c.is_ascii_digit() } else { c == want };
        if !ok {
            break;
        }
        out[k] = c;
        n = k + 1;
    }
    (n >= 10).then_some((out, n))
}

/// The timestamp in a line's first 40 bytes: the first position that starts
/// a full date (so `[2026-12-01 ...`, syslog-free prefixes and `ts=` work).
fn timestamp(line: &[u8]) -> Option<([u8; 23], usize)> {
    let head = &line[..line.len().min(40)];
    (0..head.len().saturating_sub(9)).find_map(|i| {
        let ok = head[i].is_ascii_digit() && (i == 0 || !head[i - 1].is_ascii_digit());
        if ok { normalize_ts(&line[i..]) } else { None }
    })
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
    levels: u8,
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
        let end = memchr::memchr(b'\n', &c[at..]).map_or(c.len(), |n| at + n + 1);
        // Severity: read the start of this line only when asked, so a plain
        // search pays nothing for the feature.
        if levels != 0 {
            let start = memchr::memrchr(b'\n', &c[..at]).map_or(0, |n| n + 1);
            if level_of(&c[start..end]) & levels == 0 {
                *line_end = end;
                return;
            }
        }
        *total += 1;
        if offs.len() < cap {
            line += count_newlines(&c[scanned..at]);
            scanned = at;
            offs.push(line);
        }
        *line_end = end;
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

/// Lines in `c` (first numbered `l0`) whose severity is in `levels`: line
/// numbers up to `cap`, and the true count. O(lines × LEVEL_SPAN).
fn level_lines(c: &[u8], l0: u64, levels: u8, cap: usize) -> (Vec<u64>, u64) {
    let (mut out, mut total) = (Vec::new(), 0u64);
    let (mut at, mut line) = (0usize, l0);
    while at < c.len() {
        let end = memchr::memchr(b'\n', &c[at..]).map_or(c.len(), |n| at + n);
        if level_of(&c[at..end]) & levels != 0 {
            total += 1;
            if out.len() < cap {
                out.push(line);
            }
        }
        line += 1;
        at = end + 1;
    }
    (out, total)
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
    fn level_words_are_found_near_the_start_only() {
        assert_eq!(level_of(b"2026-12-01T10:00:00Z ERROR disk full"), level::ERROR);
        assert_eq!(level_of(b"Dec  1 10:00:00 host app[12]: warning: low"), level::WARN);
        assert_eq!(level_of(b"[info] started"), level::INFO);
        assert_eq!(level_of(b"level=debug msg=x"), level::DEBUG);
        assert_eq!(level_of(b"E0001 TRACE x"), level::DEBUG);
        // Coloured: the escape is a break, not part of the word.
        assert_eq!(level_of(b"2026-12-01 \x1b[31mERROR\x1b[0m refused"), level::ERROR);
        assert_eq!(level_of(b"\x1b[1;33mwarn\x1b[m x"), level::WARN);
        // Escapes do not use up the span: a long coloured prefix still works.
        let prefix = "\x1b[38;2;10;20;30mx\x1b[0m ".repeat(10);
        assert_eq!(level_of(format!("{prefix}INFO y").as_bytes()), level::INFO);
        // Not a level word: part of a longer word, or past LEVEL_SPAN.
        assert_eq!(level_of(b"errors=0 information superinfo"), 0);
        let late = format!("{} ERROR", "x ".repeat(40));
        assert_eq!(level_of(late.as_bytes()), 0);
    }

    #[test]
    fn filter_combines_a_query_with_levels() {
        let body: String = (0..3000)
            .map(|i| match i % 3 {
                0 => format!("{i} ERROR disk {}\n", if i % 2 == 0 { "full" } else { "ok" }),
                1 => format!("{i} WARN disk full\n"),
                _ => format!("{i} INFO all good\n"),
            })
            .collect();
        let p = temp("filter", body.as_bytes());
        let mut log = LogFile::open(&p).unwrap();
        log.index(4);
        let f = |query: &str, levels: u8| log.filter(&Filter { query, regex: false, ignore_case: false, levels }, 100_000, 4).unwrap();
        assert_eq!(f("", level::ERROR).total, 1000, "levels alone");
        assert_eq!(f("", level::ERROR | level::WARN).total, 2000);
        assert_eq!(f("disk full", 0).total, 500 + 1000, "query alone");
        let both = f("disk full", level::ERROR);
        assert_eq!(both.total, 500, "query and level");
        assert!(both.lines.iter().all(|&l| l % 6 == 0));
        assert_eq!(f("", 0), Found::default());
        // The cap holds and the total stays true.
        let capped = log.filter(&Filter { query: "", regex: false, ignore_case: false, levels: level::INFO }, 10, 4).unwrap();
        assert_eq!((capped.lines.len(), capped.total, capped.truncated), (10, 1000, true));
    }

    #[test]
    fn a_whole_line_is_returned_past_the_window_cut() {
        let long = "y".repeat(MAX_LINE + 500);
        let p = temp("long", format!("a\n{long}\r\nb\n").as_bytes());
        let mut log = LogFile::open(&p).unwrap();
        log.index(1);
        assert_eq!(log.window(1, 1)[0].len(), MAX_LINE);
        assert_eq!(log.line(1, 1 << 20).unwrap(), long);
        assert_eq!(log.line(1, 10).unwrap(), "y".repeat(10));
        assert_eq!(log.line(3, 10), None);
    }

    #[test]
    fn seek_time_finds_the_first_line_at_or_after_a_timestamp() {
        let mut body = String::new();
        for i in 0..5000u32 {
            let (m, s) = (i / 60, i % 60);
            body.push_str(&format!("2026-12-01T10:{m:02}:{s:02}.000Z INFO line {i}\n"));
            if i % 7 == 0 {
                body.push_str("    at a stack frame without a stamp\n");
            }
        }
        let p = temp("time", body.as_bytes());
        let mut log = LogFile::open(&p).unwrap();
        log.index(4);
        let text = |n: u64| log.window(n, 1)[0].clone();
        let at = log.seek_time("2026-12-01 10:30:15").unwrap();
        assert!(text(at).ends_with("line 1815"), "{}", text(at));
        // Minute precision, and the T separator.
        assert!(text(log.seek_time("2026-12-01T10:05").unwrap()).ends_with("line 300"));
        // Before everything: the first line. After everything: none.
        assert_eq!(log.seek_time("2020-01-01"), Some(0));
        assert_eq!(log.seek_time("2027-01-01"), None);
        assert_eq!(log.seek_time("yesterday"), None);
        // Stamps after a prefix (`[...]`, `ts=`) are found too.
        let p2 = temp("time2", b"[2026-12-01 09:00:00] a\nts=2026-12-01 10:00:00 b\n");
        let mut l2 = LogFile::open(&p2).unwrap();
        l2.index(1);
        assert_eq!(l2.seek_time("2026-12-01 09:30"), Some(1));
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

