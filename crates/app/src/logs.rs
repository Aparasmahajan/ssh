//! Open log files for the Logs module (CLAUDE.md §9). The engine is
//! `opspilot-core-log`; this keeps the open files and runs everything on the
//! blocking pool: reading through a memory map can fault pages in from disk,
//! which must never happen on the UI thread (§13.1).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use opspilot_core_log::{Found, LogFile};
use serde::Serialize;

type Shared = Arc<RwLock<LogFile>>;

fn open_logs() -> &'static Mutex<HashMap<u32, Shared>> {
    static LOGS: OnceLock<Mutex<HashMap<u32, Shared>>> = OnceLock::new();
    LOGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get(id: u32) -> Result<Shared, String> {
    open_logs().lock().map_err(|_| "log registry poisoned")?.get(&id).cloned().ok_or_else(|| format!("no open log {id}"))
}

fn threads() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get())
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

/// Map the file and index it in the background. Returns at once: the first
/// lines are served before the index exists (§4: first paint < 120 ms).
pub fn open(path: &str) -> Result<Status, String> {
    let resolved = opspilot_core_store::paths::resolve(path);
    let log = LogFile::open(std::path::Path::new(&resolved))?;
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let st = status(id, &resolved, &log);
    let shared = Arc::new(RwLock::new(log));
    open_logs().lock().map_err(|_| "log registry poisoned")?.insert(id, Arc::clone(&shared));
    std::thread::Builder::new()
        .name("opspilot-log-index".into())
        .spawn(move || {
            if let Ok(mut l) = shared.write() {
                l.index(threads());
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(st)
}

/// Current size and line count; with `follow`, picks up growth (and a
/// rotated or truncated file) first.
pub fn poll(id: u32, path: String, follow: bool) -> Result<Status, String> {
    let shared = get(id)?;
    if follow {
        // Skip, rather than wait, while the first index is still running.
        if let Ok(mut l) = shared.try_write() {
            if l.is_indexed() {
                l.refresh(threads())?;
            }
        }
    }
    let l = shared.read().map_err(|_| "log poisoned")?;
    Ok(status(id, &path, &l))
}

pub fn lines(id: u32, from: u64, count: usize) -> Result<Vec<String>, String> {
    let shared = get(id)?;
    let l = shared.read().map_err(|_| "log poisoned")?;
    Ok(l.window(from, count.min(1000)))
}

pub fn search(id: u32, query: String, regex: bool, ignore_case: bool) -> Result<Found, String> {
    let shared = get(id)?;
    let l = shared.read().map_err(|_| "log poisoned")?;
    l.search(&query, regex, ignore_case, 10_000, threads())
}

pub fn close(id: u32) -> Result<(), String> {
    open_logs().lock().map_err(|_| "log registry poisoned")?.remove(&id);
    Ok(())
}
