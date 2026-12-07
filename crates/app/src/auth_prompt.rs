//! Asks the user a server's keyboard-interactive questions (a one-time code, a
//! Duo push, a password the server asks for its own way).
//!
//! The connect runs on the blocking pool and waits; the question goes to the
//! webview as an `ssh-auth-prompt` event, and the answer comes back through
//! the `ssh_auth_answer` command. When the wait ends without an answer (the
//! auth timeout, the connect abandoned), `ssh-auth-prompt-done` tells the
//! webview to close the dialog.
//!
//! The answers cross IPC from the webview to Rust, as a typed password does.
//! Nothing here sends a secret the other way (§18.14).

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use opspilot_core_ssh::{AuthRound, Prompter};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

pub const PROMPT_EVENT: &str = "ssh-auth-prompt";
pub const DONE_EVENT: &str = "ssh-auth-prompt-done";

type Reply = oneshot::Sender<Option<Vec<String>>>;

fn pending() -> &'static Mutex<HashMap<u64, Reply>> {
    static P: OnceLock<Mutex<HashMap<u64, Reply>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

#[derive(Serialize, Clone)]
struct PromptView {
    id: u64,
    /// Who is asking. From the transport, not the server's text: the dialog
    /// leads with it, because a hostile server can ask for anything.
    host: String,
    port: u16,
    user: String,
    name: String,
    instructions: String,
    prompts: Vec<QuestionView>,
}

#[derive(Serialize, Clone)]
struct QuestionView {
    text: String,
    echo: bool,
}

pub struct UiPrompter {
    pub app: AppHandle,
}

/// Removes the pending entry and closes the dialog however the wait ends.
struct Guard {
    id: u64,
    app: AppHandle,
}

impl Drop for Guard {
    fn drop(&mut self) {
        let was_pending = pending().lock().map(|mut p| p.remove(&self.id).is_some()).unwrap_or(false);
        if was_pending {
            // Not answered: timed out or abandoned. An answered dialog has
            // already closed itself.
            let _ = self.app.emit(DONE_EVENT, self.id);
        }
    }
}

impl Prompter for UiPrompter {
    fn answer<'a>(&'a self, round: AuthRound) -> Pin<Box<dyn Future<Output = Option<Vec<String>>> + Send + 'a>> {
        Box::pin(async move {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = oneshot::channel();
            pending().lock().ok()?.insert(id, tx);
            let _guard = Guard { id, app: self.app.clone() };

            let view = PromptView {
                id,
                host: round.host,
                port: round.port,
                user: round.user,
                name: round.name,
                instructions: round.instructions,
                prompts: round.prompts.into_iter().map(|q| QuestionView { text: q.text, echo: q.echo }).collect(),
            };
            self.app.emit(PROMPT_EVENT, view).ok()?;
            rx.await.ok().flatten()
        })
    }
}

/// The user's answers to prompt `id`, or `None` if they declined.
pub fn answer(id: u64, answers: Option<Vec<String>>) -> Result<(), String> {
    let tx = pending()
        .lock()
        .map_err(|_| "prompts poisoned")?
        .remove(&id)
        .ok_or("that question is no longer being asked")?;
    // The connect may have given up in the meantime; nothing to do then.
    let _ = tx.send(answers);
    Ok(())
}
