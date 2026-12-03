//! One SMTP submission: envelope from the identity, recipients from
//! To+Cc+Bcc, TLS required, and the raw RFC 5322 message exactly as built
//! for Gmail (minus its Bcc header).
//!
//! There is deliberately no retry here: after a timeout the server may
//! already have accepted the message, and sending it again would send it
//! twice. The caller reports that uncertainty instead.

use std::collections::HashSet;
use std::str::FromStr;
use std::time::Duration;

use lettre::address::Envelope;
use lettre::transport::smtp::authentication::Credentials as SmtpAuth;
use lettre::transport::smtp::AsyncSmtpTransport;
use lettre::transport::smtp::Error as SmtpError;
use lettre::{Address as SmtpAddress, AsyncTransport, Tokio1Executor};

use super::{Credentials, Encryption, SmtpIdentity};
use crate::error::{CoreError, Result};
use crate::model::Address;

/// How long a connection or one test may take. Submission servers answer
/// quickly; a longer wait risks the window's undo timer and a stuck send.
pub const TIMEOUT: Duration = Duration::from_secs(30);

/// Extra time for a large message: a megabyte per second, up to five
/// minutes. The connection timeout alone does not cover the replies to
/// EHLO, AUTH, MAIL, RCPT, DATA and the final reply after the body.
const PER_MB: Duration = Duration::from_secs(1);
const SEND_MAX: Duration = Duration::from_secs(5 * 60);

/// The budget for one send, including its DATA.
pub fn send_budget(bytes: usize) -> Duration {
    let mb = bytes.saturating_add(1024 * 1024 - 1) / (1024 * 1024);
    TIMEOUT
        .saturating_add(PER_MB.saturating_mul(mb as u32))
        .min(SEND_MAX)
}

/// A TLS-required transport for one identity. Certificate verification is
/// always on: there is no `dangerous_accept_invalid_*` call anywhere.
pub fn transport(
    identity: &SmtpIdentity,
    password: &str,
) -> Result<AsyncSmtpTransport<Tokio1Executor>> {
    let mut builder = match identity.encryption {
        Encryption::ImplicitTls => AsyncSmtpTransport::<Tokio1Executor>::relay(&identity.host),
        Encryption::StartTls => {
            AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&identity.host)
        }
    }
    .map_err(|e| tls_error(e, identity))?;
    builder = builder.port(identity.port).timeout(Some(TIMEOUT));
    if !identity.username.is_empty() {
        builder = builder.credentials(SmtpAuth::new(
            identity.username.clone(),
            password.to_string(),
        ));
    }
    Ok(builder.build())
}

/// Builds the SMTP envelope: the identity's From as sender, and every
/// To/Cc/Bcc address once (a duplicate in two headers still gets one
/// delivery). Bcc is here, not in the message headers.
pub fn envelope(
    identity: &SmtpIdentity,
    to: &[Address],
    cc: &[Address],
    bcc: &[Address],
) -> Result<Envelope> {
    let from = SmtpAddress::from_str(&identity.from_email).map_err(|_| {
        CoreError::Invalid(format!(
            "The SMTP From address “{}” isn't valid for SMTP.",
            identity.from_email
        ))
    })?;
    let mut seen = HashSet::new();
    let mut recipients = Vec::new();
    for address in to.iter().chain(cc).chain(bcc) {
        let parsed = SmtpAddress::from_str(&address.email).map_err(|_| {
            CoreError::Invalid(format!(
                "“{}” isn't a valid SMTP recipient address.",
                address.email
            ))
        })?;
        if seen.insert(address.email.to_lowercase()) {
            recipients.push(parsed);
        }
    }
    if recipients.is_empty() {
        return Err(CoreError::Invalid(
            "There is no one to send this message to.".into(),
        ));
    }
    Envelope::new(Some(from), recipients)
        .map_err(|_| CoreError::Invalid("The SMTP envelope couldn't be built.".into()))
}

/// Sends `raw` through an already-built transport. Public so tests can use
/// a local plaintext transport; the app always calls [`send_raw`].
pub async fn send_raw_with_transport(
    transport: &AsyncSmtpTransport<Tokio1Executor>,
    envelope: &Envelope,
    raw: &[u8],
) -> Result<()> {
    transport
        .send_raw(envelope, raw)
        .await
        .map_err(send_error)?;
    Ok(())
}

/// [`send_raw_with_transport`] with a budget around the whole SMTP
/// conversation. lettre's own timeout covers the TCP connect only, so a
/// server that stalls after DATA would otherwise leave the composer
/// waiting forever. Public for the local-server timeout test.
pub async fn send_raw_with_transport_timeout(
    transport: &AsyncSmtpTransport<Tokio1Executor>,
    envelope: &Envelope,
    raw: &[u8],
    budget: Duration,
) -> Result<()> {
    match tokio::time::timeout(budget, send_raw_with_transport(transport, envelope, raw)).await {
        Ok(result) => result,
        Err(_) => Err(timeout_error()),
    }
}

