//! Creating and importing SSH keys, as Termius's keychain does, except that
//! the result is an ordinary OpenSSH key pair in `~/.ssh`. OpenSSH, git and
//! every other tool can use it, and OpsPilot keeps no copy of its own.
//!
//! Everything goes through `ssh-key`, which russh already links. That means no
//! new dependency and no `ssh-keygen` child process. With `ssh-keygen` the
//! passphrase would have to go on its command line (`-N`), where any local
//! user can read it with `ps`.
//!
//! Nothing in here returns private key material to a caller outside the
//! crate's own write path. `NewKey::private` is a `Zeroizing` string that goes
//! to disk and is then dropped (§12.3, §18.14).

use std::io::Write;
use std::path::{Path, PathBuf};

use russh::keys::ssh_key::private::{EcdsaKeypair, Ed25519Keypair, KeypairData, RsaKeypair};
use russh::keys::ssh_key::{EcdsaCurve, HashAlg, LineEnding, PrivateKey, PublicKey};
use zeroize::Zeroizing;

/// The key types offered. Ed25519 is the default: small, fast, and what
/// OpenSSH itself generates by default.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyKind {
    Ed25519,
    Ecdsa(EcdsaCurveName),
    Rsa(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EcdsaCurveName {
    P256,
    P384,
    P521,
}

impl KeyKind {
    /// The names the UI sends, which match the names `keys_list` reports.
    pub fn parse(s: &str) -> Result<Self, String> {
        Ok(match s {
            "ed25519" => Self::Ed25519,
            "ecdsa-p256" => Self::Ecdsa(EcdsaCurveName::P256),
            "ecdsa-p384" => Self::Ecdsa(EcdsaCurveName::P384),
            "ecdsa-p521" => Self::Ecdsa(EcdsaCurveName::P521),
            // RSA under 3072 bits is below current NIST guidance; OpenSSH's
            // own default is 3072.
            "rsa-3072" => Self::Rsa(3072),
            "rsa-4096" => Self::Rsa(4096),
            other => return Err(format!("unknown key type: {other}")),
        })
    }
}

/// A key pair ready to write.
pub struct NewKey {
    /// OpenSSH private key file contents, encrypted when a passphrase was given.
    private: Zeroizing<String>,
    /// `ssh-ed25519 AAAA… comment`, one line.
    pub public: String,
    /// `SHA256:…`, as `ssh-keygen -l` prints it.
    pub fingerprint: String,
}

impl std::fmt::Debug for NewKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NewKey")
            .field("private", &"<redacted>")
            .field("public", &self.public)
            .finish()
    }
}

fn rng() -> impl russh::keys::ssh_key::rand_core::CryptoRng {
    // A thread-local CSPRNG seeded from the OS, the one russh uses for its
    // own keys.
    russh::keys::key::safe_rng()
}

fn finish(key: PrivateKey, passphrase: Option<&str>) -> Result<NewKey, String> {
    let public = key.public_key().to_openssh().map_err(|e| e.to_string())?;
    let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
    let stored = match passphrase.filter(|p| !p.is_empty()) {
        Some(p) => key.encrypt(&mut rng(), p).map_err(|e| format!("could not encrypt the key: {e}"))?,
        None => key,
    };
    let private = stored.to_openssh(LineEnding::LF).map_err(|e| e.to_string())?;
    Ok(NewKey { private, public, fingerprint })
}

/// Generate a key pair. RSA 4096 takes a second or more: call this off the UI
/// thread (§18.19).
pub fn generate(kind: KeyKind, comment: &str, passphrase: Option<&str>) -> Result<NewKey, String> {
    let mut rng = rng();
    let data = match kind {
        KeyKind::Ed25519 => KeypairData::from(Ed25519Keypair::random(&mut rng)),
        KeyKind::Ecdsa(c) => {
            let curve = match c {
                EcdsaCurveName::P256 => EcdsaCurve::NistP256,
                EcdsaCurveName::P384 => EcdsaCurve::NistP384,
                EcdsaCurveName::P521 => EcdsaCurve::NistP521,
            };
            KeypairData::from(EcdsaKeypair::random(&mut rng, curve).map_err(|e| e.to_string())?)
        }
        KeyKind::Rsa(bits) => {
            KeypairData::from(RsaKeypair::random(&mut rng, bits).map_err(|e| e.to_string())?)
        }
    };
    let key = PrivateKey::new(data, comment).map_err(|e| e.to_string())?;
    finish(key, passphrase)
}

