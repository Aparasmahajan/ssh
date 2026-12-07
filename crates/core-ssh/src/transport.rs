//! The SSH transport, and shell channels over it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use russh::client::{self, Handle, KeyboardInteractiveAuthResponse, Msg};
use russh::MethodKind;
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg};
use russh::{Channel, ChannelMsg, Disconnect};
use tokio::sync::{mpsc, watch};

use crate::agent;
use crate::interactive::{self, Answer, AuthRound, Prompter, Question};
use crate::hostkey::{self, HostKeyPolicy, Verdict};

/// A connection the server opened back to us for a remote (`-R`) forward.
pub struct ForwardedConnection {
    pub channel: Channel<Msg>,
    /// The `bind_address:port` on the server that accepted it.
    pub connected_port: u16,
}

/// §6.1: "Widen the SSH channel window too. `russh` defaults are small (~2 MB or
/// less); a narrow channel window stalls you no matter how deep the SFTP pipeline
/// is. Set it to ≥ 8 MB and adjust proactively, not lazily."
///
/// 32 MiB, measured. russh refills a window only once it falls below half, so
/// the server can have between half and all of it in flight: the window must
/// be about twice the bandwidth-delay product. At 8 MiB an SFTP download
/// through a 40 ms RTT link stopped at 81 MB/s whatever the request window
/// (fixed at 128 requests: 82 MB/s); at 32 MiB it reached 219 MB/s
/// (`core-sftp/tests/sshd.rs`). That covers 1 Gb/s to ~100 ms RTT.
///
/// It is not a buffer: what russh holds per channel is bounded by its channel
/// queue, and TCP pushes back beyond that.
const WINDOW_SIZE: u32 = 32 * 1024 * 1024;
const MAX_PACKET: u32 = 64 * 1024;

/// Server-opened connections for one remote forward that have not been picked
/// up yet. Like a `listen()` backlog: past it, new connections are refused
/// rather than queued without limit (§13.1 rule 7).
const FORWARD_BACKLOG: usize = 64;

/// How long a connect may take before it is reported as failed.
///
/// Without these the OS decides: a host that drops SYNs takes ~2 min on Linux,
/// and one that accepts TCP but never speaks SSH (a wedged sshd, a port that is
/// not sshd at all, a black-holing load balancer) waits forever.
#[derive(Clone, Copy, Debug)]
pub struct Timeouts {
    /// TCP connect, SSH version exchange, key exchange and the host key check.
    pub connect: std::time::Duration,
    /// Authentication. Longer, because it can legitimately wait on a person:
    /// a hardware key waiting for a touch, or an agent confirmation prompt.
    pub auth: std::time::Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Timeouts {
            connect: std::time::Duration::from_secs(20),
            auth: std::time::Duration::from_secs(90),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error("connect failed: {0}")]
    Connect(String),
    #[error("host key rejected — {0}")]
    HostKey(String),
    #[error("authentication failed: {0}")]
    Auth(String),
    #[error("channel error: {0}")]
    Channel(String),
    #[error("sftp error: {0}")]
    Sftp(String),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
}

/// Identifies a transport. §8.1 keys transports by the whole tuple, not by host:
/// two identities on one host are two transports, because they authenticate
/// differently and must not share credentials.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Endpoint {
    pub host: String,
    pub port: u16,
    pub user: String,
    /// Names the identity (e.g. "deploy", "backup"). Part of the key so
    /// `SFTP·deploy` and `SFTP·backup` never collapse onto one connection.
    pub identity: String,
}

