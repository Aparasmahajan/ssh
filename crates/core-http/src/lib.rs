//! HTTP client for the API module (UI_BUILD_GUIDE Step 13, item 4).
//!
//! hyper's HTTP/1.1 connection API over a stream this crate opens itself,
//! rather than a pooled client, so every stage is timed on its own: DNS,
//! connect, TLS, waiting for the first byte, download. Postman shows the same
//! waterfall; it is what tells a slow DNS server from a slow endpoint.
//!
//! The stream comes from a [`Dialer`]: [`Direct`] opens TCP (with
//! TCP_NODELAY, §14.6), and the app supplies one that opens a `direct-tcpip`
//! channel on a connected SSH host, so an internal API behind a bastion is one
//! request away with no port forward to set up (§8.1: a channel, not a
//! connection).
//!
//! One connection per request: a REST client sends a request every few
//! seconds, not hundreds a second, and a fresh connection is what makes the
//! timings mean something.

pub mod decode;
pub mod json;
mod tls;

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Method, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite};
use url::Url;

pub use tls::Tls;

/// Redirects followed before giving up (curl's default is 50, browsers ~20).
pub const MAX_REDIRECTS: usize = 10;

/// A byte stream to the server: TCP, TLS over TCP, or an SSH channel.
pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

/// An open stream, and what opening it cost.
pub struct Dialed {
    pub io: Box<dyn Io>,
    /// `None` when there was no lookup (an IP literal, or an SSH channel,
    /// where the remote end resolves the name).
    pub dns_ms: Option<f64>,
    pub connect_ms: f64,
    /// Shown in the response: the address actually reached.
    pub remote: String,
}

pub type DialFuture = Pin<Box<dyn Future<Output = Result<Dialed, String>> + Send>>;

/// Opens a byte stream to `host:port`.
pub trait Dialer: Send + Sync {
    fn dial(&self, host: &str, port: u16) -> DialFuture;
}

/// Plain TCP from this machine.
pub struct Direct;

impl Dialer for Direct {
    fn dial(&self, host: &str, port: u16) -> DialFuture {
        let host = host.to_string();
        Box::pin(async move {
            let t = Instant::now();
            let (addrs, dns_ms) = match host.parse::<std::net::IpAddr>() {
                Ok(ip) => (vec![SocketAddr::new(ip, port)], None),
                Err(_) => {
                    let found: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
                        .await
                        .map_err(|e| format!("cannot resolve {host}: {e}"))?
                        .collect();
                    (found, Some(ms(t)))
                }
            };
            let t = Instant::now();
            let mut last = String::from("no addresses");
            // In resolver order, like curl without happy eyeballs.
            for a in addrs {
                match tokio::net::TcpStream::connect(a).await {
                    Ok(s) => {
                        // §14.6: one line, not optional.
                        let _ = s.set_nodelay(true);
                        return Ok(Dialed { io: Box::new(s), dns_ms, connect_ms: ms(t), remote: a.to_string() });
                    }
                    Err(e) => last = format!("{a}: {e}"),
                }
            }
            Err(format!("cannot connect to {host}:{port}: {last}"))
        })
    }
}

