//! Token storage. Refresh tokens live only in the OS keychain; access tokens
//! live only in memory and are refreshed shortly before they expire.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;

use super::config::OAuthClientConfig;
use super::oauth;
use crate::error::{CoreError, Result};
use crate::gmail::TokenSource;

pub const KEYCHAIN_SERVICE: &str = crate::brand::ID;

/// Keychain key for an account's refresh token. Keyed by Google's stable
/// account ID (`sub`), not the email address, which can change.
pub fn refresh_token_key(google_sub: &str) -> String {
    format!("google-refresh:{google_sub}")
}

/// Tells Google to end the account's grant, if the keychain holds a token
/// for it. Best effort: says whether Google confirmed (or there was nothing
/// to revoke), and never fails, so being offline can't keep an account from
/// being removed. The caller says so when this is false; the owner can still
/// remove the app's access from their Google Account.
pub async fn revoke_refresh_token(
    db: &crate::db::Db,
    secrets: &dyn SecretStore,
    http: &reqwest::Client,
    endpoint: &str,
    account: crate::model::AccountId,
) -> bool {
    let Ok(sub) = crate::db::accounts::google_sub(&db.conn(), account) else {
        return false;
    };
    match secrets.get(&refresh_token_key(&sub)) {
        Ok(Some(token)) => oauth::revoke(http, endpoint, &token).await.is_ok(),
        Ok(None) => true,
        Err(_) => false,
    }
}

/// Removes an account, asking Google to revoke its token first when there is
/// an `endpoint` (none in the demo, whose Google is made up). Says whether
/// Google confirmed, or there was nothing to revoke. A revoke that fails
/// never stops the removal; a removal that fails is an error, with nothing
/// said about Google.
pub async fn remove_account_revoking(
    db: &crate::db::Db,
    secrets: &dyn SecretStore,
    http: &reqwest::Client,
    endpoint: Option<&str>,
    account: crate::model::AccountId,
    images_dir: &std::path::Path,
) -> Result<bool> {
    let revoked = match endpoint {
        Some(endpoint) => revoke_refresh_token(db, secrets, http, endpoint, account).await,
        None => true,
    };
    remove_account(db, secrets, account, images_dir)?;
    Ok(revoked)
}

/// Removes an account: its downloaded images (its own folder) first, then
/// its refresh token from the keychain, then the account and its cached
/// mail. The account row goes last, so a step that fails leaves it (and the
/// Google ID the token is filed under) to try again; removing the account
/// first left the token behind for good (code review R4-05). The images go
/// before the token because a retry still finds the token, and so can ask
/// Google to revoke it again and report that; with the token gone first, a
/// retry would find nothing to revoke and say nothing. A folder or token
/// already gone counts as deleted. The database isn't held while the
/// keychain works (it can ask the owner).
pub fn remove_account(
    db: &crate::db::Db,
    secrets: &dyn SecretStore,
    account: crate::model::AccountId,
    images_dir: &std::path::Path,
) -> Result<()> {
    let sub = crate::db::accounts::google_sub(&db.conn(), account)?;
    let smtp_keys: Vec<String> = crate::smtp::store::list(&db.conn(), account)?
        .into_iter()
        .map(|identity| crate::smtp::password_key(identity.id))
        .collect();
    crate::mail::prefetch::remove_account_images(images_dir, account)?;
    secrets.delete(&refresh_token_key(&sub))?;
    // The fork's SMTP passwords go with the account too, including the
    // single-identity key an older database used.
    for key in smtp_keys {
        secrets.delete(&key)?;
    }
    secrets.delete(&crate::smtp::legacy_password_key(account))?;
    crate::db::accounts::remove(&db.conn(), account)
}

pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>>;
    fn set(&self, key: &str, value: &str) -> Result<()>;
    fn delete(&self, key: &str) -> Result<()>;
}

/// macOS Keychain / Windows Credential Manager / Linux Secret Service.
/// Entries are filed under a service name: the bundle ID, or another one
/// for a copy of the app that must not see the owner's (the clean start).
pub struct KeyringStore {
    service: String,
}

impl Default for KeyringStore {
    fn default() -> Self {
        Self::with_service(KEYCHAIN_SERVICE)
    }
}

impl KeyringStore {
    pub fn with_service(service: &str) -> Self {
        Self {
            service: service.to_string(),
        }
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, key: &str) -> Result<Option<String>> {
        let entry = keyring::Entry::new(&self.service, key).map_err(keychain_err)?;
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keychain_err(e)),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<()> {
        keyring::Entry::new(&self.service, key)
            .and_then(|e| e.set_password(value))
            .map_err(keychain_err)
    }

