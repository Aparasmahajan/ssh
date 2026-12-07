//! The client against a real socket: a small HTTP/1.1 server written on raw
//! TCP, so every byte on the wire is what the test says it is.
//!
//! The TLS test needs the `openssl` binary and is skipped without it.

use std::io::Write as _;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use opspilot_core_http::{send, Direct, Request, Tls};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone, Debug)]
struct Seen {
    head: String,
    body: Vec<u8>,
}

impl Seen {
    fn line(&self) -> &str {
        self.head.lines().next().unwrap_or("")
    }
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().skip(1).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    }
}

type Log = Arc<Mutex<Vec<Seen>>>;

/// Reply for a request: raw bytes written back, then the socket closes.
type Handler = Arc<dyn Fn(&Seen, u16) -> Option<Vec<u8>> + Send + Sync>;

async fn serve(handler: Handler) -> (u16, Log) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let log: Log = Arc::default();
    let log2 = log.clone();
    tokio::spawn(async move {
        loop {
            let Ok((s, _)) = l.accept().await else { return };
            let (h, log) = (handler.clone(), log2.clone());
            tokio::spawn(async move { conn(s, h, log, port).await });
        }
    });
    (port, log)
}

async fn conn(mut s: TcpStream, h: Handler, log: Log, port: u16) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let Ok(n) = s.read(&mut chunk).await else { return };
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut seen = Seen { head, body: buf[head_end..].to_vec() };
    let len: usize = seen.header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    while seen.body.len() < len {
        let Ok(n) = s.read(&mut chunk).await else { return };
        if n == 0 {
            break;
        }
        seen.body.extend_from_slice(&chunk[..n]);
    }
    log.lock().unwrap().push(seen.clone());
    match h(&seen, port) {
        Some(reply) => {
            let _ = s.write_all(&reply).await;
            let _ = s.shutdown().await;
        }
        // Never answer: for the timeout test.
        None => tokio::time::sleep(Duration::from_secs(30)).await,
    }
}

fn reply(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut r = format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n", body.len());
    for (k, v) in headers {
        r.push_str(&format!("{k}: {v}\r\n"));
    }
    r.push_str("\r\n");
    let mut r = r.into_bytes();
    r.extend_from_slice(body);
    r
}

fn req(method: &str, url: String) -> Request {
    Request {
        method: method.into(),
        url,
        headers: Vec::new(),
        body: Vec::new(),
        tls: Tls::Verify,
        follow_redirects: true,
        timeout: Some(Duration::from_secs(10)),
        max_body: 1 << 20,
    }
}

