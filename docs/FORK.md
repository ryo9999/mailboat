# Mailboat fork: SMTP From

This is a personal fork of [Mailboat](https://github.com/nwoolls/mailboat),
based on the upstream `main` branch. It is not an official Mailboat release.

## What this fork changes

- **Custom-domain From over SMTP.** Each Gmail account can have several
  SMTP addresses, each with its own custom-domain From and SMTP server, as
  Gmail's Send-as list works.
- **A separate bundle ID** (`com.ryo9999.mailboat-fork`), so its data,
  Keychain entries and logs don't collide with the official app.
- **No upstream updater.** `plugins.updater.endpoints` is empty. An official
  Mailboat update would replace this fork and lose the SMTP work.

AI providers are not changed in this fork yet.

## Build on an Apple silicon Mac

The build needs the Xcode **command line tools** (their `swiftc` builds the
Apple Intelligence helper), not necessarily the Xcode app. This fork was
built with CLT 26.6 (Swift 6.3.3, macOS 26.5 SDK), Rust 1.100 and Bun 1.4.

```sh
rustup target add x86_64-apple-darwin
bun install

# Apple silicon
bun tauri build --target aarch64-apple-darwin --bundles app

# Intel (macOS 15.6)
bun tauri build --target x86_64-apple-darwin --bundles app

lipo -archs target/aarch64-apple-darwin/release/bundle/macos/Mailboat.app/Contents/MacOS/mailboat
lipo -archs target/x86_64-apple-darwin/release/bundle/macos/Mailboat.app/Contents/MacOS/mailboat
```

The Intel app is ad-hoc signed and not notarized. On the Intel Mac, if
Gatekeeper refuses it:

```sh
xattr -dr com.apple.quarantine /path/to/Mailboat.app
```

## Taking upstream fixes

The upstream repository is the `upstream` remote; `fork` is this fork.
(`origin` also points at upstream, from the original clone.) Push only to
`fork`; never to upstream.

```sh
git fetch upstream
git switch fork/smtp-ai
git merge upstream/main        # or rebase, if you prefer
# resolve conflicts, run the checks, rebuild
git push fork fork/smtp-ai
```

The app's updater is not a source merge: it replaces the installed `.app`.
That is why it is disabled. If you later want app auto-updates, publish
this fork's own releases and point `plugins.updater.endpoints` at the
fork's manifest, not at `getmailboat.app`.

## Secrets

Never commit:

- the Google OAuth client JSON (`google-oauth-client*.json`),
- an SMTP password,
- an AI API key.

Each SMTP address's password is stored under the Keychain entry
`smtp-password:identity:<identity id>` with the service name from
`brand.json` (`com.ryo9999.mailboat-fork`). An older single address's
`smtp-password:<account id>` entry is read as a fallback for the account's
first address. Passwords are never written to SQLite, the sync log or an
error message.

## Current limits

- Several SMTP addresses per account, each with its own SMTP server and
  password (the schema and UI support this; Gmail's Send-as list is the
  model).
- SMTP requires TLS. There is no plaintext or unverified-certificate option.
- Gmail's `messages.insert` is used for the Sent copy with the existing
  `gmail.modify` scope. Verified on a real account (2026-12-03): Gmail kept
  the custom From, and the copy showed in Gmail's web Sent and in the app's
  Sent. A failed insert stays retryable without sending again.
- Saving a *draft* from an SMTP-only address still goes through Gmail's
  draft API. On 2026-12-03 it saved the draft; sending itself does not
  depend on that.
- The composer doesn't insert a new image into the body as an inline
  (`cid:`) part. Images added with Attach, or dropped on the message, go as
  ordinary attachments. An original's inline images are carried into a
  reply or forward's quote.
- Attachments keep the existing 25 MB Gmail limit.

## Tested

On 2026-12-03, the x86_64 build ran on Intel macOS 15.6:

- it launched and showed Gmail mail after signing in
- a plain-text message and a message with an attachment were sent through
  SMTP
- the recipient received both
- the SMTP server logged both submissions
- Gmail's web Sent and the app's Sent showed the inserted copies
- replies arrived in the original Gmail thread
- several recipients with Cc and Bcc worked, and Bcc stayed hidden
- HTML, quoted text and a signature arrived as written
- large and multiple attachments worked
- a message with no body, and one with no subject, worked
- a draft was saved
- SMTP authentication worked
- a recipient the SMTP server refused (550) was reported as a send failure

## Checks

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
bun run check:web
```

`bun run check:web` needs `cargo` on `PATH` for the notices check.
