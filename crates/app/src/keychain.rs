//! The vault's auto-unlock: a copy of its derived root key in the OS keychain
//! (Secret Service on Linux, Credential Manager on Windows, Keychain on macOS).
//!
//! CLAUDE.md §12.3: "The OS keychain stores only a **wrapped copy** of the
//! derived key, as a local biometric convenience. On a new PC that wrap is
//! simply absent → fall back to the password → re-wrap locally." That is all
//! this is. The password stays the root of trust: the key exists only after
//! the password derived it, a copy is machine-local and never exported, and a
//! stale copy (the password changed) fails the vault's verifier and is
//! deleted.
//!
//! What it trades, stated plainly: anyone who can use this desktop session
//! while it is logged in can open the vault. Turning auto-unlock off deletes
//! the copy.
//!
//! Every call here is blocking IPC to a daemon. Callers run off the UI thread.

use std::path::Path;

use opspilot_core_store::vault::Secret;

const SERVICE: &str = "OpsPilot vault";

/// One entry per vault file, so two config roots on one machine (a portable
/// install on a USB stick, say) do not share a key.
fn entry(vault: &Path) -> Result<keyring::Entry, String> {
    let account = format!("vault-key:{}", vault.display());
    keyring::Entry::new(SERVICE, &account).map_err(|e| e.to_string())
}

pub fn store(vault: &Path, key: &Secret) -> Result<(), String> {
    entry(vault)?.set_secret(key.as_bytes()).map_err(|e| e.to_string())
}

/// The stored key, if there is one and the keychain answers.
pub fn load(vault: &Path) -> Result<Option<Secret>, String> {
    match entry(vault)?.get_secret() {
        Ok(bytes) => Ok(Some(Secret::new(bytes))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Delete the stored key. Absent already counts as done.
pub fn forget(vault: &Path) -> Result<(), String> {
    match entry(vault)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// The user's choice, per machine: a marker in the state dir (§12.1's
/// "DO NOT COPY" half), so copying the config to another PC never carries
/// "unlock without asking" with it. Default on: asked for explicitly.
fn off_marker() -> std::path::PathBuf {
    opspilot_core_store::paths::state_dir().join("vault-auto-unlock-off")
}

pub fn enabled() -> bool {
    // Tests drive the vault commands for real; they must never write to the
    // developer's own keychain.
    if cfg!(test) {
        return false;
    }
    !off_marker().exists()
}

pub fn set_enabled(on: bool) -> Result<(), String> {
    let m = off_marker();
    if on {
        match std::fs::remove_file(&m) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    } else {
        if let Some(dir) = m.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&m, b"").map_err(|e| e.to_string())
    }
}
