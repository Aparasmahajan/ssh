//! Reading and pruning `known_hosts`, for the Known Hosts page.
//!
//! Verification stays in `hostkey.rs`; this only lists entries and removes
//! one when the user asks. The file is usually `~/.ssh/known_hosts`, shared
//! with OpenSSH, so removal is conservative:
//!
//! - every other line is kept byte for byte, comments and markers included;
//! - the line must still hold the exact text that was listed, or nothing is
//!   removed (the file may have changed since the page loaded, and removing
//!   "line 7" of a different file would delete the wrong trust);
//! - temp file, fsync, rename, so a crash never truncates it.

use std::path::Path;

use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct KnownHost {
    /// 1-based line number in the file.
    pub line: usize,
    /// The host field as written (`host`, `[host]:2222`, `a,b`), or
    /// "(hashed)" for a `|1|…` entry whose name cannot be read back.
    pub hosts: String,
    pub hashed: bool,
    /// `@cert-authority` / `@revoked`, if present.
    pub marker: Option<String>,
    pub algorithm: String,
    /// `SHA256:…`, as `ssh-keygen -l` prints it. Empty if the key does not parse.
    pub fingerprint: String,
    /// The full line, sent back on removal to prove it is still the same entry.
    pub text: String,
}

/// Every entry in the file. A missing file is an empty list. O(lines).
pub fn list(path: &Path) -> Result<Vec<KnownHost>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let mut out = Vec::new();
    for (i, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut fields = line.split_whitespace();
        let mut first = fields.next().unwrap_or("");
        let marker = if first.starts_with('@') {
            let m = first.to_string();
            first = fields.next().unwrap_or("");
            Some(m)
        } else {
            None
        };
        let algorithm = fields.next().unwrap_or("").to_string();
        let blob = fields.next().unwrap_or("");
        let fingerprint = russh::keys::parse_public_key_base64(blob)
            .map(|k| k.fingerprint(Default::default()).to_string())
            .unwrap_or_default();
        let hashed = first.starts_with("|1|");
        out.push(KnownHost {
            line: i + 1,
            hosts: if hashed { "(hashed)".into() } else { first.to_string() },
            hashed,
            marker,
            algorithm,
            fingerprint,
            text: raw.to_string(),
        });
    }
    Ok(out)
}

/// Remove line `line` (1-based) if it still reads `expected`.
pub fn remove(path: &Path, line: usize, expected: &str) -> Result<(), String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut lines: Vec<&str> = text.split_inclusive('\n').collect();
    let idx = line.checked_sub(1).ok_or("line numbers start at 1")?;
    let current = lines.get(idx).map(|l| l.trim_end_matches(['\n', '\r']));
    if current != Some(expected) {
        return Err("known_hosts changed since it was listed: reload and try again".into());
    }
    lines.remove(idx);
    let tmp = path.with_extension(format!("opspilot-tmp{}", std::process::id()));
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
        f.write_all(lines.concat().as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    // Keep the original's permissions (OpenSSH warns about loose ones).
    if let Ok(meta) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ED: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

    fn file(tag: &str, body: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("opspilot-known-{tag}-{}", std::process::id()));
        std::fs::write(&p, body).unwrap();
        p
    }

    #[test]
    fn lists_plain_hashed_and_marked_entries() {
        let p = file(
            "list",
            &format!(
                "# comment\n\nexample.com ssh-ed25519 {ED}\n[10.0.0.5]:2222,db ssh-ed25519 {ED} note\n|1|abc=|def= ssh-ed25519 {ED}\n@cert-authority *.corp ssh-ed25519 {ED}\nbroken-line\n"
            ),
        );
        let all = list(&p).unwrap();
        assert_eq!(all.len(), 5);
        assert_eq!((all[0].line, all[0].hosts.as_str()), (3, "example.com"));
        assert!(all[0].fingerprint.starts_with("SHA256:"), "{}", all[0].fingerprint);
        assert_eq!(all[1].hosts, "[10.0.0.5]:2222,db");
        assert!(all[2].hashed);
        assert_eq!(all[2].hosts, "(hashed)");
        assert_eq!(all[3].marker.as_deref(), Some("@cert-authority"));
        assert_eq!(all[3].hosts, "*.corp");
        assert_eq!(all[4].fingerprint, "", "an unparseable line is listed, not hidden");
        let _ = std::fs::remove_file(&p);
        assert!(list(&p).unwrap().is_empty(), "a missing file is empty");
    }

    #[test]
    fn removes_exactly_the_listed_line_and_keeps_the_rest() {
        let body = format!("# keep me\r\na ssh-ed25519 {ED}\nb ssh-ed25519 {ED}\nc ssh-ed25519 {ED}");
        let p = file("rm", &body);
        let b = list(&p).unwrap().into_iter().find(|k| k.hosts == "b").unwrap();
        assert!(remove(&p, b.line, "a different line").is_err(), "a stale listing removes nothing");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), body);
        remove(&p, b.line, &b.text).unwrap();
        assert_eq!(
            std::fs::read_to_string(&p).unwrap(),
            format!("# keep me\r\na ssh-ed25519 {ED}\nc ssh-ed25519 {ED}"),
            "other lines byte for byte, no trailing newline invented"
        );
        assert!(remove(&p, 0, "").is_err());
        assert!(remove(&p, 99, "").is_err());
        let _ = std::fs::remove_file(&p);
    }
}
