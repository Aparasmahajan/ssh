//! API module commands: saved collections, sending a request, and views of
//! the response.
//!
//! The webview sends the request as it was typed, `{{variables}}` and all, plus
//! the variable values for the chosen environment. Substitution happens here,
//! because a value can be `vault:…`, and a secret must never cross IPC
//! (§18.14): it is resolved on the blocking pool, used, and redacted from what
//! is sent back about the request.
//!
//! Responses stay here. The webview gets the status, headers and timings, and
//! asks for the body in the form it shows (pretty JSON, raw text, or a hex dump
//! for binary), capped at what a text view can paint.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use opspilot_core_http::{self as http, Dialed, Dialer, Direct, Response};
use opspilot_core_store::api::{self as store, ApiRequest, Collection};
use serde::{Deserialize, Serialize};

use crate::remote::runtime;

/// Bodies past this are cut at receive time (and marked so).
const MAX_BODY: usize = 32 << 20;
/// The most of a body sent to the webview for display.
const MAX_VIEW: usize = 4 << 20;
/// Binary bodies are shown as a hex dump of their first bytes.
const MAX_HEX: usize = 64 << 10;
/// Responses kept for viewing, diffing and saving: the newest win.
const KEEP_BYTES: usize = 256 << 20;
const KEEP_COUNT: usize = 64;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/* ---- Collections ----------------------------------------------------------- */

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

pub async fn collections() -> Result<Vec<Collection>, String> {
    blocking(store::load).await
}

pub async fn save_collection(c: Collection) -> Result<Vec<Collection>, String> {
    blocking(move || store::save(c)).await
}

pub async fn delete_collection(id: String) -> Result<Vec<Collection>, String> {
    blocking(move || store::delete(&id)).await
}

/* ---- Substitution ---------------------------------------------------------- */

/// What substitution used, so the request can be described without it.
#[derive(Default)]
struct Secrets {
    /// Resolved secret values, longest first when redacting.
    values: Vec<String>,
}

impl Secrets {
    fn redact(&self, s: &str) -> String {
        let mut out = s.to_string();
        let mut vals: Vec<&String> = self.values.iter().filter(|v| !v.is_empty()).collect();
        vals.sort_by_key(|v| std::cmp::Reverse(v.len()));
        for v in vals {
            out = out.replace(v.as_str(), "•••");
            // In a URL it may appear percent-encoded.
            let enc: String = url::form_urlencoded::byte_serialize(v.as_bytes()).collect();
            if enc != *v {
                out = out.replace(&enc, "•••");
            }
        }
        out
    }
}

/// Resolve one value: a `vault:` reference becomes the secret.
fn value(v: &str, resolve: &dyn Fn(&str) -> Result<String, String>, secrets: &mut Secrets) -> Result<String, String> {
    if v.starts_with("vault:") {
        let s = resolve(v)?;
        secrets.values.push(s.clone());
        return Ok(s);
    }
    Ok(v.to_string())
}