/// Take a pasted or loaded private key and turn it into a pair to write.
///
/// An OpenSSH-format key is kept byte for byte, with its own encryption. Its
/// public half is stored in the clear, so a passphrase is needed only to check
/// it. PEM (PKCS#1, PKCS#8) and PuTTY `.ppk` keys are converted to OpenSSH
/// format. If a passphrase is given, the converted key is encrypted with it, so
/// OpenSSH can read the result. PEM and PPK keys need their passphrase to be
/// read at all.
pub fn import(text: &str, passphrase: Option<&str>, fallback_comment: &str) -> Result<NewKey, String> {
    let text = text.trim();
    let passphrase = passphrase.filter(|p| !p.is_empty());
    if text.is_empty() {
        return Err("paste a private key, or choose its file".into());
    }
    if PublicKey::from_openssh(text).is_ok() {
        return Err("this is a public key: import the private key (the file without .pub)".into());
    }

    if text.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----") {
        let key = PrivateKey::from_openssh(text).map_err(|e| format!("not a readable OpenSSH key: {e}"))?;
        if key.is_encrypted() {
            if let Some(p) = passphrase {
                key.decrypt(p).map_err(|_| "wrong passphrase".to_string())?;
            }
        }
        let mut public = key.public_key().clone();
        if public.comment().is_empty() {
            public.set_comment(fallback_comment);
        }
        return Ok(NewKey {
            private: Zeroizing::new(format!("{text}\n")),
            public: public.to_openssh().map_err(|e| e.to_string())?,
            fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
        });
    }

    let encrypted = text.contains("ENCRYPTED") || text.contains("Encryption: aes");
    if encrypted && passphrase.is_none() {
        return Err("this key is passphrase-protected: enter its passphrase to import it".into());
    }
    // The passphrase opens an encrypted key; for a plain one it is only the
    // passphrase to encrypt the converted copy with (russh would otherwise try
    // to decrypt a key that is not encrypted, and fail).
    let mut key = russh::keys::decode_secret_key(text, passphrase.filter(|_| encrypted)).map_err(|e| {
        if encrypted {
            "wrong passphrase, or a key format OpsPilot cannot read".to_string()
        } else {
            format!("not a private key OpsPilot can read: {e}")
        }
    })?;
    if key.comment().is_empty() {
        key.set_comment(fallback_comment);
    }
    finish(key, passphrase)
}

/// The SHA-256 fingerprint of a `.pub` line, or `None` if it does not parse.
pub fn public_fingerprint(line: &str) -> Option<String> {
    let k = PublicKey::from_openssh(line.trim()).ok()?;
    Some(k.fingerprint(HashAlg::Sha256).to_string())
}

/// The public key, one line, for the private key at `private`: from its `.pub`
/// file, or else from the public half an OpenSSH private key carries in the
/// clear (no decryption). The output is regenerated from the parsed key, never
/// the raw file, so this cannot be used to read a file that is not a key.
pub fn public_line(private: &Path) -> Result<String, String> {
    let name = private.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let pub_path = private.with_file_name(format!("{name}.pub"));
    if let Ok(text) = std::fs::read_to_string(&pub_path) {
        if let Ok(k) = PublicKey::from_openssh(text.trim()) {
            return k.to_openssh().map_err(|e| e.to_string());
        }
    }
    let text = std::fs::read_to_string(private).map_err(|e| format!("{}: {e}", private.display()))?;
    let key = PrivateKey::from_openssh(text.trim())
        .map_err(|_| format!("{name} has no .pub file and is not in OpenSSH format, so its public key cannot be read without decrypting it"))?;
    key.public_key().to_openssh().map_err(|e| e.to_string())
}

