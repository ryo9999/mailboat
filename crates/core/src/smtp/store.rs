//! Storage for SMTP identities and for Sent copies Gmail hasn't taken yet.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use specta::Type;

use super::{Encryption, SmtpIdentity};
use crate::db::now_millis;
use crate::error::{CoreError, Result};
use crate::model::AccountId;

/// How many failed Sent copies one account keeps. Old ones go first, so a
/// broken Gmail connection can't fill the database.
pub const MAX_PENDING: i64 = 10;

pub fn get(conn: &Connection, account: AccountId) -> Result<Option<SmtpIdentity>> {
    let row = conn
        .query_row(
            "SELECT account_id, from_name, from_email, reply_to, host, port,
                    encryption, username
             FROM smtp_identities WHERE account_id = ?1",
            [account],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            },
        )
        .optional()?;
    let Some((account_id, from_name, from_email, reply_to, host, port, encryption, username)) = row
    else {
        return Ok(None);
    };
    let encryption = Encryption::parse(&encryption).ok_or_else(|| {
        CoreError::Other(format!(
            "unknown SMTP encryption {encryption:?} in the database"
        ))
    })?;
    Ok(Some(SmtpIdentity {
        account_id: AccountId(account_id),
        from_name,
        from_email,
        reply_to,
        host,
        port: u16::try_from(port).unwrap_or(0),
        encryption,
        username,
    }))
}

/// The identity whose From is `email`, if this account has one.
pub fn for_email(
    conn: &Connection,
    account: AccountId,
    email: &str,
) -> Result<Option<SmtpIdentity>> {
    Ok(get(conn, account)?.filter(|identity| identity.from_email.eq_ignore_ascii_case(email)))
}

/// Saves (or replaces) an account's identity. The caller keeps the
/// password: this table never holds it.
pub fn save(conn: &Connection, identity: &SmtpIdentity) -> Result<SmtpIdentity> {
    let identity = identity.clone().normalized();
    identity.validate()?;
    conn.execute(
        "INSERT INTO smtp_identities
           (account_id, from_name, from_email, reply_to, host, port, encryption,
            username, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (account_id) DO UPDATE SET
           from_name = excluded.from_name,
           from_email = excluded.from_email,
           reply_to = excluded.reply_to,
           host = excluded.host,
           port = excluded.port,
           encryption = excluded.encryption,
           username = excluded.username,
           updated_at = excluded.updated_at",
        params![
            identity.account_id,
            identity.from_name,
            identity.from_email,
            identity.reply_to,
            identity.host,
            i64::from(identity.port),
            identity.encryption.as_str(),
            identity.username,
            now_millis(),
        ],
    )?;
    Ok(identity)
}

/// Removes an account's identity. `true` if there was one.
pub fn delete(conn: &Connection, account: AccountId) -> Result<bool> {
    Ok(conn.execute(
        "DELETE FROM smtp_identities WHERE account_id = ?1",
        [account],
    )? > 0)
}

/// A Sent copy still waiting for Gmail, without its (possibly large) raw
/// message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PendingSent {
    pub id: i64,
    pub account_id: AccountId,
    /// The Gmail thread the message belongs in, when it was a reply.
    pub thread_id: Option<String>,
    /// Unix milliseconds.
    pub created_at: i64,
    pub size_bytes: i64,
}

/// Keeps a message for a later `messages.insert`. The id names it for the
/// retry and discard commands.
pub fn add_pending(
    conn: &Connection,
    account: AccountId,
    thread_id: Option<&str>,
    raw: &[u8],
) -> Result<i64> {
    conn.execute(
        "INSERT INTO pending_sent_copies (account_id, thread_id, raw, created_at)
         VALUES (?1, ?2, ?3, ?4)",
        params![account, thread_id, raw, now_millis()],
    )?;
    let id = conn.last_insert_rowid();
    // Old ones go first; the new copy is always kept.
    conn.execute(
        "DELETE FROM pending_sent_copies
         WHERE account_id = ?1 AND id NOT IN (
           SELECT id FROM pending_sent_copies
           WHERE account_id = ?1 ORDER BY id DESC LIMIT ?2
         )",
        params![account, MAX_PENDING],
    )?;
    Ok(id)
}