#[tokio::test]
async fn sends_what_it_was_given_and_times_each_stage() {
    let (port, log) = serve(Arc::new(|s, _| Some(reply("201 Created", &[("x-echo", "yes")], &s.body)))).await;
    let mut r = req("post", format!("http://localhost:{port}/items?a=1&b=two%20words"));
    r.headers = vec![("x-api-key".into(), "k1".into()), ("Content-Type".into(), "application/json".into())];
    r.body = br#"{"name":"widget"}"#.to_vec();
    let resp = send(r, &Direct).await.unwrap();

    assert_eq!(resp.status, 201);
    assert_eq!(resp.reason, "Created");
    assert_eq!(resp.body, br#"{"name":"widget"}"#);
    assert!(resp.headers.iter().any(|(k, v)| k == "x-echo" && v == "yes"));
    assert!(resp.timing.dns_ms.is_some(), "localhost was looked up");
    assert!(resp.timing.tls_ms.is_none());
    assert!(resp.timing.total_ms >= resp.timing.wait_ms);
    assert!(resp.tls.is_none());

    let seen = log.lock().unwrap()[0].clone();
    assert_eq!(seen.line(), "POST /items?a=1&b=two%20words HTTP/1.1");
    assert_eq!(seen.header("host").as_deref(), Some(format!("localhost:{port}").as_str()));
    assert_eq!(seen.header("x-api-key").as_deref(), Some("k1"));
    assert_eq!(seen.header("content-length").as_deref(), Some("17"));
    assert!(seen.header("user-agent").unwrap().starts_with("OpsPilot/"));
    assert_eq!(seen.header("accept-encoding").as_deref(), Some("gzip, deflate, br"));
    // Title case on the wire: some servers still match header names exactly.
    assert!(seen.head.contains("X-Api-Key: k1"), "{}", seen.head);
}

#[tokio::test]
async fn a_bad_header_is_reported_before_connecting() {
    // Port 9 (discard) on loopback: nothing listens, so a connect would fail.
    let mut r = req("GET", "http://127.0.0.1:9/".into());
    r.headers = vec![("x-bad".into(), "line\r\nInjected: yes".into())];
    let e = send(r, &Direct).await.unwrap_err();
    assert!(e.contains("header x-bad"), "{e}");
    let e = send(req("GET", "ftp://example.com/".into()), &Direct).await.unwrap_err();
    assert!(e.contains("only http and https"), "{e}");
    let e = send(req("G ET", "http://127.0.0.1:9/".into()), &Direct).await.unwrap_err();
    assert!(e.contains("invalid method"), "{e}");
}

#[tokio::test]
async fn redirects_follow_browser_rules_and_drop_credentials_across_origins() {
    // A second server: a different port is a different origin.
    let (other, other_log) = serve(Arc::new(|_, _| Some(reply("200 OK", &[], b"elsewhere")))).await;
    let (port, log) = serve(Arc::new(move |s, _| {
        let path = s.line().split(' ').nth(1).unwrap_or("").to_string();
        Some(match path.as_str() {
            "/303" => reply("303 See Other", &[("location", "/end")], b""),
            "/307" => reply("307 Temporary Redirect", &[("location", "/end")], b""),
            "/away" => reply("302 Found", &[("location", &format!("http://127.0.0.1:{other}/x"))], b""),
            "/loop" => reply("302 Found", &[("location", "/loop")], b""),
            "/end" => reply("200 OK", &[], format!("{} {}", s.line(), s.body.len()).as_bytes()),
            _ => reply("404 Not Found", &[], b""),
        })
    }))
    .await;
    let base = format!("http://127.0.0.1:{port}");

    let mut r = req("POST", format!("{base}/303"));
    r.body = b"payload".to_vec();
    r.headers = vec![("Content-Type".into(), "text/plain".into()), ("Authorization".into(), "Bearer t".into())];
    let resp = send(r.clone(), &Direct).await.unwrap();
    assert_eq!(String::from_utf8_lossy(&resp.body), "GET /end HTTP/1.1 0", "303 turns POST into a bodiless GET");
    assert_eq!(resp.redirects.len(), 1);
    assert_eq!(resp.redirects[0].status, 303);
    assert!(resp.url.ends_with("/end"));
    let end = log.lock().unwrap().last().unwrap().clone();
    assert_eq!(end.header("authorization").as_deref(), Some("Bearer t"), "same origin keeps credentials");
    assert_eq!(end.header("content-type"), None);

    r.url = format!("{base}/307");
    let resp = send(r.clone(), &Direct).await.unwrap();
    assert_eq!(String::from_utf8_lossy(&resp.body), "POST /end HTTP/1.1 7", "307 repeats the request");

    r.url = format!("{base}/away");
    r.method = "GET".into();
    r.body.clear();
    r.headers.push(("Cookie".into(), "s=1".into()));
    let resp = send(r.clone(), &Direct).await.unwrap();
    assert_eq!(resp.body, b"elsewhere");
    let there = other_log.lock().unwrap().last().unwrap().clone();
    assert_eq!(there.header("authorization"), None, "credentials do not follow a redirect off-origin");
    assert_eq!(there.header("cookie"), None);

    r.follow_redirects = false;
    let resp = send(r.clone(), &Direct).await.unwrap();
    assert_eq!(resp.status, 302);
    assert!(resp.redirects.is_empty());

    r.follow_redirects = true;
    r.url = format!("{base}/loop");
    let e = send(r, &Direct).await.unwrap_err();
    assert!(e.contains("stopped after 10 redirects"), "{e}");
}

#[tokio::test]
async fn compressed_bodies_are_decoded_and_large_ones_cut() {
    let text = b"{\"rows\":[1,2,3]}".repeat(500);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&text).unwrap();
    let gz = gz.finish().unwrap();
    let mut br = Vec::new();
    {
        let mut w = brotli::CompressorWriter::new(&mut br, 4096, 5, 22);
        w.write_all(&text).unwrap();
    }
    let big = vec![b'x'; 3 << 20];
    let (gz2, br2, big2) = (gz.clone(), br.clone(), big.clone());
    let (port, _) = serve(Arc::new(move |s, _| {
        Some(match s.line().split(' ').nth(1).unwrap_or("") {
            "/gz" => reply("200 OK", &[("content-encoding", "gzip")], &gz2),
            "/br" => reply("200 OK", &[("content-encoding", "br")], &br2),
            "/bad" => reply("200 OK", &[("content-encoding", "gzip")], b"not gzip at all"),
            _ => reply("200 OK", &[], &big2),
        })
    }))
    .await;
    let base = format!("http://127.0.0.1:{port}");

    let r = send(req("GET", format!("{base}/gz")), &Direct).await.unwrap();
    assert_eq!(r.body, text);
    assert_eq!(r.wire_size, gz.len() as u64);
    assert_eq!(r.encoding.as_deref(), Some("gzip"));
    assert!(r.timing.dns_ms.is_none(), "an IP literal is not looked up");

    let r = send(req("GET", format!("{base}/br")), &Direct).await.unwrap();
    assert_eq!(r.body, text);
    assert_eq!(r.encoding.as_deref(), Some("br"));

    let r = send(req("GET", format!("{base}/bad")), &Direct).await.unwrap();
    assert_eq!(r.body, b"not gzip at all", "an undecodable body is shown as it came");
    assert!(r.decode_error.is_some());
    assert_eq!(r.encoding, None);

    let r = send(req("GET", format!("{base}/big")), &Direct).await.unwrap();
    assert!(r.truncated);
    assert_eq!(r.body.len(), 1 << 20);
}