#[derive(Clone)]
pub enum AuthMethod {
    Password(String),
    /// An OpenSSH private key file, optionally encrypted.
    PrivateKey {
        path: PathBuf,
        passphrase: Option<String>,
    },
    /// Whatever the running SSH agent holds.
    ///
    /// This is what most people actually use, and it is the only method that can
    /// succeed with **no prompt of any kind** — which is also what makes it the
    /// only one §8.2's speculative connect could ever be allowed to use.
    ///
    /// Carries no secret: the private key never leaves the agent. OpsPilot sends
    /// the signature request and the agent signs it.
    Agent,
    /// Questions from the server that only the user can answer: a one-time
    /// code, a Duo push, a password the server asks for its own way
    /// (keyboard-interactive, `crate::interactive`).
    ///
    /// Keyboard-interactive is tried whenever the server offers it and there
    /// is a password or this to answer with. Leave this out where nobody may
    /// be asked: §8.2's speculative connect "never speculatively connects when
    /// auth would prompt the user".
    Interactive(Arc<dyn Prompter>),
}

/// Written out so a secret can never reach a log line or a panic message
/// (§12.3: "Write manual `Debug` impls printing `<redacted>`").
impl std::fmt::Debug for AuthMethod {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AuthMethod::Password(_) => f.write_str("Password(<redacted>)"),
            AuthMethod::PrivateKey { path, passphrase } => f
                .debug_struct("PrivateKey")
                .field("path", path)
                .field("passphrase", &passphrase.as_ref().map(|_| "<redacted>"))
                .finish(),
            AuthMethod::Agent => f.write_str("Agent"),
            AuthMethod::Interactive(_) => f.write_str("Interactive"),
        }
    }
}

/// One attempt in the order [`Transport::authenticate`] tries them.
enum Step<'a> {
    Key(&'a PathBuf, Option<&'a str>),
    Agent,
    KeyboardInteractive,
    Password(&'a str),
}

impl Step<'_> {
    /// The SSH method name, to compare with what the server says it accepts.
    fn kind(&self) -> MethodKind {
        match self {
            Step::Key(..) | Step::Agent => MethodKind::PublicKey,
            Step::KeyboardInteractive => MethodKind::KeyboardInteractive,
            Step::Password(_) => MethodKind::Password,
        }
    }
}

/// Client-side handler. Its only job is the host key check, and getting that
/// wrong is the difference between SSH and a plaintext socket with extra steps.
struct ClientHandler {
    host: String,
    port: u16,
    policy: HostKeyPolicy,
    known_hosts: Option<PathBuf>,
    verdict: Arc<Mutex<Option<Verdict>>>,
    /// Never written, and the compiler is right to say so.
    ///
    /// Populating it needs russh's `kex_done` hook, whose `negotiation::Names`
    /// argument type is private in 0.62 — the override does not compile. So the
    /// status rail reports the cipher as `n/a` rather than guessing. The field
    /// stays because the `Transport` side of the pair is real and the plumbing
    /// should not have to be rebuilt when russh exports the type.
    #[allow(dead_code)]
    negotiated: Arc<Mutex<Option<Negotiated>>>,
    /// Where to deliver channels the SERVER opens at us.
    ///
    /// A remote forward inverts the usual direction: the listener lives on the
    /// server, and each accepted connection arrives here as a new channel. The
    /// handler cannot do the work itself — it has no access to the forward's
    /// target — so it hands the channel to whoever registered for that port.
    forwarded: Arc<Mutex<HashMap<u16, mpsc::Sender<ForwardedConnection>>>>,
}

/// How a keyboard-interactive exchange ended, short of an error.
enum KbdOutcome {
    In,
    /// Rejected, with what the server accepts next (when it said) and why,
    /// for the message.
    Rejected(Option<russh::client::AuthResult>, String),
}

