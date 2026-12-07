//! Database commands: saved profiles, open sessions, and result windows.
//!
//! The webview never holds a result set. It asks for the rows it is about to
//! paint (`db_window`), and the rest stays in Arrow columns here (§11).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use opspilot_core_db::model::Window;
use opspilot_core_db::session::{Engine, Session, Target};
use opspilot_core_store::databases::{self, DbProfile};
use serde::Serialize;

use crate::remote::runtime;

struct Open {
    session: Session,
    /// Bumped by every run, so a window that belongs to a superseded query
    /// can be recognised and dropped by the UI.
    seq: AtomicU64,
}

fn sessions() -> &'static Mutex<HashMap<u32, Arc<Open>>> {
    static S: OnceLock<Mutex<HashMap<u32, Arc<Open>>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn get(id: u32) -> Result<Arc<Open>, String> {
    sessions()
        .lock()
        .map_err(|_| "db registry poisoned")?
        .get(&id)
        .cloned()
        .ok_or_else(|| format!("no database session {id}"))
}

/// Run on the network runtime from any async context (see docker.rs).
async fn on_runtime<T: Send + 'static>(
    f: impl std::future::Future<Output = Result<T, String>> + Send + 'static,
) -> Result<T, String> {
    runtime()
        .spawn(f)
        .await
        .map_err(|e| format!("database task failed: {e}"))?
}

/* ---- Profiles -------------------------------------------------------------- */

/// File I/O (and an fsync on save) — never on the UI thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

pub async fn profiles() -> Result<Vec<DbProfile>, String> {
    blocking(databases::load).await
}

pub async fn save_profile(p: DbProfile) -> Result<Vec<DbProfile>, String> {
    blocking(move || databases::upsert(p)).await
}

pub async fn delete_profile(id: String) -> Result<Vec<DbProfile>, String> {
    blocking(move || databases::delete(&id)).await
}

/* ---- Sessions -------------------------------------------------------------- */

#[derive(Serialize)]
pub struct Opened {
    pub session: u32,
    pub label: String,
    pub engine: Engine,
}

fn engine_of(s: &str) -> Result<Engine, String> {
    match s {
        "postgres" => Ok(Engine::Postgres),
        "mysql" => Ok(Engine::Mysql),
        "sqlite" => Ok(Engine::Sqlite),
        other => Err(format!("unknown engine `{other}`")),
    }
}

/// Connect using a saved profile. `password` is the one typed for this
/// connect, used only if the profile has no vault reference.
pub async fn open(profile_id: String, password: Option<String>) -> Result<Opened, String> {
    let p = blocking(databases::load)
        .await?
        .into_iter()
        .find(|p| p.id == profile_id)
        .ok_or_else(|| format!("no saved connection `{profile_id}`"))?;
    let engine = engine_of(&p.engine)?;

    // Resolved here, natively; the secret never crosses IPC (§18.14).
    let password = match p.password_ref.as_deref() {
        Some(r) if !r.is_empty() => {
            // On the blocking pool: opening the vault may ask the OS keychain,
            // blocking IPC that must not run on a tokio worker.
            let r = r.to_string();
            blocking(move || {
                if crate::vault::needs_unlock(&r) {
                    return Err(format!("unlock the vault to use {r}"));
                }
                crate::vault::resolve(&r)
            })
            .await?
        }
        _ => password.filter(|s| !s.is_empty()),
    };
    let path = p
        .path
        .as_deref()
        .map(|s| PathBuf::from(opspilot_core_store::paths::resolve(s)));
    let target = Target {
        engine,
        host: if p.host.is_empty() { "127.0.0.1".into() } else { p.host.clone() },
        port: if p.port == 0 { engine.default_port() } else { p.port },
        user: p.user.clone(),
        password,
        database: p.database.clone(),
        path,
        tls: opspilot_core_db::tls::Tls::parse(p.tls.as_deref().unwrap_or(""))?,
    };
    let session = on_runtime(Session::open(target)).await?;
    let label = format!("{} · {}", p.name, session.label);
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    sessions()
        .lock()
        .map_err(|_| "db registry poisoned")?
        .insert(
            id,
            Arc::new(Open {
                session,
                seq: AtomicU64::new(0),
            }),
        );
    Ok(Opened {
        session: id,
        label,
        engine,
    })
}

/// Close one session: cancel, abort its task, disconnect — on the network
/// runtime, which mysql_async needs for a clean COM_QUIT.
pub async fn close(id: u32) -> Result<(), String> {
    let s = sessions().lock().map_err(|_| "db registry poisoned")?.remove(&id);
    if let Some(s) = s {
        shutdown(s).await;
    }
    Ok(())
}

/// Tables and columns, for the schema browser and SQL autocomplete.
pub async fn schema(id: u32) -> Result<opspilot_core_db::schema::Schema, String> {
    let s = get(id)?;
    on_runtime(async move { s.session.schema().await }).await
}

