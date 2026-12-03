//! Sending through the owner's own SMTP server, so a custom-domain address
//! can be the From of a message sent from a Gmail account (Gmail's own
//! "Send as" for third-party addresses ends in January 2027).
//!
//! Several SMTP identities per account, for now, each with its own
//! non-secret settings in `smtp_identities`. Each password lives in the OS
//! keychain, like the account's Google refresh token, and is never written
//! to the database, a log or an error message.
//!
//! Sending is SMTP first, then `messages.insert` into Gmail's Sent label
//! with the original raw message (including its Bcc header, which only the
//! sender's Sent copy sees). The SMTP delivery is the same message without
//! its Bcc header, so recipients can't see the Bcc addresses. A failed
//! insert is not a failed send: the message is kept in
//! `pending_sent_copies` so only the copy can be retried.

pub mod send;
pub mod store;

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::error::{CoreError, Result};
use crate::model::{AccountId, Address};

/// How the SMTP connection is protected. Plaintext is not offered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Encryption {
    /// TLS from the first byte (submission port 465).
    ImplicitTls,
    /// A plain connection upgraded with STARTTLS before authenticating or
    /// sending anything (submission port 587).
    StartTls,
}

impl Encryption {
    pub fn as_str(self) -> &'static str {
        match self {
            Encryption::ImplicitTls => "implicit",
            Encryption::StartTls => "starttls",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "implicit" => Some(Encryption::ImplicitTls),
            "starttls" => Some(Encryption::StartTls),
            _ => None,
        }
    }

    /// The submission port servers use for this mode, for the settings
    /// form's default.
    pub fn default_port(self) -> u16 {
        match self {
            Encryption::ImplicitTls => 465,
            Encryption::StartTls => 587,
        }
    }
}

/// One custom From and the SMTP server that sends it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SmtpIdentity {
    /// The row's id; 0 in a new address's form.
    pub id: i64,
    pub account_id: AccountId,
    /// The display name in From, if any.
    pub from_name: Option<String>,
    /// The address in From, and the SMTP envelope sender.
    pub from_email: String,
    /// An optional Reply-To; empty is none.
    pub reply_to: Option<String>,
    pub host: String,
    pub port: u16,
    pub encryption: Encryption,
    /// The SMTP account's user name. Required: the app doesn't offer an
    /// unauthenticated relay.
    pub username: String,
}

impl SmtpIdentity {
    /// Trims the form's fields and drops empty optional ones.
    pub fn normalized(mut self) -> Self {
        fn text(value: String) -> String {
            value.trim().to_string()
        }
        self.from_name = self.from_name.map(text).filter(|name| !name.is_empty());
        self.from_email = text(self.from_email);
        self.reply_to = self.reply_to.map(text).filter(|r| !r.is_empty());
        self.host = text(self.host);
        self.username = text(self.username);
        self
    }

    /// Checks what can be checked before saving. The password is checked
    /// where it is read from the keychain, never here.
    pub fn validate(&self) -> Result<()> {
        if !crate::compose::mime::valid_email(&self.from_email) {
            return Err(CoreError::Invalid(
                "The SMTP From address isn't a valid email address.".into(),
            ));
        }
        if let Some(reply_to) = &self.reply_to {
            if !crate::compose::mime::valid_email(reply_to) {
                return Err(CoreError::Invalid(
                    "The SMTP Reply-To address isn't a valid email address.".into(),
                ));
            }
        }
        if self.host.is_empty()
            || self.host.len() > 253
            || self
                .host
                .chars()
                .any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(CoreError::Invalid(
                "The SMTP server address isn't valid.".into(),
            ));
        }
        if self.port == 0 {
            return Err(CoreError::Invalid(
                "The SMTP port must be between 1 and 65535.".into(),
            ));
        }
        if self.username.trim().is_empty() {
            return Err(CoreError::Invalid("The SMTP user name is required.".into()));
        }
        Ok(())
    }

    pub fn from_address(&self) -> Address {
        Address {
            name: self.from_name.clone(),
            email: self.from_email.clone(),
        }
    }

    pub fn reply_to_address(&self) -> Option<Address> {
        self.reply_to.as_ref().map(|email| Address {
            name: None,
            email: email.clone(),
        })
    }
}

/// A validated form plus its password, exactly as needed to open one SMTP
/// connection. Never derive `Debug`/`Serialize`: the password must not
/// reach a log, an event or the database.
pub struct Credentials {
    pub identity: SmtpIdentity,
    pub password: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("identity", &self.identity)
            .field("password", &"<redacted>")
            .finish()
    }
}

/// One SMTP address as Settings → Accounts shows it, and whether its
/// password is in the keychain (never the password itself).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SmtpIdentityView {
    pub identity: SmtpIdentity,
    pub has_password: bool,
}

/// The keychain entry holding one identity's SMTP password. `identity:` keeps
/// it apart from the old `smtp-password:<account id>` key, whose number
/// could equal an identity's id.
pub fn password_key(identity_id: i64) -> String {
    format!("smtp-password:identity:{identity_id}")
}

/// Where a database from before multiple identities kept the account's one
/// password. Read as a fallback for the account's first identity, until its
/// settings are saved again.
pub fn legacy_password_key(account: AccountId) -> String {
    format!("smtp-password:{}", account.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity() -> SmtpIdentity {
        SmtpIdentity {
            id: 1,
            account_id: AccountId(7),
            from_name: Some("Me".into()),
            from_email: "me@custom.example".into(),
            reply_to: None,
            host: "smtp.custom.example".into(),
            port: 465,
            encryption: Encryption::ImplicitTls,
            username: "me".into(),
        }
    }

    #[test]
    fn an_identity_needs_a_from_address_a_server_and_a_user() {
        assert!(identity().validate().is_ok());
        let mut bad = identity();
        bad.from_email = "not an address".into();
        assert!(bad.validate().is_err());
        let mut bad = identity();
        bad.host = " ".into();
        assert!(bad.validate().is_err());
        let mut bad = identity();
        bad.port = 0;
        assert!(bad.validate().is_err());
        let mut bad = identity();
        bad.username = " ".into();
        assert!(bad.validate().is_err());
    }

    #[test]
    fn normalization_trims_and_drops_empty_optional_fields() {
        let mut identity = identity();
        identity.from_name = Some("  Me  ".into());
        identity.reply_to = Some("   ".into());
        identity.host = "  smtp.custom.example ".into();
        identity.username = " me ".into();
        let identity = identity.normalized();
        assert_eq!(identity.from_name.as_deref(), Some("Me"));
        assert_eq!(identity.reply_to, None);
        assert_eq!(identity.host, "smtp.custom.example");
        assert_eq!(identity.username, "me");
    }

    #[test]
    fn the_keychain_key_is_per_identity_and_names_no_address() {
        assert_eq!(password_key(1), "smtp-password:identity:1");
        assert_ne!(password_key(1), password_key(2));
        assert!(!password_key(1).contains('@'));
        assert_eq!(legacy_password_key(AccountId(7)), "smtp-password:7");
        // The old account key and a new identity key never collide.
        assert_ne!(password_key(7), legacy_password_key(AccountId(7)));
    }
}