/// What the two ends agreed on during key exchange.
///
/// **Never populated on russh 0.62.** The only hook that carries this is
/// `Handler::kex_done`, whose `names: &negotiation::Names` parameter cannot be
/// named from outside the crate — `russh::negotiation` is private and there is
/// no public accessor on `Handle` or `Session`. So the type exists and the
/// plumbing is in place, and the status rail reports the cipher as unknown
/// rather than displaying a plausible guess.
///
/// Fixing this needs an upstream change (export `negotiation::Names`, or add an
/// accessor). Recorded in COMPLETED.md.
#[derive(Clone, Debug, Default)]
pub struct Negotiated {
    pub kex: String,
    pub host_key: String,
    pub cipher: String,
    pub mac: String,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let verdict = match &self.known_hosts {
            Some(path) => {
                hostkey::verify(&self.host, self.port, server_public_key, path, self.policy)
            }
            None => Verdict::Error("no known_hosts path configured".into()),
        };
        let accepted = verdict.accepted();
        *self.verdict.lock().unwrap() = Some(verdict);
        Ok(accepted)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        let port = connected_port as u16;
        let sink = self
            .forwarded
            .lock()
            .ok()
            .and_then(|m| m.get(&port).cloned());
        let _ = connected_address;
        let refused = match sink {
            // Never `send().await` here: this handler runs on the transport's
            // own task, so waiting would stall every channel on the connection.
            Some(tx) => match tx.try_send(ForwardedConnection {
                channel,
                connected_port: port,
            }) {
                Ok(()) => None,
                // Backlog full (a connection flood faster than the forward
                // accepts) or the forward stopped: refuse this one.
                Err(e) => Some(e.into_inner().channel),
            },
            // Nobody is listening for this port. Closing beats leaking a
            // channel per connection for a forward that was stopped.
            None => Some(channel),
        };
        if let Some(channel) = refused {
            let _ = channel.close().await;
        }
        Ok(())
    }
}

pub struct Transport {
    handle: Handle<ClientHandler>,
    endpoint: Endpoint,
    forwarded: Arc<Mutex<HashMap<u16, mpsc::Sender<ForwardedConnection>>>>,
    negotiated: Arc<Mutex<Option<Negotiated>>>,
    /// Milliseconds for the TCP connect. Not a live RTT — see `connect_rtt_ms`.
    connect_rtt_ms: u32,
    /// The jump host this connection runs through, kept alive with it.
    via: Option<Arc<Transport>>,
}

impl Transport {
    /// Connect and authenticate, with the default [`Timeouts`].
    pub async fn connect(
        endpoint: Endpoint,
        auth: &[AuthMethod],
        policy: HostKeyPolicy,
        known_hosts: Option<PathBuf>,
    ) -> Result<Transport, SshError> {
        Self::connect_with(endpoint, auth, policy, known_hosts, Timeouts::default()).await
    }

    /// Connect and authenticate, each phase bounded by `timeouts`.
    pub async fn connect_with(
        endpoint: Endpoint,
        auth: &[AuthMethod],
        policy: HostKeyPolicy,
        known_hosts: Option<PathBuf>,
        timeouts: Timeouts,
    ) -> Result<Transport, SshError> {
        Self::connect_via(endpoint, auth, policy, known_hosts, timeouts, None).await
    }