/// An account's pending copies, newest first.
pub fn pending(conn: &Connection, account: AccountId) -> Result<Vec<PendingSent>> {
    let mut stmt = conn.prepare(
        "SELECT id, account_id, thread_id, created_at, length(raw)
         FROM pending_sent_copies WHERE account_id = ?1 ORDER BY id DESC",
    )?;
    let rows = stmt.query_map([account], |r| {
        Ok(PendingSent {
            id: r.get(0)?,
            account_id: r.get(1)?,
            thread_id: r.get(2)?,
            created_at: r.get(3)?,
            size_bytes: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// One pending copy's raw message and thread.
pub fn pending_raw(
    conn: &Connection,
    account: AccountId,
    id: i64,
) -> Result<Option<(Option<String>, Vec<u8>)>> {
    Ok(conn
        .query_row(
            "SELECT thread_id, raw FROM pending_sent_copies
             WHERE account_id = ?1 AND id = ?2",
            params![account, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// Forgets a pending copy (after a successful insert, or when the owner
/// discards it). `true` if there was one.
pub fn remove_pending(conn: &Connection, account: AccountId, id: i64) -> Result<bool> {
    Ok(conn.execute(
        "DELETE FROM pending_sent_copies WHERE account_id = ?1 AND id = ?2",
        params![account, id],
    )? > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::accounts;
    use crate::db::Db;

    fn add_account(db: &Db) -> AccountId {
        accounts::upsert(
            &db.conn(),
            &accounts::NewAccount {
                google_sub: "sub",
                email: "me@x.example",
                display_name: Some("Me"),
                avatar_url: None,
                oauth_client: "default",
            },
        )
        .unwrap()
        .id
    }

    fn identity(account: AccountId) -> SmtpIdentity {
        SmtpIdentity {
            account_id: account,
            from_name: Some("  Me  ".into()),
            from_email: "  me@custom.example  ".into(),
            reply_to: Some("  replies@custom.example ".into()),
            host: " smtp.custom.example ".into(),
            port: 587,
            encryption: Encryption::StartTls,
            username: " me ".into(),
        }
    }

    #[test]
    fn an_identity_round_trips_and_is_normalized() {
        let db = Db::open_in_memory().unwrap();
        let account = add_account(&db);
        let saved = save(&db.conn(), &identity(account)).unwrap();
        assert_eq!(saved.from_name.as_deref(), Some("Me"));
        assert_eq!(saved.from_email, "me@custom.example");
        assert_eq!(saved.reply_to.as_deref(), Some("replies@custom.example"));
        assert_eq!(saved.host, "smtp.custom.example");
        assert_eq!(saved.username, "me");
        assert_eq!(get(&db.conn(), account).unwrap(), Some(saved));
        assert!(for_email(&db.conn(), account, "ME@CUSTOM.EXAMPLE")
            .unwrap()
            .is_some());
        assert!(for_email(&db.conn(), account, "other@custom.example")
            .unwrap()
            .is_none());
    }

    #[test]
    fn saving_replaces_the_one_identity() {
        let db = Db::open_in_memory().unwrap();
        let account = add_account(&db);
        save(&db.conn(), &identity(account)).unwrap();
        let mut changed = identity(account);
        changed.from_email = "second@custom.example".into();
        save(&db.conn(), &changed).unwrap();
        let count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM smtp_identities", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            get(&db.conn(), account).unwrap().unwrap().from_email,
            "second@custom.example"
        );
    }

    #[test]
    fn deleting_removes_it_and_says_whether_there_was_one() {
        let db = Db::open_in_memory().unwrap();
        let account = add_account(&db);
        save(&db.conn(), &identity(account)).unwrap();
        assert!(delete(&db.conn(), account).unwrap());
        assert!(get(&db.conn(), account).unwrap().is_none());
        assert!(!delete(&db.conn(), account).unwrap());
    }

    #[test]
    fn pending_copies_round_trip_and_keep_only_the_newest() {
        let db = Db::open_in_memory().unwrap();
        let account = add_account(&db);
        let mut ids = Vec::new();
        for i in 0..(MAX_PENDING + 2) {
            ids.push(
                add_pending(
                    &db.conn(),
                    account,
                    Some("t1"),
                    format!("raw {i}").as_bytes(),
                )
                .unwrap(),
            );
        }
        let list = pending(&db.conn(), account).unwrap();
        assert_eq!(list.len() as i64, MAX_PENDING);
        // Newest first; the oldest two went.
        assert_eq!(list.first().unwrap().id, *ids.last().unwrap());
        assert_eq!(list.last().unwrap().id, ids[2]);
        let (thread, raw) = pending_raw(&db.conn(), account, list[0].id)
            .unwrap()
            .unwrap();
        assert_eq!(thread.as_deref(), Some("t1"));
        assert_eq!(raw, format!("raw {}", MAX_PENDING + 1).as_bytes());
        assert!(remove_pending(&db.conn(), account, list[0].id).unwrap());
        assert!(!remove_pending(&db.conn(), account, list[0].id).unwrap());
    }

    #[test]
    fn another_accounts_pending_copy_is_not_visible() {
        let db = Db::open_in_memory().unwrap();
        let a = add_account(&db);
        accounts::upsert(
            &db.conn(),
            &accounts::NewAccount {
                google_sub: "sub2",
                email: "you@x.example",
                display_name: None,
                avatar_url: None,
                oauth_client: "default",
            },
        )
        .unwrap();
        let other: AccountId = {
            let conn = db.conn();
            conn.query_row(
                "SELECT id FROM accounts WHERE email = 'you@x.example'",
                [],
                |r| r.get(0),
            )
            .unwrap()
        };
        let id = add_pending(&db.conn(), a, None, b"raw").unwrap();
        assert!(pending(&db.conn(), other).unwrap().is_empty());
        assert!(pending_raw(&db.conn(), other, id).unwrap().is_none());
        assert!(!remove_pending(&db.conn(), other, id).unwrap());
    }
}
