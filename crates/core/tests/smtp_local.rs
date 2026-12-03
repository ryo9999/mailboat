//! Sending over a real (local, plaintext) SMTP connection: the envelope
//! carries To, Cc and Bcc, and the delivered bytes carry no Bcc header.
//!
//! The app's own transport is always TLS. This test builds a plaintext
//! transport directly, which is what makes a local server possible; the
//! code under test is the same `send_raw_with_transport` the app uses.

use std::time::Duration;

use lettre::transport::smtp::AsyncSmtpTransport;
use lettre::Tokio1Executor;
use mail_core::compose::mime::{self, MimeMessage};
use mail_core::model::{AccountId, Address};
use mail_core::smtp::send::{envelope, send_raw_with_transport, send_raw_with_transport_timeout};
use mail_core::smtp::{Encryption, SmtpIdentity};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

fn addr(email: &str) -> Address {
    Address {
        name: None,
        email: email.into(),
    }
}

#[derive(Debug, Default)]
struct Received {
    commands: Vec<String>,
    data: String,
}

/// A just-enough ESMTP server: EHLO, MAIL, RCPT, DATA, NOOP, QUIT.
async fn start_server() -> (u16, tokio::task::JoinHandle<Received>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let task = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let (read, mut write) = socket.into_split();
        let mut read = BufReader::new(read);
        let mut received = Received::default();
        write.write_all(b"220 localhost ESMTP\r\n").await.unwrap();
        loop {
            let mut line = String::new();
            if read.read_line(&mut line).await.unwrap() == 0 {
                break;
            }
            let command = line.trim_end().to_string();
            received.commands.push(command.clone());
            let upper = command.to_uppercase();
            if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                write
                    .write_all(b"250-localhost\r\n250 PIPELINING\r\n")
                    .await
                    .unwrap();
            } else if upper.starts_with("MAIL FROM") || upper.starts_with("RCPT TO") {
                write.write_all(b"250 OK\r\n").await.unwrap();
            } else if upper == "DATA" {
                write
                    .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                    .await
                    .unwrap();
                loop {
                    let mut data_line = String::new();
                    if read.read_line(&mut data_line).await.unwrap() == 0 {
                        break;
                    }
                    if data_line == ".\r\n" {
                        break;
                    }
                    received.data.push_str(&data_line);
                }
                write.write_all(b"250 OK\r\n").await.unwrap();
            } else if upper == "QUIT" {
                write.write_all(b"221 Bye\r\n").await.unwrap();
                break;
            } else {
                write.write_all(b"250 OK\r\n").await.unwrap();
            }
        }
        received
    });
    (port, task)
}

#[tokio::test]
async fn smtp_delivery_has_every_recipient_and_no_bcc_header() {
    let (port, server) = start_server().await;
    let identity = SmtpIdentity {
        id: 1,
        account_id: AccountId(1),
        from_name: Some("Me".into()),
        from_email: "me@custom.example".into(),
        reply_to: None,
        host: "127.0.0.1".into(),
        port,
        // Only the test's transport is plaintext; the identity is not used
        // to build one here.
        encryption: Encryption::StartTls,
        username: "me".into(),
    };
    let raw = mime::build(&MimeMessage {
        from: identity.from_address(),
        to: vec![addr("to@example.com")],
        cc: vec![addr("cc@example.com")],
        bcc: vec![addr("bcc@example.com")],
        subject: "SMTP test".into(),
        text: "Hello".into(),
        ..Default::default()
    })
    .unwrap();
    assert!(String::from_utf8_lossy(&raw).contains("Bcc: <bcc@example.com>"));
    let delivery = mime::strip_bcc(&raw).unwrap();
    let envelope = envelope(
        &identity,
        &[addr("to@example.com")],
        &[addr("cc@example.com")],
        &[addr("bcc@example.com")],
    )
    .unwrap();
    let transport = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous("127.0.0.1")
        .port(port)
        .build();
    tokio::time::timeout(
        Duration::from_secs(10),
        send_raw_with_transport(&transport, &envelope, &delivery),
    )
    .await
    .expect("SMTP send timed out")
    .expect("SMTP send failed");

    let received = server.await.unwrap();
    let commands = received.commands.join("\n");
    assert!(
        commands.contains("MAIL FROM:<me@custom.example>"),
        "{commands}"
    );
    assert!(commands.contains("RCPT TO:<to@example.com>"), "{commands}");
    assert!(commands.contains("RCPT TO:<cc@example.com>"), "{commands}");
    assert!(commands.contains("RCPT TO:<bcc@example.com>"), "{commands}");
    assert!(
        received.data.contains("Subject: SMTP test"),
        "{}",
        received.data
    );
    assert!(received.data.contains("Hello"), "{}", received.data);
    assert!(!received.data.contains("Bcc:"), "{}", received.data);
}

#[tokio::test]
async fn a_silent_server_times_out() {
    // Accepts the connection and never greets: lettre's own timeout covers
    // the connect only, so the outer budget is what stops the send.
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (_socket, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
    });
    let identity = SmtpIdentity {
        id: 1,
        account_id: AccountId(1),
        from_name: None,
        from_email: "me@custom.example".into(),
        reply_to: None,
        host: "127.0.0.1".into(),
        port,
        encryption: Encryption::StartTls,
        username: "me".into(),
    };
    let envelope = envelope(&identity, &[addr("to@example.com")], &[], &[]).unwrap();
    let transport = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous("127.0.0.1")
        .port(port)
        .build();
    let err = send_raw_with_transport_timeout(
        &transport,
        &envelope,
        b"From: me@custom.example\r\n\r\nbody",
        Duration::from_millis(200),
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("didn't answer in time"), "{err}");
    server.abort();
}

#[tokio::test]
async fn a_dropped_connection_is_an_error_not_a_retry() {
    // Nothing listens: `send_raw_with_transport` fails once and reports it.
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let transport = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous("127.0.0.1")
        .port(port)
        .timeout(Some(Duration::from_secs(2)))
        .build();
    let envelope = envelope(
        &SmtpIdentity {
            id: 1,
            account_id: AccountId(1),
            from_name: None,
            from_email: "me@custom.example".into(),
            reply_to: None,
            host: "127.0.0.1".into(),
            port,
            encryption: Encryption::StartTls,
            username: "me".into(),
        },
        &[addr("to@example.com")],
        &[],
        &[],
    )
    .unwrap();
    let err = send_raw_with_transport(&transport, &envelope, b"From: me\r\n\r\nbody")
        .await
        .unwrap_err();
    assert!(err.to_string().contains("SMTP"), "{err}");
}