    /// [`connect_with`], optionally through a jump host: the target's SSH
    /// session runs inside a `direct-tcpip` channel on `via` (OpenSSH's
    /// ProxyJump). The target's host key is verified exactly as for a direct
    /// connection; the jump host only carries bytes it cannot read. `via` is
    /// kept alive as long as the returned transport.
    ///
    /// [`connect_with`]: Transport::connect_with
    pub async fn connect_via(
        endpoint: Endpoint,
        auth: &[AuthMethod],
        policy: HostKeyPolicy,
        known_hosts: Option<PathBuf>,
        timeouts: Timeouts,
        via: Option<Arc<Transport>>,
    ) -> Result<Transport, SshError> {
        let config = client::Config {
            // §14.6: "TCP_NODELAY on every socket. Nagle's algorithm adds up to
            // 40 ms to interactive traffic. This is one line and it is not
            // optional." russh's default is false, so this line IS the fix.
            nodelay: true,
            window_size: WINDOW_SIZE,
            maximum_packet_size: MAX_PACKET,
            // §8.3: "Adaptive keepalive: start 30 s".
            keepalive_interval: Some(std::time::Duration::from_secs(30)),
            keepalive_max: 3,
            ..Default::default()
        };

        let verdict = Arc::new(Mutex::new(None));
        let negotiated = Arc::new(Mutex::new(None));
        let forwarded: Arc<Mutex<HashMap<u16, mpsc::Sender<ForwardedConnection>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let handler = ClientHandler {
            host: endpoint.host.clone(),
            port: endpoint.port,
            policy,
            known_hosts: known_hosts.or_else(hostkey::default_known_hosts),
            verdict: Arc::clone(&verdict),
            negotiated: Arc::clone(&negotiated),
            forwarded: Arc::clone(&forwarded),
        };

        // Timed around the TCP connect and handshake. This is a real
        // measurement of the path, and it is reported as such — §4's live
        // per-keystroke RTT needs a probe that does not exist yet, and showing a
        // made-up number would be worse than showing this one honestly.
        let started = std::time::Instant::now();
        let config = Arc::new(config);
        let (host, port) = (endpoint.host.clone(), endpoint.port);
        let jump = via.clone();
        let connecting = async move {
            match jump {
                None => client::connect(config, (host.as_str(), port), handler).await,
                Some(j) => {
                    // The bastion resolves and connects to the target.
                    let channel = j
                        .open_direct_tcpip(&host, port, "127.0.0.1", 0)
                        .await
                        .map_err(|e| russh::Error::IO(std::io::Error::other(e.to_string())))?;
                    client::connect_stream(config, channel.into_stream(), handler).await
                }
            }
        };
        let mut handle = tokio::time::timeout(timeouts.connect, connecting)
            .await
            .map_err(|_| {
                SshError::Connect(format!(
                    "no SSH answer from {}:{} after {} s",
                    endpoint.host,
                    endpoint.port,
                    timeouts.connect.as_secs()
                ))
            })?
            .map_err(|e| {
            // A rejected host key surfaces from russh as a generic failure, so
            // report the verdict instead — "connection closed" would send the
            // user looking at their network when the answer is on screen.
            if let Some(v) = verdict.lock().unwrap().as_ref() {
                if !v.accepted() {
                    return SshError::HostKey(v.message(&endpoint.host));
                }
            }
            SshError::Connect(e.to_string())
        })?;

        let connect_rtt_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;

        match tokio::time::timeout(
            timeouts.auth,
            Self::authenticate(&mut handle, &endpoint, auth),
        )
        .await
        {
            Ok(r) => r?,
            Err(_) => {
                // Leave nothing half-open on the server.
                let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
                return Err(SshError::Auth(format!(
                    "no answer after {} s",
                    timeouts.auth.as_secs()
                )));
            }
        }
        Ok(Transport {
            handle,
            endpoint,
            negotiated,
            connect_rtt_ms,
            forwarded,
            via,
        })
    }

