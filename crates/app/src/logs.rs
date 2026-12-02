//! Open log files for the Logs module (CLAUDE.md §9). The engine is
//! `opspilot-core-log`; this keeps the open files and runs everything on the
//! blocking pool: reading through a memory map can fault pages in from disk,
//! which must never happen on the UI thread (§13.1).
//!
//! Lines go to the page as plain text plus colour spans: ANSI escapes are
//! interpreted here by the terminal's own parser and SGR rules
//! (`core_term::Parser`, `style::apply_sgr`), so there is one implementation
//! of colour, not a second one in the page (§9).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use opspilot_core_log::{Filter, Found, LogFile};
use opspilot_core_term::style::{color, flags, Style};
use opspilot_core_term::{Params, Parser, Perform};
use serde::Serialize;

type Shared = Arc<RwLock<LogFile>>;

/// An open log and the filtered view over it, if any: the line numbers the
/// page is showing, in order. Kept here so a filter of millions of lines
/// never crosses IPC; the page asks for windows of it.
struct Open {
    log: Shared,
    view: Mutex<Option<Arc<Vec<u64>>>>,
}

/// Rows a filtered view holds at most: 16 MiB of line numbers. Past it the
/// view says it is truncated rather than growing without bound (§13.1 rule 7).
const VIEW_CAP: usize = 2_000_000;
/// Bytes of one line for the details view (the list cuts at `MAX_LINE`).
const DETAIL_MAX: usize = 1 << 20;

fn open_logs() -> &'static Mutex<HashMap<u32, Arc<Open>>> {
    static LOGS: OnceLock<Mutex<HashMap<u32, Arc<Open>>>> = OnceLock::new();
    LOGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn entry(id: u32) -> Result<Arc<Open>, String> {
    open_logs().lock().map_err(|_| "log registry poisoned")?.get(&id).cloned().ok_or_else(|| format!("no open log {id}"))
}

fn get(id: u32) -> Result<Shared, String> {
    Ok(Arc::clone(&entry(id)?.log))
}

fn view_of(open: &Open) -> Result<Option<Arc<Vec<u64>>>, String> {
    Ok(open.view.lock().map_err(|_| "log view poisoned")?.clone())
}

fn threads() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get())
}