/// A file name for a new key: what `ssh-keygen -f` would accept in `~/.ssh`,
/// minus anything that could escape the directory or shadow a file OpenSSH
/// reads for another purpose.
pub fn check_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("give the key a file name".into());
    }
    if name.len() > 64 {
        return Err("a key name is at most 64 characters".into());
    }
    if name.starts_with('.') || name.starts_with('-') {
        return Err("a key name cannot start with '.' or '-'".into());
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@')) {
        return Err("use letters, digits and . _ - @ only in a key name".into());
    }
    if name.ends_with(".pub") {
        return Err("leave off .pub: the public key is written beside the private one".into());
    }
    let reserved = ["config", "known_hosts", "known_hosts.old", "authorized_keys", "authorized_keys2", "environment", "rc"];
    if reserved.contains(&name) {
        return Err(format!("{name} is a file OpenSSH uses for something else"));
    }
    Ok(())
}

/// Write `dir/name` (mode 0600) and `dir/name.pub` (0644).
///
/// Neither file may already exist, and that is enforced when the file is
/// created, not just checked beforehand. Each file is written to a temporary
/// name, fsynced, then hard-linked into place. A hard link fails when its
/// target exists, so a key that appears after the check is never overwritten.
/// Overwriting someone's only copy of a private key cannot be undone.
pub fn write_pair(dir: &Path, name: &str, key: &NewKey) -> Result<PathBuf, String> {
    check_name(name)?;
    create_private_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let private = dir.join(name);
    let public = dir.join(format!("{name}.pub"));
    for p in [&private, &public] {
        if p.exists() {
            return Err(format!("{} already exists", p.display()));
        }
    }
    write_new(&private, key.private.as_bytes(), 0o600)?;
    if let Err(e) = write_new(&public, format!("{}\n", key.public).as_bytes(), 0o644) {
        // Half a pair is worse than none: a later attempt would fail on the
        // private file, and the public key is what the user came for.
        let _ = std::fs::remove_file(&private);
        return Err(e);
    }
    sync_dir(dir);
    Ok(private)
}

fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700); // what OpenSSH requires of ~/.ssh
    }
    b.create(dir)
}

fn write_new(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let show = |e: std::io::Error| format!("{}: {e}", path.display());
    let tmp = path.with_file_name(format!(
        ".{}.tmp{}",
        path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        std::process::id()
    ));
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(mode); // set at creation: never a moment readable by others
    }
    #[cfg(not(unix))]
    let _ = mode;
    let result = (|| {
        let mut f = o.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::hard_link(&tmp, path)
    })();
    let _ = std::fs::remove_file(&tmp);
    result.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("{} already exists", path.display())
        } else {
            show(e)
        }
    })
}