    /// Try each method until one gets in.
    ///
    /// Order: the configured key, then the agent (as given), then
    /// keyboard-interactive, then the password. That is OpenSSH's own
    /// preference, and it puts the methods that need nobody first.
    ///
    /// After every rejection the server says which methods may continue, and a
    /// method it did not list is skipped rather than tried: each attempt counts
    /// against its MaxAuthTries (6 by default). A *partial* success (the key
    /// was right, now a code) is just a rejection that lists what is left, so
    /// the same loop carries on to keyboard-interactive.
    async fn authenticate(
        handle: &mut Handle<ClientHandler>,
        endpoint: &Endpoint,
        auth: &[AuthMethod],
    ) -> Result<(), SshError> {
        let password = auth.iter().find_map(|m| match m {
            AuthMethod::Password(p) => Some(p.as_str()),
            _ => None,
        });
        let prompter = auth.iter().find_map(|m| match m {
            AuthMethod::Interactive(p) => Some(p.as_ref()),
            _ => None,
        });

        let mut steps: Vec<Step> = auth
            .iter()
            .filter_map(|m| match m {
                AuthMethod::PrivateKey { path, passphrase } => Some(Step::Key(path, passphrase.as_deref())),
                AuthMethod::Agent => Some(Step::Agent),
                _ => None,
            })
            .collect();
        if password.is_some() || prompter.is_some() {
            steps.push(Step::KeyboardInteractive);
        }
        if let Some(p) = password {
            steps.push(Step::Password(p));
        }

        let mut last = String::from("no authentication methods were offered");
        // What the server accepts next; unknown until it first says.
        let mut accepts: Option<Vec<MethodKind>> = None;
        let mut partial = false;
        // Questions nobody here could answer, for the message.
        let mut asked: Option<String> = None;

        for step in &steps {
            if let Some(a) = &accepts {
                if !a.contains(&step.kind()) {
                    continue;
                }
            }
            let rejected = match step {
                Step::Key(path, passphrase) => {
                    let key = load_secret_key(path, *passphrase)
                        .map_err(|e| SshError::Auth(format!("{}: {e}", path.display())))?;
                    // Let the server pick the RSA hash; ed25519 ignores it.
                    let best = handle
                        .best_supported_rsa_hash()
                        .await
                        .map_err(|e| SshError::Auth(e.to_string()))?
                        .flatten();
                    let r = handle
                        .authenticate_publickey(
                            &endpoint.user,
                            PrivateKeyWithHashAlg::new(Arc::new(key), best),
                        )
                        .await
                        .map_err(|e| SshError::Auth(e.to_string()))?;
                    last = format!("key rejected: {}", path.display());
                    r
                }
                Step::Agent => match agent::authenticate(handle, &endpoint.user).await {
                    Ok(true) => return Ok(()),
                    Ok(false) => {
                        last = "the agent's keys were all rejected".into();
                        continue;
                    }
                    Err(e) => {
                        // A missing agent is not a failure of the connection —
                        // it is one method that cannot be tried. Say which, and
                        // let the next method run.
                        last = e;
                        continue;
                    }
                },
                Step::Password(p) => {
                    let r = handle
                        .authenticate_password(&endpoint.user, p.to_string())
                        .await
                        .map_err(|e| SshError::Auth(e.to_string()))?;
                    last = "password rejected".into();
                    r
                }
                Step::KeyboardInteractive => {
                    match Self::keyboard_interactive(handle, endpoint, password, prompter).await? {
                        KbdOutcome::In => return Ok(()),
                        KbdOutcome::Rejected(r, why) => {
                            if why.starts_with("the server asks") {
                                asked = Some(why.clone());
                            }
                            last = why;
                            match r {
                                Some(r) => r,
                                None => continue,
                            }
                        }
                    }
                }
            };
            match rejected {
                russh::client::AuthResult::Success => return Ok(()),
                russh::client::AuthResult::Failure { remaining_methods, partial_success } => {
                    if partial_success {
                        partial = true;
                    }
                    accepts = Some(remaining_methods.to_vec());
                }
            }
        }

        if partial {
            // The server took part of it and wants more than OpsPilot has. Say
            // what, or "key rejected" sends the user after a key that worked.
            let wants: Vec<&str> = accepts.iter().flatten().map(<&str>::from).collect();
            last = format!("the server accepted part of the login and still wants: {}", wants.join(", "));
            if let Some(a) = asked {
                last = format!("{last} ({a})");
            }
        }
        Err(SshError::Auth(last))
    }

