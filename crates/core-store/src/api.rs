//! Saved API requests: `api/collections/<id>.toml` in the portable config
//! (CLAUDE.md §12.1). One file per collection, so a collection can be shared,
//! diffed and committed on its own.
//!
//! ```toml
//! name = "Billing API"
//!
//! [variables]
//! base = "https://api.example.com"
//! token = "vault:billing/token"
//!
//! [environments.staging]
//! base = "https://staging.example.com"
//!
//! [[request]]
//! id = "list-invoices"
//! name = "List invoices"
//! folder = "invoices"
//! method = "GET"
//! url = "{{base}}/invoices"
//! auth = { kind = "bearer", token = "{{token}}" }
//!
//! [[request.params]]
//! name = "limit"
//! value = "50"
//! ```
//!
//! `{{name}}` is replaced when the request is sent: the environment's value if
//! it has one, else the collection's. A value of `vault:…` is resolved natively
//! at send time and never reaches the webview (§18.14).
//!
//! Credentials have the same rule as `databases.toml`: an auth password or
//! token, and an `Authorization` header, are saved only as `{{variables}}` or
//! `vault:` references. These files exist to be synced and committed; a bearer
//! token pasted into one would be published with it.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::paths::{config_dir, write_atomic};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
pub struct Pair {
    pub name: String,
    #[serde(default)]
    pub value: String,
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub enabled: bool,
}

fn yes() -> bool {
    true
}
fn is_true(b: &bool) -> bool {
    *b
}
fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
pub struct Auth {
    /// "none" | "basic" | "bearer"
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub user: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub password: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub token: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ApiRequest {
    pub id: String,
    pub name: String,
    /// One level of grouping in the tree; empty for none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub folder: String,
    pub method: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub params: Vec<Pair>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub headers: Vec<Pair>,
    /// "none" | "json" | "text" | "form"
    #[serde(default = "none", skip_serializing_if = "is_none")]
    pub body_kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub body: String,
    /// Fields of a `form` body (application/x-www-form-urlencoded).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub form: Vec<Pair>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Auth>,
    /// "verify" (default) | "no-verify"
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tls: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub no_redirects: bool,
    /// 0: the default (30 s).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub timeout_ms: u64,
    /// Send through this connected SSH host (`user@host:port`), from its side.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub via: String,
}

fn none() -> String {
    "none".into()
}
fn is_none(s: &String) -> bool {
    s == "none"
}
fn is_zero(n: &u64) -> bool {
    *n == 0
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
pub struct Collection {
    /// The file name without `.toml`. Never written into the file, and
    /// overwritten from the file name on load: the name of the file is the
    /// id, so renaming the file cannot leave two ids.
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub variables: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub environments: BTreeMap<String, BTreeMap<String, String>>,
    /// `[[request]]` in the file (see `FileRef`), `requests` over IPC.
    #[serde(default, alias = "request")]
    pub requests: Vec<ApiRequest>,
}

/// The TOML shape: a [`Collection`] without its id.
#[derive(Serialize)]
struct FileRef<'a> {
    name: &'a str,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    variables: &'a BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    environments: &'a BTreeMap<String, BTreeMap<String, String>>,
    #[serde(rename = "request")]
    requests: &'a [ApiRequest],
}

fn dir() -> PathBuf {
    config_dir().join("api").join("collections")
}

/// Ids are file names and keys in hand-edited files; keep them boring.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Every collection, sorted by name. A file that does not parse is reported,
/// not skipped: silently hiding a collection after a bad hand edit would look
/// like data loss.
pub fn load() -> Result<Vec<Collection>, String> {
    let d = dir();
    let entries = match std::fs::read_dir(&d) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{}: {e}", d.display())),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("toml") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|s| s.to_str()).filter(|s| valid_id(s)) else {
            continue;
        };
        let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut c: Collection = toml::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
        c.id = id.to_string();
        out.push(c);
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.id.cmp(&b.id)));
    Ok(out)
}

/// True if `v` holds no literal secret: empty, a `vault:` reference, or
/// nothing but `{{variables}}` (and, for a header, an auth scheme word).
fn no_literal_secret(v: &str, scheme_allowed: bool) -> bool {
    let v = v.trim();
    if v.is_empty() || v.starts_with("vault:") {
        return true;
    }
    let mut rest = v;
    if scheme_allowed {
        if let Some((word, tail)) = rest.split_once(' ') {
            if word.chars().all(|c| c.is_ascii_alphabetic()) {
                rest = tail.trim_start();
            }
        }
    }
    // Everything left must be {{name}} tokens.
    let mut any = false;
    while !rest.is_empty() {
        let Some(after) = rest.strip_prefix("{{") else { return false };
        let Some(end) = after.find("}}") else { return false };
        any = true;
        rest = after[end + 2..].trim_start();
    }
    any
}