async fn shutdown(s: Arc<Open>) {
    // Normally the only reference; if a window call still holds one, the
    // last drop disconnects instead.
    match Arc::try_unwrap(s) {
        Ok(open) => {
            let _ = runtime().spawn(open.session.shutdown()).await;
        }
        // A window call still holds it: stop the query now; the connection
        // closes when that call drops the last reference.
        Err(shared) => {
            let _ = runtime().spawn(async move { shared.session.cancel() }).await;
        }
    }
}

/// Close every session. The UI calls this when it (re)starts: after a webview
/// reload no component remembers the old sessions, and without this each
/// reload would leave its connections — and their open transactions — behind.
pub async fn close_all() -> Result<(), String> {
    let all: Vec<Arc<Open>> = sessions()
        .lock()
        .map_err(|_| "db registry poisoned")?
        .drain()
        .map(|(_, s)| s)
        .collect();
    for s in all {
        shutdown(s).await;
    }
    Ok(())
}

/// Start a query; returns its sequence number.
pub async fn run(id: u32, sql: String) -> Result<u64, String> {
    let s = get(id)?;
    if sql.trim().is_empty() {
        return Err("nothing to run".into());
    }
    runtime()
        .spawn(async move {
            // Replace the current query BEFORE publishing the new sequence
            // number, so a window call in between never labels the old
            // query's rows with the new number.
            s.session.run(sql);
            s.seq.fetch_add(1, Ordering::AcqRel) + 1
        })
        .await
        .map_err(|e| e.to_string())
}

/// What an export wrote.
#[derive(serde::Serialize)]
pub struct Exported {
    pub rows: u64,
    pub path: String,
}

/// Run `sql` and stream every row to a CSV file in the Downloads folder.
/// Rows never accumulate in memory (§11); the file appears under its name
/// only when complete. The export becomes the session's current query, so
/// `cancel` stops it.
pub async fn export(id: u32, sql: String) -> Result<Exported, String> {
    let s = get(id)?;
    if sql.trim().is_empty() {
        return Err("nothing to export".into());
    }
    let q = runtime()
        .spawn(async move {
            let q = s.session.run_export(sql);
            s.seq.fetch_add(1, Ordering::AcqRel);
            q
        })
        .await
        .map_err(|e| e.to_string())?;
    let stamp = chrono_free_stamp();
    let path = opspilot_core_store::paths::downloads().join(format!("opspilot-query-{stamp}.csv"));
    let target = path.clone();
    let done = q.clone();
    let rows = tokio::task::spawn_blocking(move || opspilot_core_db::export::write_csv(&done, &target))
        .await
        .map_err(|e| e.to_string())??;
    let shown = path.display().to_string();
    q.set_message(format!("exported {rows} rows to {shown}"));
    Ok(Exported { rows, path: shown })
}

/// `YYYYMMDD-HHMMSS` in UTC, from the system clock, without a date crate.
fn chrono_free_stamp() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Civil from days (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}{m:02}{d:02}-{:02}{:02}{:02}", rem / 3600, rem % 3600 / 60, rem % 60)
}

pub async fn cancel(id: u32) -> Result<(), String> {
    let s = get(id)?;
    runtime()
        .spawn(async move { s.session.cancel() })
        .await
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct WindowView {
    pub seq: u64,
    #[serde(flatten)]
    pub window: Window,
}

/// Rows `[offset, offset + limit)` of the current result's view. Async and
/// on a blocking thread: the first window after a sort sorts the whole result,
/// which must never run on the main thread.
pub async fn window(id: u32, offset: usize, limit: usize) -> Result<Option<WindowView>, String> {
    let s = get(id)?;
    let limit = limit.min(1000);
    tokio::task::spawn_blocking(move || {
        let seq = s.seq.load(Ordering::Acquire);
        s.session
            .current()
            .map(|q| WindowView { seq, window: q.window(offset, limit) })
    })
    .await
    .map_err(|e| e.to_string())
}

pub async fn set_view(id: u32, sort: Option<(usize, bool)>, filter: String) -> Result<(), String> {
    let s = get(id)?;
    tokio::task::spawn_blocking(move || {
        if let Some(q) = s.session.current() {
            q.set_view(sort, filter);
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_export_stamp_is_a_real_date() {
        let s = super::chrono_free_stamp();
        assert_eq!(s.len(), 15, "{s}");
        let y: u32 = s[..4].parse().unwrap();
        let m: u32 = s[4..6].parse().unwrap();
        let d: u32 = s[6..8].parse().unwrap();
        assert!(y >= 2026 && (1..=12).contains(&m) && (1..=31).contains(&d), "{s}");
        // The clock says the same day.
        let today = std::process::Command::new("date").args(["-u", "+%Y%m%d"]).output().ok();
        if let Some(out) = today.filter(|o| o.status.success()) {
            assert_eq!(&s[..8], String::from_utf8_lossy(&out.stdout).trim());
        }
    }
}
