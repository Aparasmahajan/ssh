//! Remote connections: the transport pool, and SFTP commands over it.
//!
//! CLAUDE.md §8.1 is the design:
//!
//! > "One SSH transport per host; SSH sessions, SFTP profiles, and port forwards
//! > multiplex as channels over it. This is what makes a new tab cost 20 ms while
//! > Termius re-handshakes for 900 ms."
//! >
//! > "But: the PRD requires multiple SFTP identities per host, and different
//! > usernames/keys need *separate* transports."
//!
//! So the pool is keyed by the whole `(host, port, user, identity)` tuple, not by
//! host. Opening a shell and browsing files on the same identity share one
//! handshake; `SFTP·deploy` and `SFTP·backup` deliberately do not.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use opspilot_core_ssh::hostkey::HostKeyPolicy;
use opspilot_core_ssh::transport::{AuthMethod, Endpoint, SshError, Timeouts, Transport};
use opspilot_core_ssh::{Entry, EntryKind, Prompter};
use serde::{Deserialize, Serialize};

/// The async runtime for network I/O.
///
/// §3: "tokio (many-connection I/O)". Deliberately separate from the terminal
/// hot path, which §13.2 keeps on a dedicated OS thread — this runtime exists
/// for sockets, not for keystrokes. Created on first use, so a session that
/// never connects to anything pays nothing at startup (§14.5).
pub fn runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("opspilot-net")
            .build()
            .expect("failed to start the network runtime")
    })
}

/* ---- Wire types ----------------------------------------------------------- */

#[derive(Deserialize, Clone, Debug)]
pub struct AuthSpec {
    /// Plaintext typed for this one connect. Stays in memory for its duration,
    /// is never logged, never stored, and never returned to the webview.
    ///
    /// Prefer [`AuthSpec::password_ref`]: a saved host should carry a reference,
    /// so the password never crosses IPC at all.
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub passphrase: Option<String>,
    /// A vault reference such as `vault:prod/deploy` (§12.3). Resolved here, in
    /// the native process; the webview only ever holds the reference.
    #[serde(default)]
    pub password_ref: Option<String>,
    /// Same, for an encrypted private key's passphrase.
    #[serde(default)]
    pub passphrase_ref: Option<String>,
    /// Offer the SSH agent's keys. `None` means yes, as with `ssh`.
    #[serde(default)]
    pub use_agent: Option<bool>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct ConnectRequest {
    pub host: String,
    pub port: u16,
    pub user: String,
    /// Names the identity ("deploy", "backup"). Part of the pool key.
    pub identity: String,
    pub auth: AuthSpec,
    /// "strict" | "accept-new" | "verify-only". Defaults to accept-new.
    pub host_key_policy: Option<String>,
    /// Jump host, OpenSSH ProxyJump style: `[user@]host[:port]`. The user
    /// defaults to the target's, the port to 22.
    #[serde(default)]
    pub jump: Option<String>,
}

/// `[user@]host[:port]`, defaults filled from the target. `None` for an empty
/// spec; an error for one that does not parse, rather than a guess.
fn parse_jump(spec: &str, user: &str) -> Result<Option<(String, String, u16)>, String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Ok(None);
    }
    let (u, rest) = match spec.rsplit_once('@') {
        Some((u, r)) if !u.is_empty() => (u.to_string(), r),
        Some(_) => return Err(format!("jump host {spec:?}: empty user")),
        None => (user.to_string(), spec),
    };
    // `[v6]:port`, `host:port` or a bare host (a bare IPv6 address has colons).
    let (host, port) = if let Some(r) = rest.strip_prefix('[') {
        let (h, p) = r.split_once(']').ok_or_else(|| format!("jump host {spec:?}: unclosed ["))?;
        (h.to_string(), p.strip_prefix(':'))
    } else if rest.matches(':').count() == 1 {
        let (h, p) = rest.split_once(':').unwrap_or((rest, ""));
        (h.to_string(), Some(p))
    } else {
        (rest.to_string(), None)
    };
    let port = match port {
        Some(p) => p.parse::<u16>().map_err(|_| format!("jump host {spec:?}: bad port"))?,
        None => 22,
    };
    if host.is_empty() {
        return Err(format!("jump host {spec:?}: no host"));
    }
    Ok(Some((u, host, port)))
}

impl ConnectRequest {
    fn endpoint(&self) -> Endpoint {
        Endpoint {
            host: self.host.clone(),
            port: self.port,
            user: self.user.clone(),
            identity: self.identity.clone(),
        }
    }