/// Replace every `{{name}}` in `s`. One level: a variable's value is not
/// itself expanded, so two variables cannot loop. An unknown name is an error
/// rather than being sent literally, where it would look like a server bug.
/// O(len(s)).
fn substitute(
    s: &str,
    vars: &BTreeMap<String, String>,
    resolve: &dyn Fn(&str) -> Result<String, String>,
    secrets: &mut Secrets,
) -> Result<String, String> {
    // A field may be a reference itself (auth password = "vault:api/pw").
    if s.trim_start().starts_with("vault:") {
        return value(s.trim(), resolve, secrets);
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return Ok(out);
        };
        let name = after[..end].trim();
        let v = vars
            .get(name)
            .ok_or_else(|| format!("unknown variable {{{{{name}}}}}"))?;
        out.push_str(&value(v, resolve, secrets)?);
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

fn base64(data: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = u32::from(b[0]) << 16 | u32::from(b[1]) << 8 | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(A[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// What was sent, for the response's "request" view. Secrets redacted.
#[derive(Serialize, Clone, Debug, Default)]
pub struct SentView {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body_size: usize,
    pub via: String,
}

/// Turn the typed request into a wire request. Pure apart from `resolve`.
fn build(
    r: &ApiRequest,
    vars: &BTreeMap<String, String>,
    resolve: &dyn Fn(&str) -> Result<String, String>,
) -> Result<(http::Request, SentView), String> {
    let mut secrets = Secrets::default();
    let mut sub = |s: &str| substitute(s, vars, resolve, &mut secrets);

    let mut raw_url = sub(r.url.trim())?;
    if raw_url.is_empty() {
        return Err("enter a URL".into());
    }
    // `localhost:8080/x` would parse with "localhost" as the scheme.
    if !raw_url.contains("://") {
        raw_url = format!("http://{raw_url}");
    }
    let mut url = url::Url::parse(&raw_url).map_err(|e| format!("invalid URL {raw_url:?}: {e}"))?;
    let params: Vec<(String, String)> = r
        .params
        .iter()
        .filter(|p| p.enabled && !p.name.trim().is_empty())
        .map(|p| Ok((sub(p.name.trim())?, sub(&p.value)?)))
        .collect::<Result<_, String>>()?;
    if !params.is_empty() {
        let mut q = url.query_pairs_mut();
        for (k, v) in &params {
            q.append_pair(k, v);
        }
    }

    let mut headers: Vec<(String, String)> = Vec::new();
    for h in r.headers.iter().filter(|h| h.enabled && !h.name.trim().is_empty()) {
        headers.push((sub(h.name.trim())?, sub(&h.value)?));
    }
    let has = |hs: &[(String, String)], n: &str| hs.iter().any(|(k, _)| k.eq_ignore_ascii_case(n));

    if let Some(a) = &r.auth {
        if !has(&headers, "authorization") {
            match a.kind.as_str() {
                "basic" => {
                    let creds = format!("{}:{}", sub(&a.user)?, sub(&a.password)?);
                    headers.push(("Authorization".into(), format!("Basic {}", base64(creds.as_bytes()))));
                }
                "bearer" => {
                    let token = sub(&a.token)?;
                    if token.is_empty() {
                        return Err("bearer auth: the token is empty".into());
                    }
                    headers.push(("Authorization".into(), format!("Bearer {token}")));
                }
                _ => {}
            }
        }
    }

    let (body, content_type) = match r.body_kind.as_str() {
        "json" => (sub(&r.body)?.into_bytes(), Some("application/json")),
        "text" => (sub(&r.body)?.into_bytes(), Some("text/plain; charset=utf-8")),
        "form" => {
            let mut ser = url::form_urlencoded::Serializer::new(String::new());
            for f in r.form.iter().filter(|f| f.enabled && !f.name.trim().is_empty()) {
                ser.append_pair(&sub(f.name.trim())?, &sub(&f.value)?);
            }
            (ser.finish().into_bytes(), Some("application/x-www-form-urlencoded"))
        }
        _ => (Vec::new(), None),
    };
    if let Some(ct) = content_type {
        if !has(&headers, "content-type") {
            headers.push(("Content-Type".into(), ct.into()));
        }
    }

    let method = r.method.trim().to_ascii_uppercase();
    let req = http::Request {
        method: method.clone(),
        url: url.to_string(),
        headers: headers.clone(),
        body,
        tls: http::Tls::parse(&r.tls)?,
        follow_redirects: !r.no_redirects,
        timeout: Some(if r.timeout_ms == 0 { DEFAULT_TIMEOUT } else { Duration::from_millis(r.timeout_ms) }),
        max_body: MAX_BODY,
    };
    let view = SentView {
        method,
        url: secrets.redact(url.as_str()),
        headers: headers
            .iter()
            .chain(http::implied_headers(&url, &headers).iter())
            .map(|(k, v)| {
                // A Basic header holds its secret base64-encoded, where
                // substring redaction cannot see it.
                let credential = ["authorization", "proxy-authorization"].iter().any(|h| k.eq_ignore_ascii_case(h));
                let v = if credential && !secrets.values.is_empty() {
                    match v.split_once(' ') {
                        Some((scheme, _)) => format!("{scheme} •••"),
                        None => "•••".into(),
                    }
                } else {
                    secrets.redact(v)
                };
                (k.clone(), v)
            })
            .collect(),
        body_size: req.body.len(),
        via: r.via.clone(),
    };
    Ok((req, view))
}

/* ---- Sending --------------------------------------------------------------- */

/// A `direct-tcpip` channel on a connected host: the request leaves from
/// there, so `localhost` means the server's localhost.
struct ViaSsh(Arc<opspilot_core_ssh::transport::Transport>, String);

impl Dialer for ViaSsh {
    fn dial(&self, host: &str, port: u16) -> http::DialFuture {
        let (t, label, host) = (self.0.clone(), self.1.clone(), host.to_string());
        Box::pin(async move {
            let start = Instant::now();
            let channel = t
                .open_direct_tcpip(&host, port, "127.0.0.1", 0)
                .await
                .map_err(|e| format!("{label} could not reach {host}:{port}: {e}"))?;
            Ok(Dialed {
                io: Box::new(channel.into_stream()),
                dns_ms: None,
                connect_ms: start.elapsed().as_secs_f64() * 1000.0,
                remote: format!("{host}:{port} via {label}"),
            })
        })
    }
}

#[derive(Deserialize)]
pub struct SendSpec {
    pub request: ApiRequest,
    /// The collection's variables with the chosen environment's on top.
    #[serde(default)]
    pub variables: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct Sent {
    /// Ask for the body with this id.
    pub id: u32,
    pub response: Response,
    pub sent: SentView,
    pub body_size: usize,
}

fn jobs() -> &'static Mutex<HashMap<u32, tokio::task::AbortHandle>> {
    static J: OnceLock<Mutex<HashMap<u32, tokio::task::AbortHandle>>> = OnceLock::new();
    J.get_or_init(Default::default)
}

struct Kept {
    order: VecDeque<u32>,
    by_id: HashMap<u32, Arc<Response>>,
    bytes: usize,
    next: u32,
}

fn kept() -> &'static Mutex<Kept> {
    static K: OnceLock<Mutex<Kept>> = OnceLock::new();
    K.get_or_init(|| Mutex::new(Kept { order: VecDeque::new(), by_id: HashMap::new(), bytes: 0, next: 1 }))
}

fn keep(resp: Response) -> Result<(u32, Arc<Response>), String> {
    let resp = Arc::new(resp);
    let mut k = kept().lock().map_err(|_| "response store poisoned")?;
    let id = k.next;
    k.next += 1;
    k.bytes += resp.body.len();
    k.order.push_back(id);
    k.by_id.insert(id, resp.clone());
    // Oldest first, never the one just added.
    while (k.bytes > KEEP_BYTES || k.order.len() > KEEP_COUNT) && k.order.len() > 1 {
        let Some(old) = k.order.pop_front() else { break };
        if let Some(r) = k.by_id.remove(&old) {
            k.bytes -= r.body.len();
        }
    }
    Ok((id, resp))
}

fn kept_response(id: u32) -> Result<Arc<Response>, String> {
    kept()
        .lock()
        .map_err(|_| "response store poisoned")?
        .by_id
        .get(&id)
        .cloned()
        .ok_or_else(|| "that response is no longer kept: send the request again".into())
}

/// Send a request. `job` is chosen by the webview so it can cancel before
/// this returns.
pub async fn send(job: u32, spec: SendSpec) -> Result<Sent, String> {
    let SendSpec { request, variables } = spec;
    let via = request.via.trim().to_string();
    // The vault may ask the OS keychain: blocking pool, not a tokio worker.
    let (req, sent) = blocking(move || {
        let resolve = |r: &str| {
            if crate::vault::needs_unlock(r) {
                return Err(format!("unlock the vault to use {r}"));
            }
            crate::vault::resolve(r)?.ok_or_else(|| format!("the vault has no secret {r}"))
        };
        build(&request, &variables, &resolve)
    })
    .await?;
    let dialer: Box<dyn Dialer> = if via.is_empty() {
        Box::new(Direct)
    } else {
        Box::new(ViaSsh(crate::remote::get(&via)?, via.clone()))
    };

    let task = runtime().spawn(async move { http::send(req, dialer.as_ref()).await });
    jobs().lock().map_err(|_| "job registry poisoned")?.insert(job, task.abort_handle());
    let result = task.await;
    if let Ok(mut j) = jobs().lock() {
        j.remove(&job);
    }
    let response = match result {
        Ok(r) => r?,
        Err(e) if e.is_cancelled() => return Err("cancelled".into()),
        Err(e) => return Err(format!("request task failed: {e}")),
    };
    let body_size = response.body.len();
    let (id, kept) = keep(response)?;
    Ok(Sent { id, response: (*kept).clone_meta(), sent, body_size })
}

trait CloneMeta {
    fn clone_meta(&self) -> Response;
}

impl CloneMeta for Response {
    /// The response without its body (which is not serialised anyway), so a
    /// 32 MiB body is not copied just to be dropped.
    fn clone_meta(&self) -> Response {
        Response {
            status: self.status,
            reason: self.reason.clone(),
            version: self.version.clone(),
            headers: self.headers.clone(),
            body: Vec::new(),
            wire_size: self.wire_size,
            encoding: self.encoding.clone(),
            truncated: self.truncated,
            decode_error: self.decode_error.clone(),
            timing: self.timing.clone(),
            redirects: self.redirects.clone(),
            url: self.url.clone(),
            remote: self.remote.clone(),
            tls: self.tls.clone(),
        }
    }
}

pub fn cancel(job: u32) {
    if let Ok(j) = jobs().lock() {
        if let Some(h) = j.get(&job) {
            h.abort();
        }
    }
}

/* ---- Body views ------------------------------------------------------------ */

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct BodyView {
    /// "json" (pretty-printed), "text", or "hex" (binary).
    pub kind: &'static str,
    pub text: String,
    /// The text is not the whole body (it was cut for display).
    pub cut: bool,
    pub total: usize,
}

fn content_type(headers: &[(String, String)]) -> String {
    http::header(headers, "content-type").unwrap_or("").to_ascii_lowercase()
}

/// Binary if the type says so, or the first 8 KiB has a NUL or is not UTF-8
/// (allowing for a sequence cut at the 8 KiB edge).
fn is_binary(ct: &str, body: &[u8]) -> bool {
    let textual = ct.starts_with("text/")
        || ct.contains("json")
        || ct.contains("xml")
        || ct.contains("javascript")
        || ct.contains("x-www-form-urlencoded")
        || ct.contains("yaml")
        || ct.contains("csv");
    if !textual
        && ["image/", "audio/", "video/", "font/", "application/octet-stream", "application/pdf", "application/zip"]
            .iter()
            .any(|p| ct.starts_with(p))
    {
        return true;
    }
    let head = &body[..body.len().min(8192)];
    if head.contains(&0) {
        return true;
    }
    match std::str::from_utf8(head) {
        Ok(_) => false,
        Err(e) => e.error_len().is_some() || e.valid_up_to() + 4 < head.len(),
    }
}

fn hex_dump(data: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(data.len() * 4 + data.len() / 16 * 12);
    for (row, chunk) in data.chunks(16).enumerate() {
        let _ = write!(out, "{:08x}  ", row * 16);
        for i in 0..16 {
            match chunk.get(i) {
                Some(b) => {
                    let _ = write!(out, "{b:02x} ");
                }
                None => out.push_str("   "),
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        out.extend(chunk.iter().map(|&b| if (0x20..0x7f).contains(&b) { b as char } else { '.' }));
        out.push_str("|\n");
    }
    out
}

fn text_prefix(body: &[u8], max: usize) -> (String, bool) {
    if body.len() <= max {
        return (String::from_utf8_lossy(body).into_owned(), false);
    }
    // Back off to a char boundary so the cut does not show as U+FFFD.
    let mut end = max;
    while end > 0 && (body[end] & 0xC0) == 0x80 {
        end -= 1;
    }
    (String::from_utf8_lossy(&body[..end]).into_owned(), true)
}

fn view_of(resp: &Response, pretty: bool) -> BodyView {
    let body = &resp.body;
    let ct = content_type(&resp.headers);
    if is_binary(&ct, body) {
        let n = body.len().min(MAX_HEX);
        return BodyView { kind: "hex", text: hex_dump(&body[..n]), cut: n < body.len(), total: body.len() };
    }
    let looks_json = ct.contains("json")
        || body.iter().find(|b| !b.is_ascii_whitespace()).is_some_and(|b| matches!(b, b'{' | b'['));
    if pretty && looks_json && !resp.truncated {
        if let Some(p) = http::json::pretty(body, MAX_VIEW) {
            return BodyView { kind: "json", text: p.text, cut: p.cut, total: body.len() };
        }
    }
    let (text, cut) = text_prefix(body, MAX_VIEW);
    BodyView { kind: "text", text, cut, total: body.len() }
}

/// The body of response `id`, pretty-printed if it is JSON and `pretty`.
/// Formatting a large body is real work: blocking pool.
pub async fn body(id: u32, pretty: bool) -> Result<BodyView, String> {
    let resp = kept_response(id)?;
    blocking(move || Ok(view_of(&resp, pretty))).await
}

/// Write the whole body of response `id` to the Downloads folder.
pub async fn save_body(id: u32) -> Result<String, String> {
    let resp = kept_response(id)?;
    blocking(move || {
        let ct = content_type(&resp.headers);
        let ext = if ct.contains("json") {
            "json"
        } else if ct.contains("html") {
            "html"
        } else if ct.contains("xml") {
            "xml"
        } else if ct.starts_with("text/") {
            "txt"
        } else if let Some(img) = ct.strip_prefix("image/") {
            match img.split(';').next().unwrap_or("") {
                "png" => "png",
                "jpeg" => "jpg",
                "gif" => "gif",
                "svg+xml" => "svg",
                "webp" => "webp",
                _ => "bin",
            }
        } else {
            "bin"
        };
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dir = opspilot_core_store::paths::downloads();
        let path = dir.join(format!("opspilot-response-{stamp}.{ext}"));
        // Temp, fsync, rename: a crash never leaves a half file under the name.
        let tmp = dir.join(format!(".opspilot-response-{stamp}.part"));
        {
            use std::io::Write;
            let mut f = std::fs::File::create(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
            f.write_all(&resp.body).map_err(|e| e.to_string())?;
            f.sync_all().map_err(|e| e.to_string())?;
        }
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

/// Forget every kept response and cancel in-flight requests (page reload).
pub fn reset() {
    if let Ok(mut j) = jobs().lock() {
        for (_, h) in j.drain() {
            h.abort();
        }
    }
    if let Ok(mut k) = kept().lock() {
        k.order.clear();
        k.by_id.clear();
        k.bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opspilot_core_store::api::{Auth, Pair};

    fn vars() -> BTreeMap<String, String> {
        [
            ("base", "https://api.example.com/v1"),
            ("token", "vault:api/token"),
            ("user", "ada"),
            ("q", "a b&c"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
    }

    fn vault(r: &str) -> Result<String, String> {
        match r {
            "vault:api/token" => Ok("s3cr3t+tok".into()),
            "vault:api/pw" => Ok("pa:ss".into()),
            _ => Err(format!("no secret {r}")),
        }
    }

    fn request() -> ApiRequest {
        ApiRequest {
            id: "x".into(),
            name: "x".into(),
            folder: String::new(),
            method: "post".into(),
            url: "{{base}}/items?keep=1".into(),
            params: vec![
                Pair { name: "q".into(), value: "{{ q }}".into(), enabled: true },
                Pair { name: "off".into(), value: "1".into(), enabled: false },
                Pair { name: "t".into(), value: "{{token}}".into(), enabled: true },
            ],
            headers: vec![Pair { name: "X-User".into(), value: "{{user}}".into(), enabled: true }],
            body_kind: "json".into(),
            body: r#"{"who":"{{user}}"}"#.into(),
            form: Vec::new(),
            auth: Some(Auth { kind: "bearer".into(), user: String::new(), password: String::new(), token: "{{token}}".into() }),
            tls: String::new(),
            no_redirects: false,
            timeout_ms: 0,
            via: String::new(),
        }
    }

    #[test]
    fn variables_params_auth_and_body_become_the_wire_request() {
        let (req, view) = build(&request(), &vars(), &vault).unwrap();
        assert_eq!(req.method, "POST");
        assert_eq!(req.url, "https://api.example.com/v1/items?keep=1&q=a+b%26c&t=s3cr3t%2Btok");
        assert_eq!(req.body, br#"{"who":"ada"}"#);
        let h = |n: &str| http::header(&req.headers, n).map(str::to_string);
        assert_eq!(h("authorization").as_deref(), Some("Bearer s3cr3t+tok"));
        assert_eq!(h("content-type").as_deref(), Some("application/json"));
        assert_eq!(h("x-user").as_deref(), Some("ada"));

        // What goes back to the webview carries no secret.
        let shown = format!("{view:?}");
        assert!(!shown.contains("s3cr3t"), "{shown}");
        assert!(view.url.ends_with("t=•••"), "{}", view.url);
        assert_eq!(http::header(&view.headers, "authorization"), Some("Bearer •••"));
        assert_eq!(http::header(&view.headers, "host"), Some("api.example.com"), "implied headers are shown too");
    }

    #[test]
    fn basic_auth_is_encoded_and_redacted_and_form_bodies_are_encoded() {
        let mut r = request();
        r.auth = Some(Auth { kind: "basic".into(), user: "{{user}}".into(), password: "vault:api/pw".into(), token: String::new() });
        r.body_kind = "form".into();
        r.form = vec![Pair { name: "a".into(), value: "1 2".into(), enabled: true }, Pair { name: "b".into(), value: "&".into(), enabled: true }];
        r.params.clear();
        let (req, view) = build(&r, &vars(), &vault).unwrap();
        assert_eq!(http::header(&req.headers, "authorization"), Some(format!("Basic {}", base64(b"ada:pa:ss")).as_str()));
        assert_eq!(req.body, b"a=1+2&b=%26");
        assert_eq!(http::header(&req.headers, "content-type"), Some("application/x-www-form-urlencoded"));
        assert_eq!(http::header(&view.headers, "authorization"), Some("Basic •••"));
    }

    #[test]
    fn an_explicit_header_wins_and_mistakes_are_named() {
        let mut r = request();
        r.headers.push(Pair { name: "authorization".into(), value: "Token abc".into(), enabled: true });
        r.headers.push(Pair { name: "Content-Type".into(), value: "application/vnd.x+json".into(), enabled: true });
        let (req, _) = build(&r, &vars(), &vault).unwrap();
        let auths: Vec<_> = req.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("authorization")).collect();
        assert_eq!(auths.len(), 1);
        assert_eq!(auths[0].1, "Token abc");
        assert_eq!(http::header(&req.headers, "content-type"), Some("application/vnd.x+json"));

        let mut r = request();
        r.url = "{{nope}}/x".into();
        assert_eq!(build(&r, &vars(), &vault).unwrap_err(), "unknown variable {{nope}}");
        let mut r = request();
        r.url = "localhost:8080/health".into();
        r.params.clear();
        assert_eq!(build(&r, &vars(), &vault).unwrap().0.url, "http://localhost:8080/health");
        let mut v = vars();
        v.insert("token".into(), "vault:missing".into());
        assert_eq!(build(&request(), &v, &vault).unwrap_err(), "no secret vault:missing");
        // Unclosed braces are text, not an error.
        let mut r = request();
        r.body = "{{ not closed".into();
        assert_eq!(build(&r, &vars(), &vault).unwrap().0.body, b"{{ not closed");
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        for (i, o) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foob", "Zm9vYg=="), ("fooba", "Zm9vYmE="), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64(i.as_bytes()), o);
        }
    }

    fn resp(ct: &str, body: &[u8]) -> Response {
        Response {
            status: 200,
            reason: "OK".into(),
            version: "HTTP/1.1".into(),
            headers: vec![("content-type".into(), ct.into())],
            body: body.to_vec(),
            wire_size: body.len() as u64,
            encoding: None,
            truncated: false,
            decode_error: None,
            timing: Default::default(),
            redirects: Vec::new(),
            url: String::new(),
            remote: String::new(),
            tls: None,
        }
    }

    #[test]
    fn views_pick_json_text_or_hex() {
        let v = view_of(&resp("application/json", br#"{"a":[1]}"#), true);
        assert_eq!((v.kind, v.text.as_str()), ("json", "{\n  \"a\": [\n    1\n  ]\n}"));
        let v = view_of(&resp("application/json", br#"{"a":[1]}"#), false);
        assert_eq!(v.kind, "text");
        let v = view_of(&resp("text/plain", b"{not json"), true);
        assert_eq!((v.kind, v.text.as_str()), ("text", "{not json"));
        let v = view_of(&resp("image/png", b"\x89PNG\r\n\x1a\n"), true);
        assert_eq!(v.kind, "hex");
        assert!(v.text.starts_with("00000000  89 50 4e 47 0d 0a 1a 0a  "), "{}", v.text);
        assert!(v.text.trim_end().ends_with("|.PNG....|"), "{}", v.text);
        let v = view_of(&resp("", b"plain \0 nul"), true);
        assert_eq!(v.kind, "hex");
        // A multi-byte character cut at the 8 KiB sniff edge is still text.
        let mut s = "a".repeat(8191).into_bytes();
        s.extend_from_slice("é".as_bytes());
        assert_eq!(view_of(&resp("", &s), true).kind, "text");
    }

    #[test]
    fn the_store_keeps_the_newest_within_its_budget() {
        reset();
        let mut ids = Vec::new();
        for _ in 0..(KEEP_COUNT + 5) {
            ids.push(keep(resp("text/plain", b"x")).unwrap().0);
        }
        assert!(kept_response(ids[0]).is_err());
        assert!(kept_response(*ids.last().unwrap()).is_ok());
        assert_eq!(kept().lock().unwrap().order.len(), KEEP_COUNT);
        reset();
    }
}