/// Sends `raw` with the identity's TLS transport, once.
pub async fn send_raw(
    credentials: &Credentials,
    raw: &[u8],
    to: &[Address],
    cc: &[Address],
    bcc: &[Address],
) -> Result<()> {
    let transport = transport(&credentials.identity, &credentials.password)?;
    let envelope = envelope(&credentials.identity, to, cc, bcc)?;
    send_raw_with_transport_timeout(&transport, &envelope, raw, send_budget(raw.len())).await
}

/// Opens a connection, authenticates and runs NOOP, without sending mail.
/// This is the Settings form's Test connection button.
pub async fn test_connection(credentials: &Credentials) -> Result<()> {
    let transport = transport(&credentials.identity, &credentials.password)?;
    match tokio::time::timeout(TIMEOUT, transport.test_connection()).await {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err(CoreError::Smtp(
            "The SMTP server answered, but not as expected.".into(),
        )),
        Ok(Err(e)) => Err(connect_error(e)),
        Err(_) => Err(CoreError::Smtp(
            "The SMTP server didn't answer in time.".into(),
        )),
    }
}

fn timeout_error() -> CoreError {
    CoreError::Smtp(
        "The SMTP server didn't answer in time. The message may already have been sent; \
         check the recipient before sending it again."
            .into(),
    )
}

fn tls_error(e: SmtpError, identity: &SmtpIdentity) -> CoreError {
    CoreError::Smtp(format!(
        "The SMTP server “{}” couldn't be prepared for a secure connection: {}",
        identity.host,
        short(&e)
    ))
}

fn connect_error(e: SmtpError) -> CoreError {
    let text = if e.is_tls() {
        "The SMTP server's TLS certificate couldn't be verified.".to_string()
    } else if e.is_timeout() {
        "The SMTP server didn't answer in time.".to_string()
    } else if let Some(code) = e.status() {
        format!(
            "The SMTP server refused the connection ({code}): {}",
            short(&e)
        )
    } else {
        format!("Couldn't connect to the SMTP server: {}", short(&e))
    };
    CoreError::Smtp(text)
}

fn send_error(e: SmtpError) -> CoreError {
    let text = if e.is_timeout() {
        // The one place a retry could send twice: say so plainly.
        "The SMTP server didn't answer in time. The message may already have been sent; \
         check the recipient before sending it again."
            .to_string()
    } else if e.is_tls() {
        "The SMTP server's TLS certificate couldn't be verified; nothing was sent.".to_string()
    } else if let Some(code) = e.status() {
        format!(
            "The SMTP server refused the request ({code}): {}",
            short(&e)
        )
    } else {
        format!(
            "The SMTP connection failed before the server confirmed the message; it may or may \
             not have been sent, so check before sending it again: {}",
            short(&e)
        )
    };
    CoreError::Smtp(text)
}

/// Error text is for the window, but kept short: a server may answer with
/// a paragraph, and none of it belongs in the sync log (the log records
/// only the error kind).
fn short(e: &SmtpError) -> String {
    let text = e.to_string();
    let mut out: String = text.chars().take(300).collect();
    if out.chars().count() < text.chars().count() {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity() -> SmtpIdentity {
        SmtpIdentity {
            id: 1,
            account_id: crate::model::AccountId(1),
            from_name: Some("Me".into()),
            from_email: "me@custom.example".into(),
            reply_to: None,
            host: "smtp.custom.example".into(),
            port: 465,
            encryption: Encryption::ImplicitTls,
            username: "me".into(),
        }
    }

    fn addr(email: &str) -> Address {
        Address {
            name: None,
            email: email.into(),
        }
    }

    #[test]
    fn envelope_is_the_identity_and_every_recipient_once() {
        let envelope = envelope(
            &identity(),
            &[addr("a@x.example"), addr("A@x.example")],
            &[addr("b@x.example")],
            &[addr("c@x.example"), addr("a@x.example")],
        )
        .unwrap();
        assert_eq!(envelope.from().unwrap().to_string(), "me@custom.example");
        let to: Vec<String> = envelope.to().iter().map(ToString::to_string).collect();
        assert_eq!(to, ["a@x.example", "b@x.example", "c@x.example"]);
    }

    #[test]
    fn no_recipients_is_an_error() {
        let err = envelope(&identity(), &[], &[], &[]).unwrap_err();
        assert!(matches!(err, CoreError::Invalid(_)), "{err}");
    }

    #[test]
    fn an_invalid_recipient_is_refused() {
        let err = envelope(&identity(), &[addr("not an address")], &[], &[]).unwrap_err();
        assert!(matches!(err, CoreError::Invalid(_)), "{err}");
    }

    #[test]
    fn credentials_debug_never_shows_the_password() {
        let text = format!(
            "{:?}",
            Credentials {
                identity: identity(),
                password: "hunter2".into(),
            }
        );
        assert!(!text.contains("hunter2"), "{text}");
        assert!(text.contains("redacted"), "{text}");
    }
}
