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

/// Every SMTP address an account has, in the order they were added.
pub fn list(conn: &Connection, account: AccountId) -> Result<Vec<SmtpIdentity>> {
    let mut stmt = conn.prepare(
        "SELECT id, account_id, from_name, from_email, reply_to, host, port,
                encryption, username
         FROM smtp_identities WHERE account_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([account], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, i64>(6)?,
            r.get::<_, String>(7)?,
            r.get::<_, String>(8)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, account_id, from_name, from_email, reply_to, host, port, encryption, username) =
            row?;
        let encryption = Encryption::parse(&encryption).ok_or_else(|| {
            CoreError::Other(format!(
                "unknown SMTP encryption {encryption:?} in the database"
            ))
        })?;
        out.push(SmtpIdentity {
            id,
            account_id: AccountId(account_id),
            from_name,
            from_email,
            reply_to,
            host,
            port: u16::try_from(port).unwrap_or(0),
            encryption,
            username,
        });
    }
    Ok(out)
}

/// One identity of this account, by its id.
pub fn get(conn: &Connection, account: AccountId, id: i64) -> Result<Option<SmtpIdentity>> {
    Ok(list(conn, account)?.into_iter().find(|i| i.id == id))
}

/// The id of the account's first identity, which is the one an older
/// database's single identity became.
pub fn first_id(conn: &Connection, account: AccountId) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT MIN(id) FROM smtp_identities WHERE account_id = ?1",
            [account],
            |r| r.get::<_, Option<i64>>(0),
        )
        .optional()?
        .flatten())
}

/// The identity whose From is `email`, if this account has one. The
/// comparison ignores case, as the column's `NOCASE` uniqueness does.
pub fn for_email(
    conn: &Connection,
    account: AccountId,
    email: &str,
) -> Result<Option<SmtpIdentity>> {
    Ok(list(conn, account)?
        .into_iter()
        .find(|identity| identity.from_email.eq_ignore_ascii_case(email)))
}

/// Saves a new identity (id 0) or changes one by id. The caller keeps the
/// password: this table never holds it.
pub fn save(conn: &Connection, identity: &SmtpIdentity) -> Result<SmtpIdentity> {
    let mut identity = identity.clone().normalized();
    identity.validate()?;
    if let Some(existing) = for_email(conn, identity.account_id, &identity.from_email)? {
        if existing.id != identity.id {
            return Err(CoreError::Invalid(
                "That From address is already set up for this account.".into(),
            ));
        }
    }
    if identity.id == 0 {
        conn.execute(
            "INSERT INTO smtp_identities
               (account_id, from_name, from_email, reply_to, host, port, encryption,
                username, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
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
        identity.id = conn.last_insert_rowid();
    } else {
        let changed = conn.execute(
            "UPDATE smtp_identities SET
               from_name = ?3,
               from_email = ?4,
               reply_to = ?5,
               host = ?6,
               port = ?7,
               encryption = ?8,
               username = ?9,
               updated_at = ?10
             WHERE id = ?1 AND account_id = ?2",
            params![
                identity.id,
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
        if changed == 0 {
            return Err(CoreError::NotFound(format!(
                "the SMTP address {}",
                identity.id
            )));
        }
    }
    Ok(identity)
}

/// Removes one identity of this account. `true` if there was one.
pub fn delete(conn: &Connection, account: AccountId, id: i64) -> Result<bool> {
    Ok(conn.execute(
        "DELETE FROM smtp_identities WHERE account_id = ?1 AND id = ?2",
        params![account, id],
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
            id: 0,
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
        assert_ne!(saved.id, 0);
        assert_eq!(saved.from_name.as_deref(), Some("Me"));
        assert_eq!(saved.from_email, "me@custom.example");
        assert_eq!(saved.reply_to.as_deref(), Some("replies@custom.example"));
        assert_eq!(saved.host, "smtp.custom.example");
        assert_eq!(saved.username, "me");
        assert_eq!(get(&db.conn(), account, saved.id).unwrap(), Some(saved));
        assert!(for_email(&db.conn(), account, "ME@CUSTOM.EXAMPLE")
            .unwrap()
            .is_some());
        assert!(for_email(&db.conn(), account, "other@custom.example")
            .unwrap()
            .is_none());
    }

    #[test]
    fn an_account_has_several_identities_and_one_update_keeps_the_other() {
        let db = Db::open_in_memory().unwrap();
        let account = add_account(&db);
        let first = save(&db.conn(), &identity(account)).unwrap();
        let mut second = identity(account);
        second.from_email = "second@custom.example".into();
        second.host = "smtp2.custom.example".into();
        let second = save(&db.conn(), &second).unwrap();
        assert_ne!(first.id, second.id);
        let all = list(&db.conn(), account).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, first.id);
        assert_eq!(all[1].id, second.id);

        let mut changed = first.clone();
        changed.host = "smtp-new.custom.example".into();
        save(&db.conn(), &changed).unwrap();
        assert_eq!(list(&db.conn(), account).unwrap().len(), 2);
        assert_eq!(
            get(&db.conn(), account, first.id).unwrap().unwrap().host,
            "smtp-new.custom.example"
        );
        assert_eq!(
            get(&db.conn(), account, second.id)
                .unwrap()
                .unwrap()
                .from_email,
            "second@custom.example"
        );
    }

    #[test]
    fn another_identity_cannot_take_an_address_already_set_up() {
        let db = Db::open_in_memory().unwrap();
        let account = add_account(&db);
        save(&db.conn(), &identity(account)).unwrap();
        let mut duplicate = identity(account);
        duplicate.from_email = "ME@custom.example".into();
        let err = save(&db.conn(), &duplicate).unwrap_err();
        assert!(matches!(err, CoreError::Invalid(_)), "{err}");
    }

    #[test]
    fn deleting_removes_one_and_says_whether_there_was_one() {
        let db = Db::open_in_memory().unwrap();
        let account = add_account(&db);
        let saved = save(&db.conn(), &identity(account)).unwrap();
        assert!(delete(&db.conn(), account, saved.id).unwrap());
        assert!(get(&db.conn(), account, saved.id).unwrap().is_none());
        assert!(!delete(&db.conn(), account, saved.id).unwrap());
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