#[tokio::test]
async fn a_server_that_never_answers_times_out() {
    let (port, _) = serve(Arc::new(|_, _| None)).await;
    let mut r = req("GET", format!("http://127.0.0.1:{port}/"));
    r.timeout = Some(Duration::from_millis(300));
    let t = std::time::Instant::now();
    let e = send(r, &Direct).await.unwrap_err();
    assert!(e.contains("timed out after 300 ms"), "{e}");
    assert!(t.elapsed() < Duration::from_secs(3));
}

#[tokio::test]
async fn tls_verifies_by_default_and_no_verify_is_labelled() {
    if std::process::Command::new("openssl").arg("version").output().is_err() {
        eprintln!("skipped: no openssl binary");
        return;
    }
    let dir = std::env::temp_dir().join(format!("opspilot-http-tls-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let ok = std::process::Command::new("openssl")
        .args(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1"])
        .args(["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"])
        .arg("-keyout")
        .arg(dir.join("key.pem"))
        .arg("-out")
        .arg(dir.join("cert.pem"))
        .output()
        .unwrap();
    assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let mut server = tokio::process::Command::new("openssl")
        .args(["s_server", "-quiet", "-www", "-accept", &port.to_string()])
        .arg("-cert")
        .arg(dir.join("cert.pem"))
        .arg("-key")
        .arg(dir.join("key.pem"))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    // Wait for the listener.
    for _ in 0..100 {
        if TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    let url = format!("https://localhost:{port}/");
    let e = send(req("GET", url.clone()), &Direct).await.unwrap_err();
    assert!(e.contains("TLS handshake with localhost failed"), "a self-signed certificate is refused: {e}");

    let mut r = req("GET", url);
    r.tls = Tls::NoVerify;
    let resp = send(r, &Direct).await.unwrap();
    assert_eq!(resp.status, 200);
    let info = resp.tls.unwrap();
    assert!(info.starts_with("TLS 1.3 · TLS13_"), "{info}");
    assert!(info.ends_with("certificate not verified"), "{info}");
    assert!(resp.timing.tls_ms.is_some());

    let _ = server.kill().await;
    let _ = std::fs::remove_dir_all(&dir);
}
