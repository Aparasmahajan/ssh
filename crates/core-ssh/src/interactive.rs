//! Keyboard-interactive authentication (RFC 4256): the server asks questions,
//! the client answers them.
//!
//! Two kinds of server use it, and both are common:
//!
//! - **A password, asked differently.** macOS and FreeBSD ship sshd with
//!   password logins over keyboard-interactive (PAM) rather than the
//!   `password` method. The question is one hidden "Password:" prompt, and
//!   the saved password answers it without asking anyone.
//! - **A second factor.** A one-time code, a Duo push, often after a key
//!   (`AuthenticationMethods publickey,keyboard-interactive`, which reports
//!   the key as a *partial* success). Only the user can answer, so the
//!   questions go to a [`Prompter`].
//!
//! The prompt text comes from the server and is untrusted: a hostile server
//! can ask for anything, including the vault's master password. A prompter
//! must show which host is asking ([`AuthRound::host`]) and must render the
//! text as text.

use std::future::Future;
use std::pin::Pin;

/// One round of questions from the server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthRound {
    /// Who is asking: the host and user being authenticated. Filled in by the
    /// transport, never from the server's text, so a jump host's questions
    /// are labelled as the jump host's.
    pub host: String,
    pub port: u16,
    pub user: String,
    /// The server's name for this round and its instructions. Often empty.
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<Question>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Question {
    pub text: String,
    /// The server says the answer may be shown as it is typed. When false it
    /// is a secret: a password field, never logged.
    pub echo: bool,
}

/// Answers a server's questions, usually by asking the user.
///
/// Returns one answer per question, in order, or `None` if the user declined;
/// declining ends the whole authentication rather than moving on to the next
/// method, because the user has said to stop.
pub trait Prompter: Send + Sync {
    fn answer<'a>(&'a self, round: AuthRound) -> Pin<Box<dyn Future<Output = Option<Vec<String>>> + Send + 'a>>;
}

/// Most rounds a server may ask before the client gives up. A server that
/// keeps sending empty rounds would otherwise hold the connection until the
/// auth timeout, and a hostile one forever.
pub const MAX_ROUNDS: usize = 16;

/// Who answers a round.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    /// Send these answers without asking anyone.
    Auto(Vec<String>),
    /// Ask the prompter.
    Ask,
    /// Nobody can: the questions are listed, for the error message.
    Nobody(String),
}

/// Decide who answers a round.
///
/// - No questions: an empty answer. RFC 4256 allows such a round (OpenSSH
///   sends one to show a banner), and it must still be answered.
/// - One hidden question that asks for a password, and a saved password not
///   yet tried here: the password. Only once per exchange: if the server asks
///   again it rejected it, and sending it again only burns an attempt.
/// - Anything else goes to the prompter, if there is one.
pub(crate) fn decide(prompts: &[Question], password: Option<&str>, password_used: bool, can_ask: bool) -> Answer {
    if prompts.is_empty() {
        return Answer::Auto(Vec::new());
    }
    if let (Some(pw), false, [q]) = (password, password_used, prompts) {
        if !q.echo && asks_for_password(&q.text) {
            return Answer::Auto(vec![pw.to_string()]);
        }
    }
    if can_ask {
        return Answer::Ask;
    }
    let asked: Vec<String> = prompts.iter().map(|q| format!("{:?}", q.text.trim())).collect();
    Answer::Nobody(asked.join(", "))
}

/// Does this prompt ask for the account's password? PAM's own wording:
/// "Password:", "Password for alice@host:", "(alice@host) Password:". A code
/// prompt ("Verification code:", "OTP:") does not, and must never be
/// answered with the password.
fn asks_for_password(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("password") && !t.contains("new password") && !t.contains("one-time")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(text: &str, echo: bool) -> Question {
        Question { text: text.into(), echo }
    }

    #[test]
    fn a_hidden_password_prompt_is_answered_with_the_saved_password_once() {
        let p = [q("Password:", false)];
        assert_eq!(decide(&p, Some("pw"), false, false), Answer::Auto(vec!["pw".into()]));
        assert_eq!(
            decide(&[q("(alice@mac) Password:", false)], Some("pw"), false, true),
            Answer::Auto(vec!["pw".into()])
        );
        // Asked again: the password was wrong. Ask the user, or give up.
        assert_eq!(decide(&p, Some("pw"), true, true), Answer::Ask);
        assert!(matches!(decide(&p, Some("pw"), true, false), Answer::Nobody(_)));
    }

    #[test]
    fn a_code_is_never_answered_with_the_password() {
        for text in ["Verification code:", "OTP:", "Enter your one-time password:", "Duo two-factor login"] {
            assert_eq!(decide(&[q(text, false)], Some("pw"), false, true), Answer::Ask, "{text}");
        }
        // An echoed question is not a password field, whatever it says.
        assert_eq!(decide(&[q("Password:", true)], Some("pw"), false, true), Answer::Ask);
        // Nor is a password change.
        assert_eq!(decide(&[q("New password:", false)], Some("pw"), false, true), Answer::Ask);
        // Two questions at once go to the user even if one is the password.
        assert_eq!(
            decide(&[q("Password:", false), q("Code:", false)], Some("pw"), false, true),
            Answer::Ask
        );
    }

    #[test]
    fn an_empty_round_is_answered_with_nothing() {
        assert_eq!(decide(&[], None, false, false), Answer::Auto(vec![]));
    }

    #[test]
    fn with_nobody_to_ask_the_error_names_the_questions() {
        let Answer::Nobody(asked) = decide(&[q("Verification code: ", false)], None, false, false) else {
            panic!("expected Nobody");
        };
        assert_eq!(asked, "\"Verification code:\"");
    }
}