fn sync_dir(dir: &Path) {
    // The new names live in the directory; on Linux they are durable only once
    // it is fsynced (§18.16).
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Append `public` to `~/.ssh/authorized_keys` on the server, unless the exact
/// line is already there: Termius's "export to host", OpenSSH's `ssh-copy-id`.
///
/// The key goes over stdin, not into the command, so nothing needs quoting.
/// The script runs under `sh` whatever the login shell is (fish would reject
/// it). It creates `~/.ssh` and the file with OpenSSH's required modes, and
/// adds a newline first if the file does not end with one; otherwise the
/// new key would be glued onto the last line and both would stop working.
pub const AUTHORIZE_SCRIPT: &str = r#"sh -c 'umask 077; k=$(cat); [ -n "$k" ] || exit 2; mkdir -p "$HOME/.ssh" && f="$HOME/.ssh/authorized_keys" && touch "$f" || exit 3; if grep -qxF "$k" "$f"; then echo present; exit 0; fi; if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi; printf "%s\n" "$k" >> "$f" && echo added'"#;

/// Run [`AUTHORIZE_SCRIPT`] over `t`. `Ok(true)` when the key was added,
/// `Ok(false)` when it was already there.
pub async fn authorize(t: &crate::transport::Transport, public: &str) -> Result<bool, String> {
    use russh::ChannelMsg;
    let line = public.trim();
    if PublicKey::from_openssh(line).is_err() || line.contains('\n') {
        return Err("not a public key".into());
    }
    let ch = t.open_exec(AUTHORIZE_SCRIPT).await.map_err(|e| e.to_string())?;
    let (mut read, write) = ch.split();
    write.data(format!("{line}\n").as_bytes()).await.map_err(|e| e.to_string())?;
    let _ = write.eof().await;

    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut status = None;
    let pump = async {
        while let Some(msg) = read.wait().await {
            match msg {
                ChannelMsg::Data { data } if out.len() < 4096 => out.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } if err.len() < 4096 => err.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), pump)
        .await
        .map_err(|_| "the server did not finish within 20 s".to_string())?;
    let out = String::from_utf8_lossy(&out);
    match (status, out.trim()) {
        (Some(0), "added") => Ok(true),
        (Some(0), "present") => Ok(false),
        (s, _) => {
            let e = String::from_utf8_lossy(&err);
            let e = e.trim();
            Err(match s {
                Some(n) => format!("adding the key failed (exit {n}){}", if e.is_empty() { String::new() } else { format!(": {e}") }),
                None => format!("the server closed the channel without an exit status{}", if e.is_empty() { String::new() } else { format!(": {e}") }),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `type base64`, without the comment.
    fn blob(line: &str) -> String {
        line.split(' ').take(2).collect::<Vec<_>>().join(" ")
    }

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("opspilot-keygen-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn generated_keys_round_trip_through_openssh_format() {
        for kind in ["ed25519", "ecdsa-p256", "ecdsa-p384"] {
            let k = generate(KeyKind::parse(kind).unwrap(), "me@box", None).unwrap();
            let parsed = PrivateKey::from_openssh(k.private.as_str()).unwrap();
            assert!(!parsed.is_encrypted());
            assert_eq!(parsed.public_key().to_openssh().unwrap(), k.public, "{kind}");
            assert!(k.public.ends_with(" me@box"), "{kind}: {}", k.public);
            assert_eq!(public_fingerprint(&k.public).as_deref(), Some(k.fingerprint.as_str()));
            assert!(k.fingerprint.starts_with("SHA256:"));
        }
    }

    #[test]
    fn rsa_is_generated_at_the_requested_size() {
        let k = generate(KeyKind::Rsa(3072), "", None).unwrap();
        let parsed = PrivateKey::from_openssh(k.private.as_str()).unwrap();
        let rsa = parsed.key_data().rsa().unwrap();
        assert_eq!(rsa.public().n().as_positive_bytes().unwrap().len() * 8, 3072);
        assert!(k.public.starts_with("ssh-rsa "));
    }

    #[test]
    fn a_passphrase_encrypts_the_file_and_only_it_decrypts() {
        let k = generate(KeyKind::Ed25519, "c", Some("correct horse")).unwrap();
        let parsed = PrivateKey::from_openssh(k.private.as_str()).unwrap();
        assert!(parsed.is_encrypted());
        assert!(parsed.decrypt("wrong").is_err());
        let plain = parsed.decrypt("correct horse").unwrap();
        assert_eq!(plain.public_key().to_openssh().unwrap(), k.public);
        // The login path reads it too.
        assert!(russh::keys::decode_secret_key(&k.private, Some("correct horse")).is_ok());
    }

    #[test]
    fn an_empty_passphrase_means_none() {
        let k = generate(KeyKind::Ed25519, "", Some("")).unwrap();
        assert!(!PrivateKey::from_openssh(k.private.as_str()).unwrap().is_encrypted());
    }

    #[test]
    fn unknown_and_weak_types_are_refused() {
        assert!(KeyKind::parse("rsa-1024").is_err());
        assert!(KeyKind::parse("dsa").is_err());
    }

    #[test]
    fn openssh_import_keeps_the_file_and_checks_the_passphrase() {
        let k = generate(KeyKind::Ed25519, "orig", Some("pw")).unwrap();
        let text = k.private.to_string();
        // Without the passphrase: accepted, the public half is in the clear.
        let i = import(&text, None, "x").unwrap();
        assert_eq!(i.private.trim(), text.trim());
        // The comment of an encrypted key is inside the encrypted part, so
        // the given name stands in for it.
        assert_eq!(blob(&i.public), blob(&k.public));
        assert!(i.public.ends_with(" x"));
        assert_eq!(i.fingerprint, k.fingerprint);
        assert!(import(&text, Some("nope"), "x").unwrap_err().contains("wrong passphrase"));
        assert!(import(&text, Some("pw"), "x").is_ok());
    }

    #[test]
    fn pkcs8_import_is_converted_and_encrypted_with_the_passphrase() {
        // ECDSA: russh's PKCS#8 reader does not read Ed25519 back.
        let k = generate(KeyKind::Ecdsa(EcdsaCurveName::P256), "", None).unwrap();
        let key = PrivateKey::from_openssh(k.private.as_str()).unwrap();
        let mut pem = Vec::new();
        russh::keys::encode_pkcs8_pem(&key, &mut pem).unwrap();
        let pem = String::from_utf8(pem).unwrap();
        assert!(pem.contains("BEGIN PRIVATE KEY"));

        let plain = import(&pem, None, "laptop").unwrap();
        assert!(plain.private.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----"));
        assert!(plain.public.ends_with(" laptop"));
        assert_eq!(plain.fingerprint, k.fingerprint);

        let locked = import(&pem, Some("s3cret"), "laptop").unwrap();
        assert!(PrivateKey::from_openssh(locked.private.as_str()).unwrap().is_encrypted());
    }

    #[test]
    fn a_public_key_or_garbage_is_not_imported() {
        let k = generate(KeyKind::Ed25519, "", None).unwrap();
        assert!(import(&k.public, None, "").unwrap_err().contains("public key"));
        assert!(import("hello", None, "").is_err());
        assert!(import("   ", None, "").is_err());
    }

    #[test]
    fn names_that_escape_or_shadow_are_refused() {
        for bad in ["", "../x", "a/b", ".hidden", "-rf", "id.pub", "config", "known_hosts", "a b", "x\ny"] {
            assert!(check_name(bad).is_err(), "{bad:?} should be refused");
        }
        for good in ["id_ed25519", "work-laptop", "me@host", "deploy.2026"] {
            assert!(check_name(good).is_ok(), "{good}");
        }
    }

    #[test]
    fn a_pair_is_written_with_private_modes_and_never_over_an_existing_key() {
        let d = scratch("write");
        let k = generate(KeyKind::Ed25519, "t", None).unwrap();
        let p = write_pair(&d, "id_test", &k).unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), *k.private);
        assert_eq!(std::fs::read_to_string(d.join("id_test.pub")).unwrap(), format!("{}\n", k.public));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&p), 0o600);
            assert_eq!(mode(&d), 0o700);
        }
        assert_eq!(public_line(&p).unwrap(), k.public);

        // A second key under the same name is refused and the first survives.
        let other = generate(KeyKind::Ed25519, "other", None).unwrap();
        assert!(write_pair(&d, "id_test", &other).unwrap_err().contains("already exists"));
        assert_eq!(std::fs::read_to_string(&p).unwrap(), *k.private);

        // An orphan .pub blocks the name too, and no private file is left.
        std::fs::write(d.join("lonely.pub"), "x").unwrap();
        assert!(write_pair(&d, "lonely", &other).is_err());
        assert!(!d.join("lonely").exists());

        // No temporary files are left behind.
        let names: Vec<_> = std::fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert!(names.iter().all(|n| !n.to_string_lossy().contains(".tmp")), "{names:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_public_line_comes_from_the_private_file_when_pub_is_missing() {
        let d = scratch("pubfallback");
        std::fs::create_dir_all(&d).unwrap();
        let k = generate(KeyKind::Ed25519, "c", Some("pw")).unwrap();
        let p = d.join("id");
        std::fs::write(&p, k.private.as_bytes()).unwrap();
        assert_eq!(blob(&public_line(&p).unwrap()), blob(&k.public));
        // A file that is not a key yields an error, not its contents.
        let notes = d.join("notes");
        std::fs::write(&notes, "secret notes").unwrap();
        let e = public_line(&notes).unwrap_err();
        assert!(!e.contains("secret notes"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
