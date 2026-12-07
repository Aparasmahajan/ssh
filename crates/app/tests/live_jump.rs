//! A connection through a jump host, against real OpenSSH.
//!
//! ```text
//! cargo test -p opspilot-app --test live_jump -- --ignored --nocapture
//! ```
//!
//! One throwaway sshd plays both parts: the app connects to it as the bastion,
//! opens a `direct-tcpip` channel through it back to itself, and runs the
//! target's whole SSH session inside that channel. Auth is a private agent
//! alone; host keys go to the temp dir. Own binary: it sets process-wide env.

use std::sync::Arc;
use std::time::{Duration, Instant};

use opspilot_app::remote::{self, AuthSpec, ConnectRequest};
use opspilot_app::session::registry;
use opspilot_test_sshd::Sshd;

#[test]
#[ignore = "starts sshd and ssh-agent; run with --ignored"]
fn a_session_through_a_jump_host_works_end_to_end() {
    let Some(mut sshd) = Sshd::start("jump") else { return };
    let Some(sock) = sshd.agent() else {
        eprintln!("SKIPPED: needs ssh-agent and ssh-add");
        return;
    };
    std::env::set_var("SSH_AUTH_SOCK", &sock);
    std::env::set_var("OPSPILOT_CONFIG_DIR", &sshd.dir);

    let info = remote::connect(ConnectRequest {
        // The bastion resolves the target: "localhost" is its own name here.
        host: "localhost".into(),
        port: sshd.port,
        user: sshd.user.clone(),
        identity: "default".into(),
        auth: AuthSpec {
            password: None,
            key_path: None,
            passphrase: None,
            password_ref: None,
            passphrase_ref: None,
            use_agent: None,
        },
        host_key_policy: Some("accept-new".into()),
        jump: Some(format!("{}@127.0.0.1:{}", sshd.user, sshd.port)),
    }, None)
    .unwrap_or_else(|e| panic!("connect through the jump host failed: {e}\nsshd log:\n{}", sshd.log()));
    assert!(info.key.contains('^'), "pooled as a direct connection: {}", info.key);

    let transport = remote::get(&info.key).unwrap();
    let via = transport.via().expect("the transport does not run through the bastion");
    assert_eq!((via.host.as_str(), via.port), ("127.0.0.1", sshd.port));

    let id = registry().open_ssh(24, 100, Arc::clone(&transport)).unwrap();
    let s = registry().get(id).unwrap();
    std::thread::sleep(Duration::from_millis(800));
    s.write(b"echo jumped-$((40+2))\r").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let snap = s.snapshot(0).unwrap().unwrap();
        if snap.lines.iter().any(|l| l.text.contains("jumped-42")) {
            break;
        }
        assert!(Instant::now() < deadline, "no output from a shell on the target");
        std::thread::sleep(Duration::from_millis(50));
    }
    println!("shell through the jump host answered");
}
