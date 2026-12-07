//! Keyboard-interactive authentication against a real SSH server in-process
//! (`crate::interactive`). Two servers that real deployments look like:
//!
//! - `Pam`: passwords only over keyboard-interactive, as macOS and FreeBSD
//!   ship sshd. The saved password must get in without asking anyone.
//! - `KeyThenCode`: `AuthenticationMethods publickey,keyboard-interactive`.
//!   The key is a partial success; then an empty round (OpenSSH sends one for
//!   a banner) and a one-time code that only the user can answer.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::ssh_key::LineEnding;
use russh::keys::PrivateKey;
use russh::server::{Auth, Handler as ServerHandler, Response, Server};
use russh::{MethodKind, MethodSet};
use tokio::net::TcpListener;

use opspilot_core_ssh::hostkey::HostKeyPolicy;
use opspilot_core_ssh::interactive::{AuthRound, Prompter};
use opspilot_core_ssh::transport::{AuthMethod, Endpoint, Transport};
use opspilot_core_ssh::SshError;

const USER: &str = "tester";
const PASSWORD: &str = "correct horse battery staple";
const CODE: &str = "246810";

#[derive(Clone, Copy)]
enum Mode {
    Pam,
    KeyThenCode,
}

/// What the server saw, for asserting on attempts.
#[derive(Default)]
struct Seen {
    password_attempts: AtomicUsize,
    kbd_answers: Mutex<Vec<Vec<String>>>,
}

struct TestServer {
    mode: Mode,
    seen: Arc<Seen>,
}

impl Server for TestServer {
    type Handler = TestHandler;
    fn new_client(&mut self, _peer: Option<SocketAddr>) -> TestHandler {
        TestHandler { mode: self.mode, seen: Arc::clone(&self.seen), key_ok: false, round: 0 }
    }
}

struct TestHandler {
    mode: Mode,
    seen: Arc<Seen>,
    key_ok: bool,
    round: usize,
}

fn only(m: MethodKind) -> Option<MethodSet> {
    Some(MethodSet::from(&[m][..]))
}

impl ServerHandler for TestHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        self.seen.password_attempts.fetch_add(1, Ordering::SeqCst);
        Ok(Auth::reject())
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        _key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<Auth, Self::Error> {
        match self.mode {
            Mode::KeyThenCode if user == USER => {
                // Right key, and now a code: the partial success.
                self.key_ok = true;
                Ok(Auth::Reject { proceed_with_methods: only(MethodKind::KeyboardInteractive), partial_success: true })
            }
            _ => Ok(Auth::reject()),
        }
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        response: Option<Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        let answers: Option<Vec<String>> =
            response.map(|r| r.map(|b| String::from_utf8_lossy(&b).into_owned()).collect());
        if let Some(a) = &answers {
            self.seen.kbd_answers.lock().unwrap().push(a.clone());
        }
        if user != USER {
            return Ok(Auth::reject());
        }
        let ask = |text: &'static str| Auth::Partial {
            name: "".into(),
            instructions: "".into(),
            prompts: vec![(text.into(), false)].into(),
        };
        match self.mode {
            Mode::Pam => match answers {
                None => Ok(ask("Password: ")),
                Some(a) if a == [PASSWORD] => Ok(Auth::Accept),
                // PAM asks again after a wrong password.
                Some(_) => Ok(ask("Password: ")),
            },
            Mode::KeyThenCode => {
                if !self.key_ok {
                    return Ok(Auth::Reject { proceed_with_methods: only(MethodKind::PublicKey), partial_success: false });
                }
                self.round += 1;
                match (self.round, answers) {
                    // An empty round first: it must be answered with nothing.
                    (1, None) => Ok(Auth::Partial { name: "".into(), instructions: "Welcome".into(), prompts: vec![].into() }),
                    (2, Some(a)) if a.is_empty() => Ok(ask("Verification code: ")),
                    (3, Some(a)) if a == [CODE] => Ok(Auth::Accept),
                    _ => Ok(Auth::Reject { proceed_with_methods: only(MethodKind::KeyboardInteractive), partial_success: true }),
                }
            }
        }
    }
}