    /// One keyboard-interactive exchange, all rounds of it.
    async fn keyboard_interactive(
        handle: &mut Handle<ClientHandler>,
        endpoint: &Endpoint,
        password: Option<&str>,
        prompter: Option<&dyn Prompter>,
    ) -> Result<KbdOutcome, SshError> {
        let err = |e: russh::Error| SshError::Auth(e.to_string());
        let mut reply = handle
            .authenticate_keyboard_interactive_start(&endpoint.user, None)
            .await
            .map_err(err)?;
        let mut password_used = false;
        let mut why = String::from("keyboard-interactive rejected");

        for _ in 0..=interactive::MAX_ROUNDS {
            let (name, instructions, prompts) = match reply {
                KeyboardInteractiveAuthResponse::Success => return Ok(KbdOutcome::In),
                KeyboardInteractiveAuthResponse::Failure { remaining_methods, partial_success } => {
                    if password_used {
                        why = "password rejected".into();
                    }
                    return Ok(KbdOutcome::Rejected(
                        Some(russh::client::AuthResult::Failure { remaining_methods, partial_success }),
                        why,
                    ));
                }
                KeyboardInteractiveAuthResponse::InfoRequest { name, instructions, prompts } => {
                    (name, instructions, prompts)
                }
            };
            let questions: Vec<Question> =
                prompts.into_iter().map(|p| Question { text: p.prompt, echo: p.echo }).collect();

            let answers = match interactive::decide(&questions, password, password_used, prompter.is_some()) {
                Answer::Auto(a) => {
                    password_used |= !a.is_empty();
                    a
                }
                Answer::Ask => {
                    let n = questions.len();
                    let round = AuthRound {
                        host: endpoint.host.clone(),
                        port: endpoint.port,
                        user: endpoint.user.clone(),
                        name,
                        instructions,
                        prompts: questions,
                    };
                    let Some(p) = prompter else { unreachable!("decide only asks when it can") };
                    match p.answer(round).await {
                        Some(a) if a.len() == n => a,
                        Some(_) => return Err(SshError::Auth("wrong number of answers".into())),
                        None => return Err(SshError::Auth("cancelled".into())),
                    }
                }
                Answer::Nobody(asked) => {
                    // Abandoning the exchange is allowed: the next method's
                    // request starts over (RFC 4256 §3.4).
                    return Ok(KbdOutcome::Rejected(None, format!("the server asks for {asked}")));
                }
            };
            reply = handle
                .authenticate_keyboard_interactive_respond(answers)
                .await
                .map_err(err)?;
        }
        Err(SshError::Auth(format!(
            "the server asked more than {} rounds of questions",
            interactive::MAX_ROUNDS
        )))
    }

    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    /// The negotiated algorithms — always `None` today, see [`Negotiated`].
    pub fn negotiated(&self) -> Option<Negotiated> {
        self.negotiated.lock().ok().and_then(|g| g.clone())
    }

    /// Time for the TCP connect plus handshake, in ms.
    /// The jump host, if this connection runs through one.
    pub fn via(&self) -> Option<&Endpoint> {
        self.via.as_ref().map(|v| v.endpoint())
    }

    pub fn connect_rtt_ms(&self) -> u32 {
        self.connect_rtt_ms
    }