/// A request with every variable already substituted and the body encoded.
#[derive(Clone, Debug)]
pub struct Request {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub tls: Tls,
    pub follow_redirects: bool,
    /// The whole exchange, redirects included. `None`: no limit.
    pub timeout: Option<Duration>,
    /// Bodies past this are cut (and marked so). Applies to the wire bytes and
    /// again to the decoded bytes.
    pub max_body: usize,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Timing {
    pub dns_ms: Option<f64>,
    pub connect_ms: f64,
    pub tls_ms: Option<f64>,
    /// Request written → response head received (server time plus one RTT).
    pub wait_ms: f64,
    pub download_ms: f64,
    /// Everything, redirects included.
    pub total_ms: f64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Hop {
    pub status: u16,
    pub url: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Response {
    pub status: u16,
    pub reason: String,
    pub version: String,
    pub headers: Vec<(String, String)>,
    /// Decoded body. Not serialised: the app keeps it and serves views of it.
    #[serde(skip)]
    pub body: Vec<u8>,
    /// Bytes received on the wire (before decoding).
    pub wire_size: u64,
    /// The `content-encoding` that was decoded, if any.
    pub encoding: Option<String>,
    /// The body passed `max_body` and was cut.
    pub truncated: bool,
    /// Set when the body was left encoded because it could not be decoded.
    pub decode_error: Option<String>,
    /// Timing of the last hop, `total_ms` of the whole exchange.
    pub timing: Timing,
    /// Redirects followed, in order; `url` is where the final response came from.
    pub redirects: Vec<Hop>,
    pub url: String,
    pub remote: String,
    /// e.g. "TLS 1.3 · TLS13_AES_128_GCM_SHA256"; `None` for plain HTTP.
    pub tls: Option<String>,
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

/// Send `req` over streams from `dialer`, following redirects if asked.
pub async fn send(req: Request, dialer: &dyn Dialer) -> Result<Response, String> {
    let started = Instant::now();
    match req.timeout {
        Some(limit) => tokio::time::timeout(limit, exchange(req, dialer, started))
            .await
            .map_err(|_| format!("timed out after {}", human_duration(limit)))?,
        None => exchange(req, dialer, started).await,
    }
}

fn human_duration(d: Duration) -> String {
    let s = d.as_secs_f64();
    if s < 1.0 {
        format!("{} ms", d.as_millis())
    } else {
        format!("{s:.0} s")
    }
}

fn parse_method(m: &str) -> Result<Method, String> {
    let m = m.trim();
    if m.is_empty() {
        return Err("no method".into());
    }
    Method::from_bytes(m.to_ascii_uppercase().as_bytes()).map_err(|_| format!("invalid method {m:?}"))
}

async fn exchange(req: Request, dialer: &dyn Dialer, started: Instant) -> Result<Response, String> {
    let mut url = Url::parse(req.url.trim()).map_err(|e| format!("invalid URL: {e}"))?;
    let mut method = parse_method(&req.method)?;
    let mut headers = req.headers.clone();
    let mut body = req.body.clone();
    let mut hops = Vec::new();
    loop {
        let mut resp = one(&method, &url, &headers, &body, &req, dialer).await?;
        let status = resp.status;
        let location = header(&resp.headers, "location").map(str::to_string);
        let follow = req.follow_redirects && matches!(status, 301 | 302 | 303 | 307 | 308);
        let Some(location) = location.filter(|_| follow) else {
            resp.redirects = hops;
            resp.timing.total_ms = ms(started);
            return Ok(resp);
        };
        if hops.len() == MAX_REDIRECTS {
            return Err(format!("stopped after {MAX_REDIRECTS} redirects (last: {url})"));
        }
        let next = url.join(&location).map_err(|e| format!("bad redirect location {location:?}: {e}"))?;
        hops.push(Hop { status, url: url.to_string() });
        // 301/302/303 turn a POST into a GET without a body, as every browser
        // and curl -L do; 307/308 repeat the request exactly.
        if matches!(status, 301..=303) && method != Method::GET && method != Method::HEAD {
            method = Method::GET;
            body.clear();
            headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-type") && !k.eq_ignore_ascii_case("content-length"));
        }
        // Credentials are for the origin they were written for. A redirect
        // elsewhere must not carry them along (curl drops them the same way).
        if next.origin() != url.origin() {
            headers.retain(|(k, _)| {
                !["authorization", "cookie", "proxy-authorization"]
                    .iter()
                    .any(|h| k.eq_ignore_ascii_case(h))
            });
        }
        url = next;
    }
}

/// The headers sent without being asked for, unless `headers` sets them:
/// Host, User-Agent, Accept, and Accept-Encoding (the body is decoded, and a
/// compressed JSON response is a fraction of the bytes). Public so the app can
/// show exactly what went on the wire.
pub fn implied_headers(url: &Url, headers: &[(String, String)]) -> Vec<(String, String)> {
    let has = |n: &str| headers.iter().any(|(k, _)| k.trim().eq_ignore_ascii_case(n));
    let mut out = Vec::new();
    if !has("host") {
        out.push(("Host".into(), url[url::Position::BeforeHost..url::Position::AfterPort].to_string()));
    }
    if !has("user-agent") {
        out.push(("User-Agent".into(), concat!("OpsPilot/", env!("CARGO_PKG_VERSION")).into()));
    }
    if !has("accept") {
        out.push(("Accept".into(), "*/*".into()));
    }
    if !has("accept-encoding") {
        out.push(("Accept-Encoding".into(), "gzip, deflate, br".into()));
    }
    out
}

/// First value of header `name` (case-insensitive).
pub fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

/// Aborts the spawned connection driver when the request is done or dropped
/// (a cancel, a timeout), so the socket closes with it.
struct Driver(tokio::task::JoinHandle<()>);
impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn one(
    method: &Method,
    url: &Url,
    headers: &[(String, String)],
    body: &[u8],
    req: &Request,
    dialer: &dyn Dialer,
) -> Result<Response, String> {
    let https = match url.scheme() {
        "https" => true,
        "http" => false,
        other => return Err(format!("{other}: only http and https URLs can be sent")),
    };
    let host = match url.host() {
        Some(url::Host::Domain(d)) => d.to_string(),
        Some(url::Host::Ipv4(a)) => a.to_string(),
        Some(url::Host::Ipv6(a)) => a.to_string(),
        None => return Err(format!("{url}: no host")),
    };
    let port = url.port_or_known_default().ok_or_else(|| format!("{url}: no port"))?;

    // Build the request before connecting: a bad header is the user's to fix,
    // and must not be reported as a connection problem (CLAUDE.md 18.15).
    let target = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    };
    let mut builder = hyper::Request::builder().method(method.clone()).uri(target);
    for (k, v) in headers.iter().chain(implied_headers(url, headers).iter()) {
        let name = HeaderName::from_bytes(k.trim().as_bytes()).map_err(|_| format!("invalid header name {k:?}"))?;
        let value = HeaderValue::from_str(v).map_err(|_| format!("header {k}: invalid value (newlines and control characters are not allowed)"))?;
        builder = builder.header(name, value);
    }
    let request = builder
        .body(Full::new(Bytes::copy_from_slice(body)))
        .map_err(|e| format!("cannot build the request: {e}"))?;

    let dialed = dialer.dial(&host, port).await?;
    let mut timing = Timing { dns_ms: dialed.dns_ms, connect_ms: dialed.connect_ms, ..Timing::default() };
    let (io, tls_info): (Box<dyn Io>, Option<String>) = if https {
        let config = tls::config(req.tls)?;
        let name = tls::server_name(&host)?;
        let t = Instant::now();
        let stream = tokio_rustls::TlsConnector::from(config)
            .connect(name, dialed.io)
            .await
            .map_err(|e| format!("TLS handshake with {host} failed: {e}"))?;
        timing.tls_ms = Some(ms(t));
        let (_, conn) = stream.get_ref();
        let version = match conn.protocol_version() {
            Some(rustls::ProtocolVersion::TLSv1_3) => "TLS 1.3",
            Some(rustls::ProtocolVersion::TLSv1_2) => "TLS 1.2",
            _ => "TLS",
        };
        let suite = conn
            .negotiated_cipher_suite()
            .and_then(|s| s.suite().as_str())
            .unwrap_or("unknown suite");
        let mut info = format!("{version} · {suite}");
        if req.tls == Tls::NoVerify {
            info.push_str(" · certificate not verified");
        }
        (Box::new(stream), Some(info))
    } else {
        (dialed.io, None)
    };

    let (mut sender, conn) = hyper::client::conn::http1::Builder::new()
        .title_case_headers(true)
        .handshake::<_, Full<Bytes>>(TokioIo::new(io))
        .await
        .map_err(|e| format!("HTTP handshake failed: {e}"))?;
    let _driver = Driver(tokio::spawn(async move {
        let _ = conn.await;
    }));

    let t = Instant::now();
    let resp = sender.send_request(request).await.map_err(|e| describe(&e, &host))?;
    timing.wait_ms = ms(t);

    let status = resp.status();
    let version = format!("{:?}", resp.version());
    let resp_headers: Vec<(String, String)> = resp
        .headers()
        .iter()
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect();

    let t = Instant::now();
    let mut incoming = resp.into_body();
    let mut raw: Vec<u8> = Vec::new();
    let mut wire = 0u64;
    let mut truncated = false;
    while let Some(frame) = incoming.frame().await {
        let frame = frame.map_err(|e| format!("the response body was cut off: {e}"))?;
        let Ok(data) = frame.into_data() else { continue };
        wire += data.len() as u64;
        let room = req.max_body - raw.len();
        if data.len() > room {
            raw.extend_from_slice(&data[..room]);
            truncated = true;
            break;
        }
        raw.extend_from_slice(&data);
    }
    timing.download_ms = ms(t);

    let mut encoding = header(&resp_headers, "content-encoding")
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e != "identity");
    let mut decode_error = None;
    let mut body = raw;
    if let Some(enc) = encoding.clone() {
        if truncated {
            decode_error = Some(format!("the body was cut at {} bytes, so it is shown {enc}-encoded", req.max_body));
            encoding = None;
        } else {
            match decode::decode(&enc, &body, req.max_body) {
                Ok((decoded, cut)) => {
                    body = decoded;
                    truncated = cut;
                }
                Err(e) => {
                    decode_error = Some(e);
                    encoding = None;
                }
            }
        }
    }

    Ok(Response {
        status: status.as_u16(),
        reason: status.canonical_reason().unwrap_or("").to_string(),
        version,
        headers: resp_headers,
        body,
        wire_size: wire,
        encoding,
        truncated,
        decode_error,
        timing,
        redirects: Vec::new(),
        url: url.to_string(),
        remote: dialed.remote,
        tls: tls_info,
    })
}

fn describe(e: &hyper::Error, host: &str) -> String {
    if e.is_incomplete_message() {
        format!("{host} closed the connection before sending a response")
    } else if e.is_parse() {
        format!("{host} did not answer with HTTP: {e}")
    } else {
        format!("request to {host} failed: {e}")
    }
}

/// `StatusCode` reason text for a code, for callers without hyper.
pub fn reason(code: u16) -> &'static str {
    StatusCode::from_u16(code).ok().and_then(|s| s.canonical_reason()).unwrap_or("")
}