/// `on_disk`: the requests as the file holds them now. A request identical to
/// one there is not checked for secrets: re-saving a hand-written file
/// publishes nothing new, and refusing would block saving every other request
/// in it. The rule is that this code never *introduces* a literal secret.
fn check(c: &Collection, on_disk: &[ApiRequest]) -> Result<(), String> {
    if !valid_id(&c.id) {
        return Err(format!("invalid collection id `{}`: use letters, digits, - _ .", c.id));
    }
    if c.name.trim().is_empty() {
        return Err("a collection needs a name".into());
    }
    let mut seen = std::collections::HashSet::new();
    for r in &c.requests {
        if !valid_id(&r.id) {
            return Err(format!("invalid request id `{}`: use letters, digits, - _ .", r.id));
        }
        if !seen.insert(r.id.as_str()) {
            return Err(format!("two requests share the id `{}`", r.id));
        }
        if !matches!(r.body_kind.as_str(), "none" | "json" | "text" | "form") {
            return Err(format!("{}: unknown body kind `{}`", r.name, r.body_kind));
        }
        if !matches!(r.tls.as_str(), "" | "verify" | "no-verify") {
            return Err(format!("{}: unknown tls mode `{}`", r.name, r.tls));
        }
        let secret_msg = |what: &str| {
            format!(
                "{}: the {what} would be saved in plain text. Put it in the vault and use vault:…, \
                 or in a {{{{variable}}}}",
                r.name
            )
        };
        if let Some(a) = &r.auth {
            if !matches!(a.kind.as_str(), "" | "none" | "basic" | "bearer") {
                return Err(format!("{}: unknown auth kind `{}`", r.name, a.kind));
            }
        }
        if on_disk.contains(r) {
            continue;
        }
        if let Some(a) = &r.auth {
            if !no_literal_secret(&a.password, false) {
                return Err(secret_msg("password"));
            }
            if !no_literal_secret(&a.token, false) {
                return Err(secret_msg("token"));
            }
        }
        for h in &r.headers {
            let n = h.name.trim();
            if (n.eq_ignore_ascii_case("authorization") || n.eq_ignore_ascii_case("proxy-authorization"))
                && !no_literal_secret(&h.value, true)
            {
                return Err(secret_msg(&format!("{n} header")));
            }
        }
    }
    Ok(())
}

/// Create or replace a collection. Returns every collection.
pub fn save(c: Collection) -> Result<Vec<Collection>, String> {
    let path = dir().join(format!("{}.toml", c.id));
    let on_disk: Vec<ApiRequest> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| toml::from_str::<Collection>(&t).ok())
        .map(|f| f.requests)
        .unwrap_or_default();
    check(&c, &on_disk)?;
    let text = toml::to_string_pretty(&FileRef {
        name: &c.name,
        variables: &c.variables,
        environments: &c.environments,
        requests: &c.requests,
    })
    .map_err(|e| e.to_string())?;
    write_atomic(&path, &text).map_err(|e| e.to_string())?;
    load()
}

