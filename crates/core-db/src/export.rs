//! Query results to CSV, streamed (§11: "Export streams chunk-by-chunk to
//! disk. A CSV export must never materialize in RAM").
//!
//! The query runs uncapped ([`Query::for_export`]); this loop drains each
//! batch as it lands, writes it, and asks for two batches more. Memory is a
//! few batches whatever the result size. Blocking file I/O: call it on a
//! blocking thread, never a tokio worker (§13.1).
//!
//! RFC 4180: comma separated, CRLF rows, a field quoted only when it holds a
//! comma, quote, CR, LF or edge whitespace, quotes doubled. NULL is an empty
//! field and the empty string is `""`, so the two stay distinguishable.
//! Written to a temp file, fsynced, renamed: a failed or cancelled export
//! never leaves a partial file under the real name (§12.2's rule for config
//! files, applied to output too).

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use crate::model::{cell_text, Query, CHUNK};

/// Stream `q` to `path`. Returns rows written.
pub fn write_csv(q: &Query, path: &Path) -> Result<u64, String> {
    let tmp = path.with_extension("csv.part");
    let r = write_to(q, &tmp);
    match r {
        Ok(rows) => {
            std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))?;
            Ok(rows)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn write_to(q: &Query, tmp: &Path) -> Result<u64, String> {
    let file = std::fs::File::create(tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    let mut w = std::io::BufWriter::with_capacity(1 << 20, file);
    let io = |e: std::io::Error| e.to_string();
    let mut header = false;
    let mut rows = 0u64;
    q.want(2 * CHUNK as u64);
    loop {
        let gen = q.generation();
        let d = q.drain();
        if !header && !d.columns.is_empty() {
            let names: Vec<&str> = d.columns.iter().map(|c| c.name.as_str()).collect();
            write_row(&mut w, names.iter().map(|n| Some(*n))).map_err(io)?;
            header = true;
        }
        // O(cells) per batch, each cell formatted once.
        for chunk in &d.chunks {
            let n = chunk.first().map_or(0, |a| a.len());
            for i in 0..n {
                let cells: Vec<Option<String>> = chunk.iter().map(|a| cell_text(a, i, usize::MAX)).collect();
                write_row(&mut w, cells.iter().map(|c| c.as_deref())).map_err(io)?;
            }
            rows += n as u64;
        }
        q.want(rows + 2 * CHUNK as u64);
        if q.is_cancelled() {
            return Err("export cancelled".into());
        }
        if d.done && d.chunks.is_empty() {
            if let Some(e) = d.error {
                return Err(e);
            }
            break;
        }
        // Nothing new yet: wait for the engine, cheaply.
        if d.chunks.is_empty() && q.generation() == gen {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    w.flush().map_err(io)?;
    w.get_ref().sync_all().map_err(io)?;
    Ok(rows)
}

fn write_row<'a>(w: &mut impl Write, cells: impl Iterator<Item = Option<&'a str>>) -> std::io::Result<()> {
    for (i, c) in cells.enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        match c {
            None => {}
            Some(s) => write_field(w, s)?,
        }
    }
    w.write_all(b"\r\n")
}

fn write_field(w: &mut impl Write, s: &str) -> std::io::Result<()> {
    let quote = s.is_empty()
        || s.contains([',', '"', '\r', '\n'])
        || s.starts_with(char::is_whitespace)
        || s.ends_with(char::is_whitespace);
    if !quote {
        return w.write_all(s.as_bytes());
    }
    w.write_all(b"\"")?;
    w.write_all(s.replace('"', "\"\"").as_bytes())?;
    w.write_all(b"\"")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Cell, ColumnMeta, Kind};

    fn field(s: &str) -> String {
        let mut v = Vec::new();
        write_field(&mut v, s).unwrap();
        String::from_utf8(v).unwrap()
    }

    #[test]
    fn fields_are_quoted_only_when_they_must_be() {
        assert_eq!(field("plain"), "plain");
        assert_eq!(field("a,b"), "\"a,b\"");
        assert_eq!(field("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(field("two\nlines"), "\"two\nlines\"");
        assert_eq!(field(" padded"), "\" padded\"");
        // The empty string is quoted, so it differs from NULL (nothing).
        assert_eq!(field(""), "\"\"");
    }

    /// More rows than the grid would ever hold in one batch, through the real
    /// sink and drain path: every row written once, in order, NULLs empty.
    #[test]
    fn a_streamed_result_lands_whole_and_in_order() {
        let q = Query::for_export();
        let producer = {
            let q = q.clone();
            std::thread::spawn(move || {
                let mut sink = q.sink();
                sink.set_columns(vec![
                    ColumnMeta { name: "id".into(), type_name: "int8".into(), kind: Kind::Int },
                    ColumnMeta { name: "note".into(), type_name: "text".into(), kind: Kind::Text },
                ]);
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                for i in 0..5_000i64 {
                    let note = if i % 7 == 0 { Cell::Null } else { Cell::Text(format!("n{i}")) };
                    sink.push_row([Cell::Int(i), note]);
                    if sink.loaded() % CHUNK == 0 {
                        rt.block_on(sink.wait_for_demand());
                    }
                }
                sink.finish(None, None);
            })
        };
        let dir = std::env::temp_dir().join(format!("opspilot-export-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("out.csv");
        let rows = write_csv(&q, &path).unwrap();
        producer.join().unwrap();
        assert_eq!(rows, 5_000);
        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text.split("\r\n").collect();
        assert_eq!(lines[0], "id,note");
        assert_eq!(lines[1], "0,", "NULL is an empty field");
        assert_eq!(lines[2], "1,n1");
        assert_eq!(lines[5_000], "4999,n4999");
        assert!(!dir.join("out.csv.part").exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod engine_tests {
    use crate::session::{Engine, Session, Target};

    /// A real engine end to end: 100,000 rows generated by SQLite, past the
    /// grid's batch size many times over, exported through a session.
    #[test]
    fn a_sqlite_result_exports_through_a_session() {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let dir = std::env::temp_dir().join(format!("opspilot-export-lite-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Sessions open existing databases only.
        drop(rusqlite::Connection::open(dir.join("t.db")).unwrap());
        let target = Target {
            engine: Engine::Sqlite,
            host: String::new(),
            port: 0,
            user: String::new(),
            password: None,
            database: String::new(),
            path: Some(dir.join("t.db")),
            tls: crate::tls::Tls::Off,
        };
        let session = rt.block_on(Session::open(target)).unwrap();
        let sql = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000) \
                   SELECT i, 'row ' || i AS label, CASE WHEN i % 10 = 0 THEN NULL ELSE i * 0.5 END AS half FROM n";
        let q = rt.block_on(async { session.run_export(sql.into()) });
        let out = dir.join("out.csv");
        let rows = super::write_csv(&q, &out).unwrap();
        assert_eq!(rows, 100_000);
        let text = std::fs::read_to_string(&out).unwrap();
        let lines: Vec<&str> = text.trim_end().split("\r\n").collect();
        assert_eq!(lines.len(), 100_001);
        assert_eq!(lines[0], "i,label,half");
        assert_eq!(lines[1], "1,row 1,0.5");
        assert_eq!(lines[10], "10,row 10,", "NULL must be an empty field");
        assert_eq!(lines[100_000], "100000,row 100000,");
        rt.block_on(session.shutdown());
        let _ = std::fs::remove_dir_all(dir);
    }
}