    fn delete(&self, key: &str) -> Result<()> {
        let entry = keyring::Entry::new(&self.service, key).map_err(keychain_err)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(keychain_err(e)),
        }
    }
}

fn keychain_err(e: keyring::Error) -> CoreError {
    CoreError::Keychain(e.to_string())
}

/// In-memory store for tests.
#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, String>>);

impl SecretStore for MemoryStore {
    fn get(&self, key: &str) -> Result<Option<String>> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn set(&self, key: &str, value: &str) -> Result<()> {
        self.0.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<()> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

/// Refresh this long before Google's stated expiry.
const EXPIRY_MARGIN: Duration = Duration::from_secs(120);

struct CachedToken {
    value: String,
    expires_at: Instant,
}

/// Access tokens for one account.
pub struct AccountTokens {
    http: reqwest::Client,
    config: OAuthClientConfig,
    secrets: Arc<dyn SecretStore>,
    key: String,
    cached: tokio::sync::Mutex<Option<CachedToken>>,
    /// Read from the keychain once per launch, then kept in memory, so
    /// macOS asks for keychain access at most once per run.
    refresh_token: std::sync::Mutex<Option<String>>,
    /// Told the permissions Google reports with each new access token, so
    /// they can be recorded (see `accounts::set_granted_scopes`).
    on_scopes: Option<ScopeHook>,
}

/// Receives the permissions an account's token carries.
pub type ScopeHook = Arc<dyn Fn(&[String]) + Send + Sync>;

impl AccountTokens {
    pub fn new(
        http: reqwest::Client,
        config: OAuthClientConfig,
        secrets: Arc<dyn SecretStore>,
        google_sub: &str,
    ) -> Self {
        Self {
            http,
            config,
            secrets,
            key: refresh_token_key(google_sub),
            cached: tokio::sync::Mutex::new(None),
            refresh_token: std::sync::Mutex::new(None),
            on_scopes: None,
        }
    }

    /// Calls `hook` with the permissions of each new access token.
    pub fn with_scope_hook(mut self, hook: ScopeHook) -> Self {
        self.on_scopes = Some(hook);
        self
    }

    fn refresh_token(&self) -> Result<String> {
        let mut slot = self.refresh_token.lock().unwrap();
        if let Some(token) = slot.as_ref() {
            return Ok(token.clone());
        }
        let token = self
            .secrets
            .get(&self.key)?
            .ok_or_else(|| CoreError::Auth("no saved sign-in for this account".into()))?;
        *slot = Some(token.clone());
        Ok(token)
    }

    /// Seeds the cache with the access token from a fresh sign-in.
    pub async fn seed(&self, access_token: String, expires_in: u64) {
        *self.cached.lock().await = Some(CachedToken {
            value: access_token,
            expires_at: Instant::now() + Duration::from_secs(expires_in),
        });
    }
}

#[async_trait]
impl TokenSource for AccountTokens {
    async fn access_token(&self) -> Result<String> {
        let mut cached = self.cached.lock().await;
        if let Some(token) = cached.as_ref() {
            if token.expires_at > Instant::now() + EXPIRY_MARGIN {
                return Ok(token.value.clone());
            }
        }
        let refresh_token = self.refresh_token()?;
        let fresh = match oauth::refresh(&self.http, &self.config, &refresh_token).await {
            Ok(fresh) => fresh,
            Err(e) => {
                // A revoked token must be re-read after the user signs in again.
                if matches!(e, CoreError::Auth(_)) {
                    *self.refresh_token.lock().unwrap() = None;
                }
                return Err(e);
            }
        };
        // Google may rotate the refresh token; keep the newest.
        if let Some(rotated) = &fresh.refresh_token {
            self.secrets.set(&self.key, rotated)?;
            *self.refresh_token.lock().unwrap() = Some(rotated.clone());
        }
        if let (Some(hook), Some(scopes)) = (&self.on_scopes, &fresh.scopes) {
            hook(scopes);
        }
        *cached = Some(CachedToken {
            value: fresh.access_token.clone(),
            expires_at: Instant::now() + Duration::from_secs(fresh.expires_in),
        });
        Ok(fresh.access_token)
    }

    async fn invalidate(&self) {
        *self.cached.lock().await = None;
    }
}