pub fn delete(id: &str) -> Result<Vec<Collection>, String> {
    if !valid_id(id) {
        return Err(format!("invalid collection id `{id}`"));
    }
    match std::fs::remove_file(dir().join(format!("{id}.toml"))) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    load()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn isolate(tag: &str) -> std::sync::MutexGuard<'static, ()> {
        let g = crate::testlock::lock();
        let d = std::env::temp_dir().join(format!("opspilot-api-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::env::set_var("OPSPILOT_CONFIG_DIR", &d);
        g
    }

    fn request(id: &str) -> ApiRequest {
        ApiRequest {
            id: id.into(),
            name: "List invoices".into(),
            folder: "invoices".into(),
            method: "GET".into(),
            url: "{{base}}/invoices".into(),
            params: vec![Pair { name: "limit".into(), value: "50".into(), enabled: true }],
            headers: vec![Pair { name: "Authorization".into(), value: "Bearer {{token}}".into(), enabled: false }],
            body_kind: "none".into(),
            body: String::new(),
            form: Vec::new(),
            auth: Some(Auth { kind: "basic".into(), user: "me".into(), password: "vault:billing/pw".into(), token: String::new() }),
            tls: String::new(),
            no_redirects: false,
            timeout_ms: 0,
            via: String::new(),
        }
    }

    fn billing() -> Collection {
        Collection {
            id: "billing".into(),
            name: "Billing API".into(),
            variables: [("base".to_string(), "https://api.example.com".to_string())].into(),
            environments: [("staging".to_string(), [("base".to_string(), "https://staging".to_string())].into())].into(),
            requests: vec![request("list")],
        }
    }

    #[test]
    fn round_trips_through_one_file_per_collection() {
        let _g = isolate("rt");
        assert!(load().unwrap().is_empty());
        let all = save(billing()).unwrap();
        assert_eq!(all, vec![billing()]);
        let file = dir().join("billing.toml");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(!text.contains("id = \"billing\""), "the id is the file name:\n{text}");
        assert!(text.contains("[[request.params]]"), "{text}");
        assert!(text.contains("[[request]]"), "{text}");
        assert!(text.contains("enabled = false"), "{text}");
        assert!(!text.contains("body_kind"), "defaults are not written:\n{text}");

        let mut other = billing();
        other.id = "a-first".into();
        other.name = "Accounts".into();
        let all = save(other).unwrap();
        assert_eq!(all.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["a-first", "billing"]);
        assert_eq!(delete("a-first").unwrap().len(), 1);
    }

    #[test]
    fn literal_credentials_are_refused_and_nothing_is_written() {
        let _g = isolate("secret");
        for (password, token, header) in [
            ("hunter2", "", "Bearer {{t}}"),
            ("", "abc.def.ghi", "Bearer {{t}}"),
            ("", "", "Bearer abc.def"),
            ("", "", "Basic {{u}} extra"),
            ("{{pw", "", ""),
        ] {
            let mut c = billing();
            let r = &mut c.requests[0];
            r.auth = Some(Auth { kind: "bearer".into(), user: String::new(), password: password.into(), token: token.into() });
            r.headers[0].value = header.into();
            assert!(save(c).is_err(), "{password:?} {token:?} {header:?}");
        }
        assert!(!dir().join("billing.toml").exists());
        for ok in ["", "vault:x/y", "{{a}}", "{{a}}{{b}}", " {{a}} "] {
            assert!(no_literal_secret(ok, false), "{ok:?}");
        }
        assert!(no_literal_secret("Bearer {{token}}", true));

        // A hand-written file that already holds one does not block saving
        // the rest of it, but the literal may not be changed or copied.
        let mut c = billing();
        c.requests[0].auth = Some(Auth { kind: "bearer".into(), token: "literal".into(), ..Auth::default() });
        let text = toml::to_string_pretty(&FileRef {
            name: &c.name,
            variables: &c.variables,
            environments: &c.environments,
            requests: &c.requests,
        })
        .unwrap();
        write_atomic(&dir().join("billing.toml"), &text).unwrap();
        let mut more = c.clone();
        more.requests.push(request("other"));
        assert!(save(more.clone()).is_ok(), "an unchanged hand-written request is left alone");
        let mut copied = more.clone();
        let mut dup = copied.requests[0].clone();
        dup.id = "copy".into();
        copied.requests.push(dup);
        assert!(save(copied).is_err(), "copying the literal is introducing it");
        more.requests[0].auth = Some(Auth { kind: "bearer".into(), token: "changed".into(), ..Auth::default() });
        assert!(save(more).is_err(), "changing the literal is introducing one");
        assert!(!no_literal_secret("Bearer {{token}}", false));
    }

    #[test]
    fn bad_ids_and_duplicates_are_refused() {
        let _g = isolate("ids");
        for id in ["", "../x", ".hidden", "a b", "x/y"] {
            let mut c = billing();
            c.id = id.into();
            assert!(save(c).is_err(), "{id:?}");
        }
        let mut c = billing();
        c.requests.push(request("list"));
        assert!(save(c).unwrap_err().contains("share the id"));
        assert!(delete("../etc").is_err());
    }

    #[test]
    fn a_broken_file_is_an_error_not_a_missing_collection() {
        let _g = isolate("broken");
        save(billing()).unwrap();
        std::fs::write(dir().join("bad.toml"), "name = \n").unwrap();
        let e = load().unwrap_err();
        assert!(e.contains("bad.toml"), "{e}");
    }

    #[test]
    fn ipc_uses_plural_names_and_the_file_singular() {
        // The webview reads `requests`; a hand-written file says [[request]].
        let json = serde_json::to_string(&billing()).unwrap();
        assert!(json.contains("\"requests\":[") && json.contains("\"params\":["), "{json}");
        let back: Collection = serde_json::from_str(&json).unwrap();
        assert_eq!(back, billing());
    }

    #[test]
    fn the_file_name_is_the_id_whatever_the_file_says() {
        let _g = isolate("idname");
        std::fs::create_dir_all(dir()).unwrap();
        std::fs::write(dir().join("real.toml"), "id = \"fake\"\nname = \"R\"\n").unwrap();
        assert_eq!(load().unwrap()[0].id, "real");
    }
}
