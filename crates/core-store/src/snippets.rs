//! Saved commands — `snippets.toml` in the portable config (CLAUDE.md §12.1).
//!
//! ```toml
//! [[snippet]]
//! id = "disk"
//! name = "Disk usage"
//! command = "df -h"
//! ```
//!
//! A snippet is pasted into a terminal; whether it also presses Enter is a
//! choice made when it is run, not stored, so a command saved for review is
//! never executed by a stray click.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::paths::{config_dir, write_atomic};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Snippet {
    pub id: String,
    pub name: String,
    pub command: String,
}

#[derive(Serialize, Deserialize, Default)]
struct File {
    #[serde(default, rename = "snippet")]
    snippets: Vec<Snippet>,
}

fn file_path() -> PathBuf {
    config_dir().join("snippets.toml")
}

pub fn load() -> Result<Vec<Snippet>, String> {
    let p = file_path();
    match std::fs::read_to_string(&p) {
        Ok(text) => toml::from_str::<File>(&text)
            .map(|f| f.snippets)
            .map_err(|e| format!("{}: {e}", p.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("{}: {e}", p.display())),
    }
}

fn save(all: &[Snippet]) -> Result<(), String> {
    let text = toml::to_string_pretty(&File { snippets: all.to_vec() }).map_err(|e| e.to_string())?;
    write_atomic(&file_path(), &text).map_err(|e| e.to_string())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Create or replace by id. Returns every snippet.
pub fn upsert(s: Snippet) -> Result<Vec<Snippet>, String> {
    if !valid_id(&s.id) {
        return Err(format!("invalid snippet id `{}`: use letters, digits, - _ .", s.id));
    }
    if s.name.trim().is_empty() {
        return Err("a snippet needs a name".into());
    }
    if s.command.trim().is_empty() {
        return Err("a snippet needs a command".into());
    }
    let mut all = load()?;
    match all.iter_mut().find(|x| x.id == s.id) {
        Some(slot) => *slot = s,
        None => all.push(s),
    }
    save(&all)?;
    Ok(all)
}

pub fn delete(id: &str) -> Result<Vec<Snippet>, String> {
    let mut all = load()?;
    all.retain(|x| x.id != id);
    save(&all)?;
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_replaces_and_validates() {
        let _g = crate::testlock::lock();
        let d = std::env::temp_dir().join(format!("opspilot-snip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::env::set_var("OPSPILOT_CONFIG_DIR", &d);

        let s = |id: &str, cmd: &str| Snippet { id: id.into(), name: "Disk".into(), command: cmd.into() };
        assert!(load().unwrap().is_empty());
        upsert(s("disk", "df -h")).unwrap();
        let all = upsert(s("disk", "df -h\ndu -sh *")).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(load().unwrap()[0].command, "df -h\ndu -sh *", "multi-line commands survive");
        assert!(upsert(s("../x", "ls")).is_err());
        assert!(upsert(s("e", "  ")).is_err());
        assert!(delete("disk").unwrap().is_empty());
    }
}
