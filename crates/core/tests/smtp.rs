//! The fork's SMTP path: its identity joins the From list, its Sent copy is
//! `messages.insert` with the SENT label, and a failed copy stays retryable
//! without sending the message again.

mod common;

use common::*;
use mail_core::compose::identities;
use mail_core::compose::{self, Carried, OutgoingMessage};
use mail_core::db::{accounts, Db};
use mail_core::model::*;
use mail_core::smtp::store;
use mail_core::smtp::{Credentials, Encryption, SmtpIdentity};
use mail_core::CoreError;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

fn add_account(db: &Db, sub: &str) -> AccountId {
    accounts::upsert(
        &db.conn(),
        &accounts::NewAccount {
            google_sub: sub,
            email: &format!("{sub}@x.example"),
            display_name: Some("Me"),
            avatar_url: None,
            oauth_client: "default",
        },
    )
    .unwrap()
    .id
}

fn smtp_identity(account: AccountId, email: &str) -> SmtpIdentity {
    SmtpIdentity {
        id: 0,
        account_id: account,
        from_name: Some("Me".into()),
        from_email: email.into(),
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

fn outgoing(account: AccountId, from: &str) -> OutgoingMessage {
    OutgoingMessage {
        account_id: account,
        from: addr(from),
        to: vec![addr("bob@example.com")],
        cc: vec![],
        bcc: vec![],
        subject: "Hello".into(),
        text: "body".into(),
        html: None,
        attachments: vec![],
        draft: None,
        forwarded: vec![],
        inline_images: vec![],
        replying_to: None,
    }
}

/// The JSON metadata and raw message of an upload.
fn uploaded(request: &Request) -> (serde_json::Value, String) {
    let body = String::from_utf8(request.body.clone()).unwrap();
    let json_start = body.find("\r\n\r\n").unwrap() + 4;
    let json_end = json_start + body[json_start..].find("\r\n--").unwrap();
    let meta: serde_json::Value = serde_json::from_str(&body[json_start..json_end]).unwrap();
    let raw_start = body.find("message/rfc822\r\n\r\n").unwrap() + 18;
    let raw_end = body.rfind("\r\n--").unwrap();
    (meta, body[raw_start..raw_end].to_string())
}

#[test]
fn the_smtp_identity_is_another_from_with_a_mark() {
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    store::save(&db.conn(), &smtp_identity(account, "me@custom.example")).unwrap();
    let list = identities::list(&db.conn()).unwrap();
    let mine: Vec<_> = list.iter().filter(|i| i.account_id == account).collect();
    assert_eq!(mine.len(), 2);
    assert_eq!(mine[0].email, "a@x.example");
    assert!(mine[0].is_primary && !mine[0].via_smtp);
    assert_eq!(mine[1].email, "me@custom.example");
    assert!(mine[1].via_smtp && !mine[1].is_primary);
    assert!(identities::owns(&db.conn(), account, "me@custom.example").unwrap());
}

#[test]
fn several_smtp_identities_are_several_froms() {
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    store::save(&db.conn(), &smtp_identity(account, "one@custom.example")).unwrap();
    store::save(&db.conn(), &smtp_identity(account, "two@custom.example")).unwrap();
    let list = identities::list(&db.conn()).unwrap();
    let mine: Vec<_> = list.iter().filter(|i| i.account_id == account).collect();
    assert_eq!(mine.len(), 3, "{mine:?}");
    assert_eq!(mine[0].email, "a@x.example");
    assert_eq!(mine[1].email, "one@custom.example");
    assert_eq!(mine[2].email, "two@custom.example");
    assert!(mine[1].via_smtp && mine[2].via_smtp);
    assert!(identities::owns(&db.conn(), account, "one@custom.example").unwrap());
    assert!(identities::owns(&db.conn(), account, "two@custom.example").unwrap());
}

#[test]
fn an_smtp_identity_that_matches_the_account_marks_the_primary() {
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    store::save(&db.conn(), &smtp_identity(account, "a@x.example")).unwrap();
    let list = identities::list(&db.conn()).unwrap();
    let mine: Vec<_> = list.iter().filter(|i| i.account_id == account).collect();
    assert_eq!(mine.len(), 1, "{mine:?}");
    assert_eq!(mine[0].email, "a@x.example");
    assert!(mine[0].is_primary && mine[0].via_smtp);
}

#[tokio::test]
async fn insert_sent_is_a_sent_message_in_the_thread() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload/gmail/v1/users/me/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            serde_json::json!({ "id": "sent1", "threadId": "t1", "labelIds": ["SENT"] }),
        ))
        .expect(1)
        .mount(&server)
        .await;
    let (gmail, _) = client(&server.uri());
    let raw = b"From: <me@custom.example>\r\nSubject: Hi\r\n\r\nbody";
    let sent = gmail.insert_sent(raw, Some("t1")).await.unwrap();
    assert_eq!(sent.id, "sent1");
    assert_eq!(sent.thread_id, "t1");
    let requests = server.received_requests().await.unwrap();
    let insert = requests
        .iter()
        .find(|r| r.url.path().ends_with("/messages"))
        .unwrap();
    let (meta, got) = uploaded(insert);
    assert_eq!(meta["labelIds"], serde_json::json!(["SENT"]));
    assert_eq!(meta["threadId"], "t1");
    assert_eq!(got.as_bytes(), raw);
}

#[tokio::test]
async fn a_failed_sent_copy_is_kept_for_a_retry_and_only_the_copy_retries() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload/gmail/v1/users/me/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            serde_json::json!({ "id": "sent1", "threadId": "t1", "labelIds": ["SENT"] }),
        ))
        .expect(1)
        .mount(&server)
        .await;
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    let raw = b"From: <me@custom.example>\r\nBcc: <secret@example.com>\r\n\r\nbody";
    let id = store::add_pending(&db.conn(), account, Some("t1"), raw).unwrap();
    let pending = store::pending(&db.conn(), account).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, id);
    assert_eq!(pending[0].thread_id.as_deref(), Some("t1"));
    assert_eq!(pending[0].size_bytes, raw.len() as i64);
    let (gmail, _) = client(&server.uri());
    // Caching the thread after the insert is best effort: no thread mock, so
    // this 404s and the copy is still gone.
    let thread = compose::retry_sent_copy(&db, &gmail, account, id)
        .await
        .unwrap();
    assert_eq!(thread, None);
    assert!(store::pending(&db.conn(), account).unwrap().is_empty());
    let requests = server.received_requests().await.unwrap();
    let insert = requests
        .iter()
        .find(|r| r.url.path().ends_with("/messages"))
        .unwrap();
    let (meta, got) = uploaded(insert);
    assert_eq!(meta["labelIds"], serde_json::json!(["SENT"]));
    assert_eq!(meta["threadId"], "t1");
    // The Gmail copy keeps Bcc: only the SMTP delivery strips it.
    assert!(got.contains("Bcc: <secret@example.com>"), "{got}");
    assert_eq!(got.as_bytes(), raw);
}

#[tokio::test]
async fn a_different_smtp_from_is_refused_before_anything_is_sent() {
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    let identity = smtp_identity(account, "me@custom.example");
    store::save(&db.conn(), &identity).unwrap();
    let credentials = Credentials {
        identity,
        password: "secret".into(),
    };
    let (gmail, _) = client("http://127.0.0.1:1");
    let err = compose::send_with_files_via(
        &db,
        &gmail,
        &outgoing(account, "a@x.example"),
        &Carried::default(),
        Some(&credentials),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, CoreError::Invalid(_)), "{err}");
}