    fn policy(&self) -> HostKeyPolicy {
        match self.host_key_policy.as_deref() {
            Some("strict") => HostKeyPolicy::Strict,
            Some("verify-only") => HostKeyPolicy::VerifyOnly,
            _ => HostKeyPolicy::AcceptNew,
        }
    }

    /// Resolve the auth spec into concrete methods, decrypting any vault
    /// references on the way.
    ///
    /// Fallible now, because a reference to a locked vault must stop the connect
    /// rather than silently fall through to "no password" — which on a
    /// password-only server produces a confusing auth failure, and on a
    /// permissive one could connect with the wrong credential entirely.
    fn methods(&self) -> Result<Vec<AuthMethod>, String> {
        let mut v = Vec::new();

        // An explicit reference wins over a typed value: if a host is configured
        // to use the vault, a stale password left in the dialog must not shadow
        // it.
        let passphrase = match &self.auth.passphrase_ref {
            Some(r) if !r.is_empty() => crate::vault::resolve(r)?,
            _ => self.auth.passphrase.clone(),
        }
        .filter(|s| !s.is_empty());

        let password = match &self.auth.password_ref {
            Some(r) if !r.is_empty() => crate::vault::resolve(r)?,
            _ => self.auth.password.clone(),
        }
        .filter(|s| !s.is_empty());

        // Order: the configured key, then the agent, then the password.
        //
        // A configured key is the user saying which key this host takes, so it
        // goes before the agent's whole key list: each rejected key counts
        // against the server's MaxAuthTries (6 by default), and an agent with
        // many keys can exhaust it before the right one is offered. The agent
        // goes before the password because it needs no prompt, and a password
        // tried against a key-only server just burns an attempt.
        if let Some(p) = &self.auth.key_path {
            if !p.is_empty() {
                v.push(AuthMethod::PrivateKey {
                    // §12.2: config stores `~/.ssh/id_ed25519`, never an
                    // absolute path. It has to be resolved here, or every saved
                    // host with a key fails with "~/.ssh/...: No such file"
                    // (found in the GUI test of the transfer queue).
                    path: opspilot_core_store::paths::resolve(p).into(),
                    passphrase,
                });
            }
        }
        if self.auth.use_agent.unwrap_or(true) {
            v.push(AuthMethod::Agent);
        }
        if let Some(p) = password {
            v.push(AuthMethod::Password(p));
        }
        Ok(v)
    }
}

/// Opaque handle the frontend uses to name a live connection.
pub type ConnectionKey = String;

fn key_of(e: &Endpoint) -> ConnectionKey {
    format!("{}@{}:{}#{}", e.user, e.host, e.port, e.identity)
}

/// What the bastion is offered: key, agent, and the user's own answers to the
/// bastion's questions (its MFA, or its password asked for by the bastion
/// itself, which the prompt labels as the bastion's). The target's password
/// is never sent to a different host, as OpenSSH's ProxyJump does not.
fn bastion_methods(methods: &[AuthMethod]) -> Vec<AuthMethod> {
    methods.iter().filter(|m| !matches!(m, AuthMethod::Password(_))).cloned().collect()
}

