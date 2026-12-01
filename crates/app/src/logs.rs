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
    open_logs().lock().map_err(|_| "log registry poisoned")?.insert(id, Arc::clone(&shared));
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

pub fn lines(id: u32, from: u64, count: usize) -> Result<Vec<String>, String> {
    let shared = get(id)?;
    let l = shared.read().map_err(|_| "log poisoned")?;
    Ok(l.window(from, count.min(1000)))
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
        let first = lines(st.id, 0, 60).unwrap();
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