async fn start(mode: Mode) -> (SocketAddr, Arc<Seen>) {
    let methods = match mode {
        Mode::Pam => MethodSet::from(&[MethodKind::KeyboardInteractive][..]),
        Mode::KeyThenCode => MethodSet::from(&[MethodKind::PublicKey, MethodKind::KeyboardInteractive][..]),
    };
    let config = Arc::new(russh::server::Config {
        keys: vec![PrivateKey::from(Ed25519Keypair::from_seed(&[7; 32]))],
        methods,
        auth_rejection_time: std::time::Duration::from_millis(1),
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Seen::default());
    let mut server = TestServer { mode, seen: Arc::clone(&seen) };
    tokio::spawn(async move {
        while let Ok((stream, peer)) = listener.accept().await {
            let handler = server.new_client(Some(peer));
            let cfg = Arc::clone(&config);
            tokio::spawn(async move {
                let _ = russh::server::run_stream(cfg, stream, handler).await;
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            });
        }
    });
    (addr, seen)
}

fn tmp(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("opspilot-kbd-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// A client key on disk, for the key half of key-then-code.
fn key_file(dir: &std::path::Path) -> PathBuf {
    let key = PrivateKey::from(Ed25519Keypair::from_seed(&[9; 32]));
    let p = dir.join("id_ed25519");
    std::fs::write(&p, key.to_openssh(LineEnding::LF).unwrap().as_bytes()).unwrap();
    p
}

/// Answers every round the same way, and records what it was asked.
struct Scripted {
    answer: Option<Vec<String>>,
    asked: Mutex<Vec<AuthRound>>,
}

impl Scripted {
    fn new(answer: Option<&[&str]>) -> Arc<Self> {
        Arc::new(Scripted {
            answer: answer.map(|a| a.iter().map(|s| s.to_string()).collect()),
            asked: Mutex::new(Vec::new()),
        })
    }
}

impl Prompter for Scripted {
    fn answer<'a>(
        &'a self,
        round: AuthRound,
    ) -> Pin<Box<dyn std::future::Future<Output = Option<Vec<String>>> + Send + 'a>> {
        self.asked.lock().unwrap().push(round);
        let a = self.answer.clone();
        Box::pin(async move { a })
    }
}

async fn connect(addr: SocketAddr, tag: &str, auth: Vec<AuthMethod>) -> Result<Transport, SshError> {
    Transport::connect(
        Endpoint { host: addr.ip().to_string(), port: addr.port(), user: USER.into(), identity: "kbd".into() },
        &auth,
        HostKeyPolicy::AcceptNew,
        Some(tmp(&format!("{tag}-hosts")).join("known_hosts")),
    )
    .await
}

fn err(r: Result<Transport, SshError>) -> String {
    match r {
        Ok(_) => panic!("expected the login to fail"),
        Err(e) => e.to_string(),
    }
}

#[tokio::test]
async fn a_pam_password_server_takes_the_saved_password_without_asking() {
    let (addr, seen) = start(Mode::Pam).await;
    let p = Scripted::new(Some(&["should not be asked"]));
    let t = connect(addr, "pam", vec![AuthMethod::Password(PASSWORD.into()), AuthMethod::Interactive(p.clone())]).await;
    assert!(t.is_ok(), "{:?}", t.err());
    assert!(p.asked.lock().unwrap().is_empty(), "the user was asked for a password OpsPilot had");
    // keyboard-interactive is tried before `password`, which this server does
    // not offer at all; trying it would only burn an attempt.
    assert_eq!(seen.password_attempts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_wrong_saved_password_is_sent_once_then_the_user_is_asked() {
    let (addr, seen) = start(Mode::Pam).await;
    let p = Scripted::new(Some(&[PASSWORD]));
    let t = connect(addr, "pam-retry", vec![AuthMethod::Password("stale".into()), AuthMethod::Interactive(p.clone())]).await;
    assert!(t.is_ok(), "{:?}", t.err());
    let asked = p.asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].prompts[0].text, "Password: ");
    assert!(!asked[0].prompts[0].echo, "a password prompt is a hidden field");
    assert_eq!(asked[0].user, USER, "the round names who is being logged in");
    assert_eq!(*seen.kbd_answers.lock().unwrap(), [vec!["stale".to_string()], vec![PASSWORD.to_string()]]);
}

#[tokio::test]
async fn a_key_then_a_code_logs_in_after_the_partial_success() {
    let (addr, seen) = start(Mode::KeyThenCode).await;
    let dir = tmp("ktc");
    let p = Scripted::new(Some(&[CODE]));
    let t = connect(
        addr,
        "ktc",
        vec![
            AuthMethod::PrivateKey { path: key_file(&dir), passphrase: None },
            AuthMethod::Interactive(p.clone()),
        ],
    )
    .await;
    assert!(t.is_ok(), "{:?}", t.err());
    let asked = p.asked.lock().unwrap();
    assert_eq!(asked.len(), 1, "the empty round is answered without the user");
    assert_eq!(asked[0].prompts[0].text, "Verification code: ");
    assert_eq!(seen.kbd_answers.lock().unwrap().last().unwrap(), &[CODE.to_string()]);
}

#[tokio::test]
async fn without_anyone_to_ask_the_error_says_what_the_server_wants() {
    let (addr, seen) = start(Mode::KeyThenCode).await;
    let dir = tmp("ktc-none");
    let e = err(connect(
        addr,
        "ktc-none",
        vec![
            AuthMethod::PrivateKey { path: key_file(&dir), passphrase: None },
            AuthMethod::Password(PASSWORD.into()),
        ],
    )
    .await);
    // Not asserted: "accepted part of the login". russh 0.62's server resets
    // `partial_success` to false right after setting it on a publickey reject
    // (server/encrypted.rs), so this server cannot say the key was half the
    // login; OpenSSH does, and the client then says so. The question itself
    // is what the user needs, and it is named either way.
    assert!(e.contains("Verification code:"), "{e}");
    // The password is never offered: after the key, the server listed only
    // keyboard-interactive, and a code prompt is not a password prompt.
    assert_eq!(seen.password_attempts.load(Ordering::SeqCst), 0);
    assert!(
        !seen.kbd_answers.lock().unwrap().iter().flatten().any(|a| a == PASSWORD),
        "the password was sent as a one-time code"
    );
}

#[tokio::test]
async fn declining_the_questions_ends_the_login() {
    let (addr, _) = start(Mode::KeyThenCode).await;
    let dir = tmp("ktc-cancel");
    let p = Scripted::new(None);
    let e = err(connect(
        addr,
        "ktc-cancel",
        vec![AuthMethod::PrivateKey { path: key_file(&dir), passphrase: None }, AuthMethod::Interactive(p)],
    )
    .await);
    assert!(e.contains("cancelled"), "{e}");
}

#[tokio::test]
async fn a_wrong_code_is_reported_and_not_retried_forever() {
    let (addr, _) = start(Mode::KeyThenCode).await;
    let dir = tmp("ktc-wrong");
    let p = Scripted::new(Some(&["000000"]));
    let e = err(connect(
        addr,
        "ktc-wrong",
        vec![AuthMethod::PrivateKey { path: key_file(&dir), passphrase: None }, AuthMethod::Interactive(p.clone())],
    )
    .await);
    assert!(e.contains("accepted part of the login"), "{e}");
    assert_eq!(p.asked.lock().unwrap().len(), 1, "one exchange, one question");
}

#[test]
fn debug_output_never_contains_a_secret() {
    let m = [
        AuthMethod::Password("hunter2".into()),
        AuthMethod::PrivateKey { path: "/k".into(), passphrase: Some("hunter2".into()) },
    ];
    let s = format!("{m:?}");
    assert!(!s.contains("hunter2"), "{s}");
    assert!(s.contains("<redacted>"), "{s}");
}