/// §8.1: transports are keyed by identity AND route. The same host reached
/// through a bastion is a different connection from a direct one.
fn key_via(e: &Endpoint, jump: Option<&Endpoint>) -> ConnectionKey {
    match jump {
        None => key_of(e),
        Some(j) => format!("{}^{}@{}:{}", key_of(e), j.user, j.host, j.port),
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct ConnectionInfo {
    pub key: ConnectionKey,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identity: String,
}

/* ---- Pool ------------------------------------------------------------------ */

#[derive(Default)]
struct Pool {
    live: Mutex<HashMap<ConnectionKey, Arc<Transport>>>,
}

fn pool() -> &'static Pool {
    static POOL: OnceLock<Pool> = OnceLock::new();
    POOL.get_or_init(Pool::default)
}

/// Connect, or return the existing transport for this exact identity.
///
/// `prompter` answers questions only the user can (keyboard-interactive: a
/// one-time code, a password the server asks for itself). `None` where
/// nobody may be asked.
pub fn connect(req: ConnectRequest, prompter: Option<Arc<dyn Prompter>>) -> Result<ConnectionInfo, String> {
    let endpoint = req.endpoint();
    let jump = parse_jump(req.jump.as_deref().unwrap_or(""), &req.user)?.map(|(user, host, port)| Endpoint {
        host,
        port,
        user,
        identity: format!("{}-jump", req.identity),
    });
    let key = key_via(&endpoint, jump.as_ref());

    // §8.1: reuse. A second tab on the same identity opens a channel, not a
    // connection.
    if let Some(existing) = pool().live.lock().map_err(|_| "pool poisoned")?.get(&key) {
        if !existing.is_closed() {
            return Ok(info(&key, &endpoint));
        }
    }

    let mut methods = req.methods()?;
    if methods.is_empty() {
        return Err("no authentication method supplied (key, SSH agent or password)".into());
    }
    if let Some(p) = prompter {
        methods.push(AuthMethod::Interactive(p));
    }
    let policy = req.policy();

    let transport = match jump {
        None => runtime().block_on(Transport::connect(endpoint.clone(), &methods, policy, None)),
        Some(j) => {
            let jump_methods = bastion_methods(&methods);
            if jump_methods.is_empty() {
                return Err("a jump host needs a key file, the SSH agent, or someone to answer it".into());
            }
            let (jh, jp) = (j.host.clone(), j.port);
            runtime().block_on(async {
                let bastion = Transport::connect(j, &jump_methods, policy, None)
                    .await
                    .map_err(|e| SshError::Connect(format!("jump host {jh}:{jp}: {}", describe(e))))?;
                Transport::connect_via(endpoint.clone(), &methods, policy, None, Timeouts::default(), Some(Arc::new(bastion)))
                    .await
            })
        }
    }
    .map_err(describe)?;

    pool()
        .live
        .lock()
        .map_err(|_| "pool poisoned")?
        .insert(key.clone(), Arc::new(transport));

    Ok(info(&key, &endpoint))
}

/// What the running SSH agent holds, for the connect dialog.
#[derive(Serialize, Clone, Debug)]
pub struct AgentInfo {
    pub available: bool,
    pub keys: Vec<String>,
    pub error: Option<String>,
}

/// Ask the agent what it holds. A local socket round trip, but on Windows the
/// pipe connect can wait up to its timeout, so callers run it off the UI thread.
pub fn agent_status() -> AgentInfo {
    let s = runtime().block_on(opspilot_core_ssh::agent::status());
    AgentInfo {
        available: s.available,
        keys: s.keys,
        error: s.error,
    }
}

fn info(key: &str, e: &Endpoint) -> ConnectionInfo {
    ConnectionInfo {
        key: key.to_string(),
        host: e.host.clone(),
        port: e.port,
        user: e.user.clone(),
        identity: e.identity.clone(),
    }
}

/// Error text fit for a user.
///
/// A host-key failure is the one case where the message *is* the product: it
/// must say what happened and why the connection was refused, not "connection
/// closed by peer".
fn describe(e: SshError) -> String {
    e.to_string()
}

pub fn get(key: &str) -> Result<Arc<Transport>, String> {
    pool()
        .live
        .lock()
        .map_err(|_| "pool poisoned")?
        .get(key)
        .cloned()
        .ok_or_else(|| format!("not connected: {key}"))
}

pub fn list() -> Vec<ConnectionInfo> {
    let Ok(live) = pool().live.lock() else {
        return Vec::new();
    };
    live.iter()
        .filter(|(_, t)| !t.is_closed())
        .map(|(k, t)| info(k, t.endpoint()))
        .collect()
}

pub fn disconnect(key: &str) -> Result<(), String> {
    let removed = pool().live.lock().map_err(|_| "pool poisoned")?.remove(key);
    if let Some(t) = removed {
        runtime().block_on(t.disconnect());
    }
    Ok(())
}

/* ---- SFTP ------------------------------------------------------------------ */

#[derive(Serialize, Clone, Debug)]
pub struct SftpEntry {
    pub name: String,
    /// "file" | "dir" | "symlink" | "other"
    pub kind: &'static str,
    pub size: u64,
    pub modified: Option<u64>,
    /// "rwxr-xr-x"
    pub permissions: String,
    /// "0755"
    pub octal: Option<String>,
}

fn wire(e: Entry) -> SftpEntry {
    SftpEntry {
        kind: match e.kind {
            EntryKind::Dir => "dir",
            EntryKind::Symlink => "symlink",
            EntryKind::File => "file",
            EntryKind::Other => "other",
        },
        // Both forms, because §Step 10 wants `rwxr-xr-x` and the octal shown
        // together with the octal in --text-lo.
        permissions: e.permission_string(),
        octal: e.permissions.map(|m| format!("{:04o}", m & 0o7777)),
        name: e.name,
        size: e.size,
        modified: e.modified,
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<SftpEntry>,
}

/// Run an SFTP operation on a fresh channel over the pooled transport.
///
/// A channel per operation rather than a long-lived session: opening one is
/// cheap (§8.1), and it means a stuck transfer cannot wedge the browser. When
/// the transfer queue lands it will hold its own persistent channel.
fn with_sftp<T>(
    key: &str,
    f: impl FnOnce(
        opspilot_core_ssh::Sftp,
    )
        -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, SshError>> + Send>>,
) -> Result<T, String> {
    let transport = get(key)?;
    runtime().block_on(async move {
        let sftp = transport.open_sftp().await.map_err(describe)?;
        f(sftp).await.map_err(describe)
    })
}

pub fn sftp_list(key: &str, path: &str) -> Result<Listing, String> {
    let path = path.to_string();
    let p2 = path.clone();
    let entries = with_sftp(key, move |s| Box::pin(async move { s.list(&p2).await }))?;
    Ok(Listing {
        path,
        entries: entries.into_iter().map(wire).collect(),
    })
}

pub fn sftp_home(key: &str) -> Result<String, String> {
    with_sftp(key, move |s| {
        Box::pin(async move { s.canonicalize(".").await })
    })
}

pub fn sftp_read(key: &str, path: &str) -> Result<Vec<u8>, String> {
    let p = path.to_string();
    with_sftp(key, move |s| Box::pin(async move { s.read(&p).await }))
}

pub fn sftp_write(key: &str, path: &str, data: Vec<u8>) -> Result<(), String> {
    let p = path.to_string();
    with_sftp(key, move |s| {
        Box::pin(async move { s.create(&p, &data).await })
    })
}

pub fn sftp_mkdir(key: &str, path: &str) -> Result<(), String> {
    let p = path.to_string();
    with_sftp(key, move |s| {
        Box::pin(async move { s.create_dir(&p).await })
    })
}

pub fn sftp_rename(key: &str, from: &str, to: &str) -> Result<(), String> {
    let (a, b) = (from.to_string(), to.to_string());
    with_sftp(key, move |s| {
        Box::pin(async move { s.rename(&a, &b).await })
    })
}

pub fn sftp_remove(key: &str, path: &str, is_dir: bool) -> Result<(), String> {
    let p = path.to_string();
    with_sftp(key, move |s| {
        Box::pin(async move {
            if is_dir {
                s.remove_tree(&p).await
            } else {
                s.remove_file(&p).await
            }
        })
    })
}

pub fn sftp_chmod(key: &str, path: &str, mode: u32) -> Result<(), String> {
    let p = path.to_string();
    with_sftp(key, move |s| Box::pin(async move { s.set_mode(&p, mode).await }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jump_specs_parse_with_target_defaults() {
        assert_eq!(parse_jump("", "deploy").unwrap(), None);
        assert_eq!(parse_jump("bastion", "deploy").unwrap(), Some(("deploy".into(), "bastion".into(), 22)));
        assert_eq!(parse_jump("ops@bastion:2222", "deploy").unwrap(), Some(("ops".into(), "bastion".into(), 2222)));
        assert_eq!(parse_jump("[2001:db8::1]:2200", "d").unwrap(), Some(("d".into(), "2001:db8::1".into(), 2200)));
        assert_eq!(parse_jump("2001:db8::1", "d").unwrap(), Some(("d".into(), "2001:db8::1".into(), 22)));
        assert!(parse_jump("bastion:nope", "d").is_err());
        assert!(parse_jump("@bastion", "d").is_err());
    }

    #[test]
    fn the_targets_password_never_goes_to_the_bastion() {
        let m = vec![AuthMethod::Agent, AuthMethod::Password("hunter2".into())];
        let b = bastion_methods(&m);
        assert!(matches!(b.as_slice(), [AuthMethod::Agent]), "{b:?}");
    }

    #[test]
    fn a_route_through_a_bastion_is_its_own_pool_entry() {
        let e = Endpoint { host: "db".into(), port: 22, user: "u".into(), identity: "default".into() };
        let j = Endpoint { host: "bastion".into(), port: 22, user: "u".into(), identity: "default-jump".into() };
        assert_ne!(key_via(&e, None), key_via(&e, Some(&j)));
    }

    #[test]
    fn pool_keys_separate_identities_on_one_host() {
        // The §8.1 rule: same host, different identity => different transport.
        let a = Endpoint {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "deploy".into(),
        };
        let b = Endpoint {
            identity: "backup".into(),
            ..a.clone()
        };
        assert_ne!(key_of(&a), key_of(&b));

        // ...but the same identity is the same transport.
        assert_eq!(key_of(&a), key_of(&a.clone()));
    }

    #[test]
    fn pool_keys_separate_users_and_ports() {
        let base = Endpoint {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "i".into(),
        };
        assert_ne!(
            key_of(&base),
            key_of(&Endpoint {
                user: "other".into(),
                ..base.clone()
            })
        );
        assert_ne!(
            key_of(&base),
            key_of(&Endpoint {
                port: 2222,
                ..base.clone()
            })
        );
    }

    #[test]
    fn key_auth_is_tried_before_password() {
        let req = ConnectRequest {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "i".into(),
            auth: AuthSpec {
                password: Some("pw".into()),
                key_path: Some("/k".into()),
                passphrase: None,
                password_ref: None,
                passphrase_ref: None,
                use_agent: None,
            },
            host_key_policy: None,
            jump: None,
        };
        let m = req.methods().unwrap();
        assert!(matches!(m[0], AuthMethod::PrivateKey { .. }));
        assert!(matches!(m[1], AuthMethod::Agent), "agent goes between key and password");
        assert!(matches!(m[2], AuthMethod::Password(_)));
        assert_eq!(m.len(), 3);
    }

    /// §12.2's portable form must reach the key loader as a real path.
    #[test]
    fn a_portable_key_path_is_resolved_against_home() {
        let req = ConnectRequest {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "i".into(),
            auth: AuthSpec {
                password: None,
                key_path: Some("~/.ssh/id_ed25519".into()),
                passphrase: None,
                password_ref: None,
                passphrase_ref: None,
                use_agent: Some(false),
            },
            host_key_policy: None,
            jump: None,
        };
        let m = req.methods().unwrap();
        let AuthMethod::PrivateKey { path, .. } = &m[0] else { panic!("{m:?}") };
        assert!(!path.to_string_lossy().starts_with('~'), "not expanded: {}", path.display());
        assert!(path.ends_with(".ssh/id_ed25519"), "{}", path.display());
    }

    #[test]
    fn the_agent_is_offered_by_default_and_can_be_turned_off() {
        let mut req = ConnectRequest {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "i".into(),
            auth: AuthSpec {
                password: None,
                key_path: None,
                passphrase: None,
                password_ref: None,
                passphrase_ref: None,
                use_agent: None,
            },
            host_key_policy: None,
            jump: None,
        };
        let m = req.methods().unwrap();
        assert!(matches!(m.as_slice(), [AuthMethod::Agent]), "nothing configured: agent only");

        req.auth.use_agent = Some(false);
        assert!(req.methods().unwrap().is_empty());
    }

    #[test]
    fn empty_credentials_are_not_offered_as_methods() {
        // An empty password field must not become an empty-password attempt.
        let req = ConnectRequest {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "i".into(),
            auth: AuthSpec {
                password: Some(String::new()),
                key_path: Some(String::new()),
                passphrase: None,
                password_ref: None,
                passphrase_ref: None,
                use_agent: None,
            },
            host_key_policy: None,
            jump: None,
        };
        let m = req.methods().unwrap();
        assert!(
            m.iter().all(|m| matches!(m, AuthMethod::Agent)),
            "an empty field became a key or password attempt"
        );
    }

    /// A host configured to use the vault must not silently connect with
    /// whatever stale plaintext the dialog happened to still hold.
    #[test]
    fn a_vault_reference_against_a_locked_vault_fails_the_connect() {
        let req = ConnectRequest {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "i".into(),
            auth: AuthSpec {
                password: Some("stale-typed-value".into()),
                key_path: None,
                passphrase: None,
                password_ref: Some("vault:prod/root".into()),
                passphrase_ref: None,
                use_agent: None,
            },
            host_key_policy: None,
            jump: None,
        };
        // The vault is locked in tests, so this must be an error rather than a
        // Password("stale-typed-value") method.
        let err = req
            .methods()
            .expect_err("a locked vault must stop the connect");
        assert!(err.contains("locked"), "{err}");
    }

    #[test]
    fn policy_defaults_to_accept_new_and_parses_strict() {
        let mk = |p: Option<&str>| ConnectRequest {
            host: "h".into(),
            port: 22,
            user: "u".into(),
            identity: "i".into(),
            auth: AuthSpec {
                password: None,
                key_path: None,
                passphrase: None,
                password_ref: None,
                passphrase_ref: None,
                use_agent: None,
            },
            host_key_policy: p.map(String::from),
            jump: None,
        };
        assert_eq!(mk(None).policy(), HostKeyPolicy::AcceptNew);
        assert_eq!(mk(Some("strict")).policy(), HostKeyPolicy::Strict);
        assert_eq!(mk(Some("verify-only")).policy(), HostKeyPolicy::VerifyOnly);
    }
}