/// Index what is not indexed yet without blocking readers: the scan runs
/// under a read lock, so `lines` and `poll` keep answering, and the write lock
/// is held only to append the result. A plan refused because the file moved
/// on (follow remapped or reopened it) is simply planned again.
fn index_unlocked(shared: &Shared) {
    for _ in 0..8 {
        let plan = match shared.read() {
            Ok(l) => l.plan_index(threads()),
            Err(_) => return,
        };
        let Some(plan) = plan else { return };
        match shared.write() {
            Ok(mut l) => {
                if l.apply_index(plan) && l.is_indexed() {
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

#[derive(Serialize)]
pub struct Status {
    pub id: u32,
    pub path: String,
    pub size: u64,
    /// Lines known so far; all of them once `indexed`.
    pub lines: u64,
    pub indexed: bool,
}

fn status(id: u32, path: &str, log: &LogFile) -> Status {
    Status { id, path: path.to_string(), size: log.size(), lines: log.lines(), indexed: log.is_indexed() }
}

/// Map the file and index it in the background. Returns at once, and the
/// first lines are served while the index builds (§4: first paint < 120 ms).
pub fn open(path: &str) -> Result<Status, String> {
    let resolved = opspilot_core_store::paths::resolve(path);
    let log = LogFile::open(std::path::Path::new(&resolved))?;
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let st = status(id, &resolved, &log);
    let shared = Arc::new(RwLock::new(log));
    let open = Arc::new(Open { log: Arc::clone(&shared), view: Mutex::new(None) });
    open_logs().lock().map_err(|_| "log registry poisoned")?.insert(id, open);
    std::thread::Builder::new()
        .name("opspilot-log-index".into())
        .spawn(move || index_unlocked(&shared))
        .map_err(|e| e.to_string())?;
    Ok(st)
}

/// Current size and line count; with `follow`, picks up growth (and a
/// rotated or truncated file) first.
pub fn poll(id: u32, path: String, follow: bool) -> Result<Status, String> {
    let shared = get(id)?;
    if follow {
        // Skip, rather than wait, while an index is still running. Only the
        // remap takes the write lock; indexing what it found does not.
        let changed = match shared.try_write() {
            Ok(mut l) if l.is_indexed() => l.refresh_map()?,
            _ => false,
        };
        if changed {
            index_unlocked(&shared);
        }
    }
    let l = shared.read().map_err(|_| "log poisoned")?;
    Ok(status(id, &path, &l))
}

/// One line for the page: its number, its text with escapes removed, and
/// colour spans over that text (empty for a line with no escapes, which is
/// almost every line, so the common case costs one `memchr`).
#[derive(Serialize, Debug, PartialEq)]
pub struct Line {
    pub n: u64,
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub spans: Vec<Span>,
}

/// A styled run of `text`, in UTF-16 code units so the page can slice its
/// strings directly. Colours are CSS, resolved with the terminal's palette.
#[derive(Serialize, Debug, PartialEq)]
pub struct Span {
    pub s: u32,
    pub e: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg: Option<String>,
    /// `core_term::style::flags` bits: bold, dim, italic, underline, strike.
    #[serde(skip_serializing_if = "is_zero")]
    pub f: u16,
}

fn is_zero(f: &u16) -> bool {
    *f == 0
}

/// Collects printed text and SGR state from the terminal parser. Every other
/// control (cursor motion, OSC, ...) means nothing in a log line and is
/// dropped. State starts fresh per line: a colour left open by the previous
/// line is not carried, as the previous line may not have been read.
struct Styler {
    text: String,
    units: u32,
    pen: Style,
    run: (u32, Style),
    spans: Vec<Span>,
}

impl Styler {
    fn switch(&mut self) {
        if self.pen == self.run.1 {
            return;
        }
        self.close();
        self.run = (self.units, self.pen);
    }

    fn close(&mut self) {
        let (s, st) = self.run;
        if self.units > s && st != Style::default() {
            self.spans.push(span(s, self.units, st));
        }
    }
}

fn span(s: u32, e: u32, st: Style) -> Span {
    let (mut fg, mut bg) = (st.fg, st.bg);
    let reverse = st.flags & flags::REVERSE != 0;
    if reverse {
        std::mem::swap(&mut fg, &mut bg);
    }
    // Default colours stay unset so the page's own text colour applies,
    // except under reverse video, where "default" must become concrete.
    let css = |c: u32, is_bg: bool| -> Option<String> {
        if c & color::TAG_DEFAULT != 0 && !reverse {
            None
        } else {
            Some(crate::session::css_color(c, is_bg))
        }
    };
    let keep = flags::BOLD | flags::DIM | flags::ITALIC | flags::UNDERLINE | flags::STRIKE;
    // `is_bg` names the plane a colour came FROM: after a swap, the
    // foreground is the old background, and a default resolves as such.
    Span { s, e, fg: css(fg, reverse), bg: css(bg, !reverse), f: st.flags & keep }
}

impl Perform for Styler {
    fn print(&mut self, c: char) {
        self.switch();
        self.text.push(c);
        self.units += c.len_utf16() as u32;
    }

    fn print_ascii(&mut self, bytes: &[u8]) {
        self.switch();
        // The parser's bulk path hands over printable ASCII only.
        self.text.extend(bytes.iter().map(|&b| b as char));
        self.units += bytes.len() as u32;
    }

    fn execute(&mut self, byte: u8) {
        if byte == b'\t' {
            self.print('\t');
        }
    }

    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: u8) {
        if !ignore && action == b'm' && intermediates.is_empty() {
            self.pen = opspilot_core_term::style::apply_sgr(self.pen, params);
        }
    }

    fn esc_dispatch(&mut self, _: &[u8], _: bool, _: u8) {}
    fn osc_dispatch(&mut self, _: &[&[u8]], _: bool) {}
}

/// Text and spans for one raw line. O(line length).
fn style_line(n: u64, raw: String) -> Line {
    if !raw.as_bytes().contains(&0x1b) {
        return Line { n, text: raw, spans: Vec::new() };
    }
    let mut st = Styler { text: String::with_capacity(raw.len()), units: 0, pen: Style::default(), run: (0, Style::default()), spans: Vec::new() };
    Parser::new().advance(&mut st, raw.as_bytes());
    st.close();
    Line { n, text: st.text, spans: st.spans }
}

/// `count` rows from row `from` of what the page shows: the file itself, or
/// the filtered view. O(count × STRIDE).
pub fn lines(id: u32, from: u64, count: usize) -> Result<Vec<Line>, String> {
    let open = entry(id)?;
    let count = count.min(1000);
    let view = view_of(&open)?;
    let l = open.log.read().map_err(|_| "log poisoned")?;
    Ok(match view {
        None => l.window(from, count).into_iter().zip(from..).map(|(raw, n)| style_line(n, raw)).collect(),
        Some(v) => v
            .iter()
            .skip(usize::try_from(from).unwrap_or(usize::MAX))
            .take(count)
            .filter_map(|&n| l.window(n, 1).pop().map(|raw| style_line(n, raw)))
            .collect(),
    })
}

/// Line `n` whole (to 1 MiB), for the details view.
pub fn line(id: u32, n: u64) -> Result<Option<Line>, String> {
    let shared = get(id)?;
    let l = shared.read().map_err(|_| "log poisoned")?;
    Ok(l.line(n, DETAIL_MAX).map(|raw| style_line(n, raw)))
}

#[derive(Serialize)]
pub struct ViewStatus {
    /// Rows in the view (the whole file when unfiltered).
    pub rows: u64,
    /// Matching lines in the file; more than `rows` when truncated.
    pub total: u64,
    pub filtered: bool,
    pub truncated: bool,
    pub ms: f64,
}

/// Show only lines matching `query` (if not empty) with a severity in
/// `levels` (if not zero); both empty shows the whole file again.
pub fn filter(id: u32, query: String, regex: bool, ignore_case: bool, levels: u8) -> Result<ViewStatus, String> {
    let open = entry(id)?;
    let found = {
        let l = open.log.read().map_err(|_| "log poisoned")?;
        if !l.is_indexed() {
            return Err("still indexing, filter in a moment".into());
        }
        if query.is_empty() && levels == 0 {
            *open.view.lock().map_err(|_| "log view poisoned")? = None;
            return Ok(ViewStatus { rows: l.lines(), total: l.lines(), filtered: false, truncated: false, ms: 0.0 });
        }
        l.filter(&Filter { query: &query, regex, ignore_case, levels }, VIEW_CAP, threads())?
    };
    let st = ViewStatus { rows: found.lines.len() as u64, total: found.total, filtered: true, truncated: found.truncated, ms: found.ms };
    *open.view.lock().map_err(|_| "log view poisoned")? = Some(Arc::new(found.lines));
    Ok(st)
}

/// The row of the view at which line `n` is, or the next line after it that
/// is in the view. Unfiltered, the row is the line. O(log rows).
pub fn position(id: u32, n: u64) -> Result<u64, String> {
    let open = entry(id)?;
    Ok(match view_of(&open)? {
        None => n,
        Some(v) => v.partition_point(|&x| x < n) as u64,
    })
}

/// The first line stamped at or after `ts` (ISO 8601), if any.
pub fn seek_time(id: u32, ts: String) -> Result<Option<u64>, String> {
    let shared = get(id)?;
    let l = shared.read().map_err(|_| "log poisoned")?;
    if !l.is_indexed() {
        return Err("still indexing, try again in a moment".into());
    }
    Ok(l.seek_time(&ts))
}

pub fn search(id: u32, query: String, regex: bool, ignore_case: bool) -> Result<Found, String> {
    let shared = get(id)?;
    let l = shared.read().map_err(|_| "log poisoned")?;
    // Search covers indexed bytes only; a partial answer would read as "no
    // matches" in the rest of the file. The panel waits for `indexed` too.
    if !l.is_indexed() {
        return Err("still indexing, search in a moment".into());
    }
    l.search(&query, regex, ignore_case, 10_000, threads())
}

pub fn close(id: u32) -> Result<(), String> {
    open_logs().lock().map_err(|_| "log registry poisoned")?.remove(&id);
    Ok(())
}

/// The point of `index_unlocked`: the first window of a large file comes back
/// while it is still indexing, not after. `cargo test -p opspilot-app --lib
/// logs:: -- --ignored --nocapture`. Writes (and removes) 512 MiB in the temp
/// dir.
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::time::Instant;

    #[test]
    fn ansi_colour_becomes_spans_over_clean_text() {
        let plain = style_line(3, "no escapes here".into());
        assert_eq!((plain.n, plain.text.as_str(), plain.spans.len()), (3, "no escapes here", 0));

        let l = style_line(0, "\x1b[31mred\x1b[0m ok \x1b[1;38;2;1;2;3mbold\x1b[m".into());
        assert_eq!(l.text, "red ok bold");
        assert_eq!(l.spans.len(), 2);
        assert_eq!((l.spans[0].s, l.spans[0].e, l.spans[0].fg.as_deref()), (0, 3, Some("#E5484D")));
        assert_eq!((l.spans[1].s, l.spans[1].e, l.spans[1].fg.as_deref()), (7, 11, Some("#010203")));
        assert_eq!(l.spans[1].f & flags::BOLD, flags::BOLD);

        // Offsets are UTF-16 units: `日本` is two units, `😀` is two.
        let w = style_line(0, "日本😀\x1b[32mx\x1b[0m".into());
        assert_eq!(w.text, "日本😀x");
        assert_eq!((w.spans[0].s, w.spans[0].e), (4, 5));

        // Reverse video swaps, and makes default colours concrete.
        let r = style_line(0, "\x1b[7mrev".into());
        assert_eq!((r.spans[0].fg.as_deref(), r.spans[0].bg.as_deref()), (Some(crate::session::DEFAULT_BG_CSS), Some(crate::session::DEFAULT_FG_CSS)));

        // Non-SGR controls are dropped, tabs kept, colour does not leak in.
        let c = style_line(0, "a\x1b[2Kb\x1b]0;title\x07\tc".into());
        assert_eq!((c.text.as_str(), c.spans.len()), ("ab\tc", 0));
    }

    #[test]
    fn a_filtered_view_pages_by_row_and_maps_lines_to_rows() {
        let p = std::env::temp_dir().join(format!("opspilot-logs-view-{}.log", std::process::id()));
        let body: String = (0..100).map(|i| if i % 10 == 0 { format!("{i} ERROR \x1b[31mbad\x1b[0m\n") } else { format!("{i} INFO fine\n") }).collect();
        std::fs::write(&p, body).unwrap();
        let st = open(p.to_str().unwrap()).unwrap();
        while !poll(st.id, String::new(), false).unwrap().indexed {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        let v = filter(st.id, String::new(), false, false, opspilot_core_log::level::ERROR).unwrap();
        assert_eq!((v.rows, v.total, v.filtered), (10, 10, true));
        let rows = lines(st.id, 2, 3).unwrap();
        assert_eq!(rows.iter().map(|l| l.n).collect::<Vec<_>>(), vec![20, 30, 40]);
        assert_eq!(rows[0].text, "20 ERROR bad");
        assert_eq!(rows[0].spans.len(), 1);
        assert_eq!(position(st.id, 30).unwrap(), 3);
        assert_eq!(position(st.id, 31).unwrap(), 4, "the next line in the view");
        // Text and level together; then back to the whole file.
        assert_eq!(filter(st.id, "9".into(), false, false, opspilot_core_log::level::ERROR).unwrap().rows, 1);
        let all = filter(st.id, String::new(), false, false, 0).unwrap();
        assert_eq!((all.rows, all.filtered), (100, false));
        assert_eq!(lines(st.id, 31, 1).unwrap()[0].n, 31);
        assert_eq!(position(st.id, 31).unwrap(), 31);
        close(st.id).unwrap();
        std::fs::remove_file(&p).unwrap();
    }

    #[test]
    #[ignore = "benchmark: writes a 512 MiB file"]
    fn the_first_window_does_not_wait_for_the_index() {
        let p = std::env::temp_dir().join(format!("opspilot-logs-first-{}.log", std::process::id()));
        {
            let mut w = std::io::BufWriter::with_capacity(8 << 20, std::fs::File::create(&p).unwrap());
            let mut written = 0u64;
            let mut i = 0u64;
            while written < 512 << 20 {
                let line = format!("2026-12-01T10:00:00.000Z INFO worker-{} request id={i:016x} path=/api/v1/items/{}\n", i % 32, i % 977);
                w.write_all(line.as_bytes()).unwrap();
                written += line.len() as u64;
                i += 1;
            }
        }
        let t = Instant::now();
        let st = open(p.to_str().unwrap()).unwrap();
        let first: Vec<String> = lines(st.id, 0, 60).unwrap().into_iter().map(|l| l.text).collect();
        let paint = t.elapsed();
        let indexed_at_paint = get(st.id).unwrap().read().unwrap().is_indexed();
        assert_eq!(first.len(), 60);
        assert!(first[0].contains("id=0000000000000000"));
        // Indexing still finishes, and search waits for it rather than
        // answering from a partial index.
        while !poll(st.id, String::new(), false).unwrap().indexed {
            if search(st.id, "id=".into(), false, false).is_ok() {
                panic!("search answered before the index was complete");
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        let index = t.elapsed();
        assert_eq!(poll(st.id, String::new(), false).unwrap().lines, lines_in(&p));
        println!("512 MiB: first window {paint:?} (indexed then: {indexed_at_paint}), index done at {index:?}");
        close(st.id).unwrap();
        std::fs::remove_file(&p).unwrap();
        assert!(paint.as_millis() < 120, "first window took {paint:?}");
    }

    fn lines_in(p: &std::path::Path) -> u64 {
        std::fs::read(p).unwrap().iter().filter(|&&b| b == b'\n').count() as u64
    }
}
