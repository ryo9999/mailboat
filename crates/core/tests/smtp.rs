//! The fork's SMTP path: its identity joins the From list, its Sent copy is
//! `messages.insert` with the SENT label, and a failed copy stays retryable
//! without sending the message again.

mod common;

use common::*;
use mail_core::compose::identities;
use mail_core::compose::{self, Carried, OutgoingMessage, SmtpDelivery};
use mail_core::db::{accounts, Db};
use mail_core::model::*;
use mail_core::smtp::store;
use mail_core::smtp::{Credentials, Encryption, SmtpIdentity};
use mail_core::CoreError;
use std::sync::Mutex;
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

fn smtp_message(account: AccountId, from: &str) -> OutgoingMessage {
    let mut message = outgoing(account, from);
    message.to = vec![addr("to@example.com")];
    message.cc = vec![addr("cc@example.com")];
    message.bcc = vec![addr("bcc@example.com")];
    message.subject = "SMTP test".into();
    message
}

#[derive(Debug)]
struct Delivered {
    raw: Vec<u8>,
    to: Vec<String>,
    cc: Vec<String>,
    bcc: Vec<String>,
}

#[derive(Default)]
struct FakeSmtp {
    delivered: Mutex<Vec<Delivered>>,
    fail: bool,
}

impl FakeSmtp {
    fn failing() -> Self {
        Self {
            fail: true,
            ..Self::default()
        }
    }
}

#[async_trait::async_trait]
impl SmtpDelivery for FakeSmtp {
    async fn deliver(
        &self,
        _credentials: &Credentials,
        raw: &[u8],
        to: &[Address],
        cc: &[Address],
        bcc: &[Address],
    ) -> mail_core::Result<()> {
        self.delivered.lock().unwrap().push(Delivered {
            raw: raw.to_vec(),
            to: to.iter().map(|a| a.email.clone()).collect(),
            cc: cc.iter().map(|a| a.email.clone()).collect(),
            bcc: bcc.iter().map(|a| a.email.clone()).collect(),
        });
        if self.fail {
            return Err(CoreError::Smtp("the test SMTP server failed".into()));
        }
        Ok(())
    }
}

#[tokio::test]
async fn smtp_delivery_strips_bcc_and_inserts_the_original() {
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
    let saved = store::save(&db.conn(), &smtp_identity(account, "me@custom.example")).unwrap();
    let credentials = Credentials {
        identity: saved,
        password: "secret".into(),
    };
    let fake = FakeSmtp::default();
    let (gmail, _) = client(&server.uri());
    let outcome = compose::send_with_files_via_with(
        &db,
        &gmail,
        &smtp_message(account, "me@custom.example"),
        &Carried::default(),
        Some(&credentials),
        &fake,
    )
    .await
    .unwrap();
    assert!(outcome.via_smtp);
    assert!(outcome.sent_copy_error.is_none());
    {
        let delivered = fake.delivered.lock().unwrap();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].to, ["to@example.com"]);
        assert_eq!(delivered[0].cc, ["cc@example.com"]);
        assert_eq!(delivered[0].bcc, ["bcc@example.com"]);
        let text = String::from_utf8_lossy(&delivered[0].raw);
        assert!(!text.contains("Bcc:"), "{text}");
        assert!(text.contains("Subject: SMTP test"), "{text}");
    }

    let requests = server.received_requests().await.unwrap();
    let insert = requests
        .iter()
        .find(|r| r.url.path().ends_with("/messages"))
        .unwrap();
    let (meta, raw) = uploaded(insert);
    assert_eq!(meta["labelIds"], serde_json::json!(["SENT"]));
    assert!(raw.contains("Bcc: <bcc@example.com>"), "{raw}");
}

#[tokio::test]
async fn a_failed_insert_is_a_success_with_a_pending_copy() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload/gmail/v1/users/me/messages"))
        .respond_with(ResponseTemplate::new(500).set_body_json(serde_json::json!({
            "error": { "code": 500, "message": "backend error", "errors": [] }
        })))
        .expect(1)
        .mount(&server)
        .await;
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    let saved = store::save(&db.conn(), &smtp_identity(account, "me@custom.example")).unwrap();
    let credentials = Credentials {
        identity: saved,
        password: "secret".into(),
    };
    let fake = FakeSmtp::default();
    let (gmail, _) = client(&server.uri());
    let outcome = compose::send_with_files_via_with(
        &db,
        &gmail,
        &smtp_message(account, "me@custom.example"),
        &Carried::default(),
        Some(&credentials),
        &fake,
    )
    .await
    .unwrap();
    assert!(outcome.via_smtp);
    assert!(outcome.sent_copy_error.is_some());
    let pending = store::pending(&db.conn(), account).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(outcome.pending_sent_id, Some(pending[0].id));
    let (_, raw) = store::pending_raw(&db.conn(), account, pending[0].id)
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&raw).contains("Bcc: <bcc@example.com>"));
}

#[tokio::test]
async fn a_failed_smtp_delivery_inserts_nothing() {
    let server = MockServer::start().await;
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    let saved = store::save(&db.conn(), &smtp_identity(account, "me@custom.example")).unwrap();
    let credentials = Credentials {
        identity: saved,
        password: "secret".into(),
    };
    let fake = FakeSmtp::failing();
    let (gmail, _) = client(&server.uri());
    let err = compose::send_with_files_via_with(
        &db,
        &gmail,
        &smtp_message(account, "me@custom.example"),
        &Carried::default(),
        Some(&credentials),
        &fake,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, CoreError::Smtp(_)), "{err}");
    assert!(server.received_requests().await.unwrap().is_empty());
    assert!(store::pending(&db.conn(), account).unwrap().is_empty());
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
async fn a_retry_already_in_sent_is_dropped_without_inserting_again() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/gmail/v1/users/me/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            serde_json::json!({ "messages": [{ "id": "sent1", "threadId": "t1" }] }),
        ))
        .expect(1)
        .mount(&server)
        .await;
    let db = Db::open_in_memory().unwrap();
    let account = add_account(&db, "a");
    let raw = b"From: <me@custom.example>\r\nMessage-ID: <dup@example.com>\r\n\r\nbody";
    let id = store::add_pending(&db.conn(), account, None, raw).unwrap();
    let (gmail, _) = client(&server.uri());
    let thread = compose::retry_sent_copy(&db, &gmail, account, id)
        .await
        .unwrap();
    assert_eq!(thread, None);
    assert!(store::pending(&db.conn(), account).unwrap().is_empty());
    let requests = server.received_requests().await.unwrap();
    assert!(!requests
        .iter()
        .any(|r| r.url.path().ends_with("/upload/gmail/v1/users/me/messages")));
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