    /// Open an interactive shell. §8.1: this is a *channel*, not a new
    /// connection, which is the entire reason a second tab is cheap.
    pub async fn open_shell(&self, rows: u16, cols: u16) -> Result<Shell, SshError> {
        let channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;

        channel
            .request_pty(true, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        channel
            .request_shell(true)
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;

        Ok(Shell::new(channel, rows, cols))
    }

    /// Ask the server to listen on `address:port` and send us each connection.
    ///
    /// Returns the port actually bound — asking for 0 lets the server choose,
    /// and the caller needs to know which one it got.
    pub async fn request_remote_forward(
        &self,
        address: &str,
        port: u16,
    ) -> Result<(u16, mpsc::Receiver<ForwardedConnection>), SshError> {
        let granted = self
            .handle
            .tcpip_forward(address, port as u32)
            .await
            .map_err(|e| SshError::Channel(format!("remote forward {address}:{port}: {e}")))?;
        // The server echoes 0 when it was given a concrete port.
        let bound = if granted == 0 { port } else { granted as u16 };

        let (tx, rx) = mpsc::channel(FORWARD_BACKLOG);
        self.forwarded
            .lock()
            .map_err(|_| SshError::Channel("forward table poisoned".into()))?
            .insert(bound, tx);
        Ok((bound, rx))
    }

    /// Stop a remote forward and stop accepting its channels.
    pub async fn cancel_remote_forward(&self, address: &str, port: u16) {
        let _ = self.handle.cancel_tcpip_forward(address, port as u32).await;
        if let Ok(mut m) = self.forwarded.lock() {
            m.remove(&port);
        }
    }

    /// Open a `direct-tcpip` channel — the client side of a `-L` forward.
    ///
    /// §8.1: a forward is a channel on the existing transport, so starting one
    /// costs a channel open rather than a handshake.
    pub async fn open_direct_tcpip(
        &self,
        target_host: &str,
        target_port: u16,
        originator_ip: &str,
        originator_port: u16,
    ) -> Result<Channel<Msg>, SshError> {
        self.handle
            .channel_open_direct_tcpip(
                target_host,
                target_port as u32,
                originator_ip,
                originator_port as u32,
            )
            .await
            .map_err(|e| SshError::Channel(e.to_string()))
    }

    /// A raw channel with the SFTP subsystem started, for the transfer engine
    /// (`core-sftp`), which drives `RawSftpSession` itself so it can keep many
    /// requests in flight (§6.1). §8.1: a channel, not a connection.
    pub async fn open_sftp_channel(&self) -> Result<Channel<Msg>, SshError> {
        let channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        Ok(channel)
    }

    /// Run `command` on the server over a new channel, without a PTY. The
    /// caller owns the channel: stdin via its write half, stdout, stderr and the
    /// exit status via its read half. Used by §6.2's tar-pipe.
    ///
    /// `command` goes to the remote user's shell. Quote everything that came
    /// from a path or a user.
    pub async fn open_exec(&self, command: &str) -> Result<Channel<Msg>, SshError> {
        let channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        channel
            .exec(true, command)
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        Ok(channel)
    }

    /// Open the SFTP subsystem on its own channel over the same transport.
    pub async fn open_sftp(&self) -> Result<crate::sftp::Sftp, SshError> {
        let channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        crate::sftp::Sftp::new(channel).await
    }

    pub async fn disconnect(&self) {
        let _ = self
            .handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
    }
}

/// An interactive shell channel.
///
/// Output is pushed onto an mpsc channel by a task that owns the russh channel;
/// input goes back the other way. The consumer never touches russh directly,
/// which keeps the terminal side free of async plumbing.
///
/// Every queue is bounded (§13.1 rule 7). Input is refused, not buffered, once
/// the remote stops reading it; output waits for the consumer.
///
/// Reading and writing are separate tasks. One loop doing both deadlocks on a
/// large paste: while it waits for channel window to send input, nothing reads
/// output, so a remote blocked writing its echo never drains its input. The
/// Docker and Kubernetes execs hit exactly this (COMPLETED.md, Phase 16).
pub struct Shell {
    input: mpsc::Sender<Vec<u8>>,
    /// Latest size wins. A watch, not a queue: a burst of resizes from a window
    /// drag collapses to the final one, and none is ever dropped as "full".
    resize: watch::Sender<(u16, u16)>,
    /// Set by `close`, by `Drop`, or by the reader when the remote ends. Both
    /// tasks stop on it — including mid-write and mid-delivery, so closing a
    /// shell whose server has stalled still ends both tasks.
    stop: Arc<watch::Sender<bool>>,
    output: Option<mpsc::Receiver<Vec<u8>>>,
}

/// Keystroke batches waiting for channel window. A typed key is one batch; a
/// paste is one batch per clipboard read. 256 is far beyond anything a person
/// produces while the remote is still reading.
const SHELL_INPUT_DEPTH: usize = 256;
/// Output chunks in flight to the parser. Each is at most one SSH packet
/// (`MAX_PACKET`, 64 KiB), so this bounds the queue at 4 MiB.
const SHELL_OUTPUT_DEPTH: usize = 64;

/// Resolves once `stop` is set or its sender is gone. Safe to re-create after a
/// previous instance was dropped unresolved: `wait_for` checks the current
/// value first.
async fn stopped(stop: &mut watch::Receiver<bool>) {
    let _ = stop.wait_for(|s| *s).await;
}

impl Shell {
    fn new(channel: Channel<Msg>, rows: u16, cols: u16) -> Shell {
        let (in_tx, mut in_rx) = mpsc::channel::<Vec<u8>>(SHELL_INPUT_DEPTH);
        let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>(SHELL_OUTPUT_DEPTH);
        let (rs_tx, mut rs_rx) = watch::channel((rows, cols));
        let (stop_tx, stop_rx) = watch::channel(false);
        let stop_tx = Arc::new(stop_tx);
        let (mut read, write) = channel.split();

        let mut stop = stop_rx.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = stopped(&mut stop) => break,
                    bytes = in_rx.recv() => {
                        let Some(bytes) = bytes else { break };
                        // A write blocks while the remote's window is shut.
                        // Racing it against `stop` is what lets close finish
                        // against a server that has stopped reading.
                        tokio::select! {
                            biased;
                            _ = stopped(&mut stop) => break,
                            r = write.data_bytes(bytes) => if r.is_err() { return },
                        }
                    }
                    changed = rs_rx.changed() => {
                        if changed.is_err() { break }
                        let (rows, cols) = *rs_rx.borrow_and_update();
                        let _ = write.window_change(cols as u32, rows as u32, 0, 0).await;
                    }
                }
            }
            // Neither waits on channel window, but both go through the
            // transport's queue, which a remote that has stopped reading the
            // socket can back up. Bounded, so this task always ends.
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
                let _ = write.eof().await;
                let _ = write.close().await;
            })
            .await;
        });

        let mut stop = stop_rx;
        let stop_writer = Arc::clone(&stop_tx);
        tokio::spawn(async move {
            loop {
                let msg = tokio::select! {
                    biased;
                    _ = stopped(&mut stop) => break,
                    m = read.wait() => m,
                };
                let data = match msg {
                    Some(ChannelMsg::Data { data }) => data,
                    // stderr from a shell belongs on screen with everything
                    // else; a terminal has one output stream.
                    Some(ChannelMsg::ExtendedData { data, .. }) => data,
                    Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                    Some(_) => continue,
                };
                tokio::select! {
                    biased;
                    _ = stopped(&mut stop) => break,
                    r = out_tx.send(data.to_vec()) => if r.is_err() { break },
                }
            }
            // The remote ended (or the consumer went away): the writer has
            // nothing left to do, and closing politely beats abandoning it.
            stop_writer.send_replace(true);
            // `out_tx` drops here, which ends the consumer's stream.
        });

        Shell {
            input: in_tx,
            resize: rs_tx,
            stop: stop_tx,
            output: Some(out_rx),
        }
    }

    /// Take the output stream. Callable once — the receiver is moved to whoever
    /// drives the terminal.
    pub fn take_output(&mut self) -> Option<mpsc::Receiver<Vec<u8>>> {
        self.output.take()
    }

    /// Queue input. Never blocks: this is called from the IPC thread, and a
    /// stalled server must not freeze the window. Refused once the remote has
    /// stopped reading and the queue is full.
    pub fn write(&self, bytes: Vec<u8>) -> Result<(), SshError> {
        if *self.stop.borrow() {
            return Err(SshError::Channel("shell closed".into()));
        }
        self.input.try_send(bytes).map_err(|e| match e {
            mpsc::error::TrySendError::Full(_) => SshError::Channel(
                "input not accepted: the remote is not reading its input".into(),
            ),
            mpsc::error::TrySendError::Closed(_) => SshError::Channel("shell closed".into()),
        })
    }

    pub fn resize(&self, rows: u16, cols: u16) -> Result<(), SshError> {
        if *self.stop.borrow() {
            return Err(SshError::Channel("shell closed".into()));
        }
        self.resize
            .send((rows, cols))
            .map_err(|_| SshError::Channel("shell closed".into()))
    }

    /// Close the channel. Idempotent, never blocks, and completes even if the
    /// server has stopped responding: both tasks end and the output stream
    /// closes.
    pub fn close(&self) {
        self.stop.send_replace(true);
    }
}

impl Drop for Shell {
    fn drop(&mut self) {
        self.close();
    }
}
