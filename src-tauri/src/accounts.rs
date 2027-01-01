//! Account sign-in, listing, removal and access tokens. Tauri-free: commands are
//! thin adapters over [`AccountService`].
//!
//! Secrets (client secret, refresh token) live only in the OS keychain. Access
//! tokens live only in memory: they expire within an hour, so persisting them
//! would add keychain writes without saving a meaningful number of refreshes.

use crate::db::accounts::{self as db_accounts, DbAccount};
use crate::gmail::auth::{self, ClientCredentials, Endpoints, Loopback, OAuthError, Pkce};
use crate::lock::lock;
use crate::secrets::{AccountSecrets, SecretStore, SecretsError};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::task::{AbortHandle, JoinHandle};

const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REVOKE_TIMEOUT: Duration = Duration::from_secs(5);
/// Refresh a little early so a token never expires mid-request.
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);

#[derive(Debug, thiserror::Error)]
pub enum AccountError {
    #[error(transparent)]
    OAuth(#[from] OAuthError),
    #[error(transparent)]
    Secrets(#[from] SecretsError),
    #[error("{0}")]
    Invalid(String),
    #[error("That account isn't connected any more.")]
    NotFound,
    #[error("No sign-in is in progress. Start again.")]
    NoSignIn,
    #[error("Pheeme has no saved sign-in for this account. Sign in again.")]
    NoSavedSignIn,
    #[error("You signed in as {actual}. To reconnect {expected}, sign in again and choose that account.")]
    WrongAccount { expected: String, actual: String },
    #[error("Something went wrong: {0}")]
    Internal(String),
}

impl AccountError {
    pub fn code(&self) -> &str {
        match self {
            Self::OAuth(error) => error.code(),
            Self::Secrets(SecretsError::Unavailable(_)) => "keychain_unavailable",
            Self::Secrets(SecretsError::Locked(_)) => "keychain_locked",
            Self::Secrets(SecretsError::Corrupt) => "keychain_corrupt",
            Self::Secrets(SecretsError::Other(_)) => "keychain_error",
            Self::Invalid(_) => "invalid_input",
            Self::NotFound => "not_found",
            Self::NoSignIn => "no_sign_in",
            Self::NoSavedSignIn => "no_saved_sign_in",
            Self::WrongAccount { .. } => "wrong_account",
            Self::Internal(_) => "internal",
        }
    }
}

impl From<anyhow::Error> for AccountError {
    fn from(error: anyhow::Error) -> Self {
        Self::Internal(error.to_string())
    }
}

/// Which OAuth client a sign-in uses.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ClientChoice {
    /// Freshly pasted credentials.
    #[serde(rename_all = "camelCase")]
    New {
        client_id: String,
        client_secret: String,
    },
    /// Reuse the client an existing account signed in with.
    #[serde(rename_all = "camelCase")]
    SameAs { account_id: String },
    /// Sign an existing account in again with its own client, keeping its cached mail.
    #[serde(rename_all = "camelCase")]
    Reconnect { account_id: String },
    /// Allow calendar and tasks access for an existing account (incremental consent).
    #[serde(rename_all = "camelCase")]
    Calendar { account_id: String },
    /// Browse Drive and save new files, without access to change existing files.
    #[serde(rename_all = "camelCase")]
    Drive { account_id: String },
    /// Save a sender to Google Contacts (incremental write consent).
    #[serde(rename_all = "camelCase")]
    Contacts { account_id: String },
    /// See guests' free/busy in the event editor (incremental consent).
    #[serde(rename_all = "camelCase")]
    Availability { account_id: String },
    /// Change calendars' colours in the account's calendar list (incremental consent).
    #[serde(rename_all = "camelCase")]
    CalendarColors { account_id: String },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignInStart {
    pub flow_id: String,
    pub auth_url: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    pub id: String,
    pub email: String,
    pub display_name: Option<String>,
    pub client_id: String,
    /// The first sync has finished (Gmail's history id is known), so the cache is usable.
    pub synced: bool,
    /// 1..=12: the `--color-account-N` theme token the account is drawn in.
    pub color: i64,
}

impl From<DbAccount> for AccountInfo {
    fn from(account: DbAccount) -> Self {
        Self {
            synced: account.history_id.is_some(),
            id: account.id,
            email: account.email,
            display_name: account.display_name,
            client_id: account.client_id,
            color: account.color,
        }
    }
}

struct PendingSignIn {
    flow_id: String,
    creds: ClientCredentials,
    verifier: String,
    redirect_uri: String,
    /// Reconnecting: the address the user must sign in as.
    expected_email: Option<String>,
    callback: JoinHandle<Result<String, OAuthError>>,
}

pub struct AccountService {
    db: SqlitePool,
    secrets: Arc<dyn SecretStore>,
    http: reqwest::Client,
    endpoints: Endpoints,
    sign_in_timeout: Duration,
    /// The sign-in waiting for `complete_sign_in`. At most one at a time.
    pending: Mutex<Option<PendingSignIn>>,
    /// Lets `cancel_sign_in` stop the callback wait even after `complete_sign_in` took it.
    active: Mutex<Option<(String, AbortHandle)>>,
    tokens: Mutex<HashMap<String, (String, Instant)>>,
    /// One refresh at a time per account, so requests that find the token expired (or get a
    /// 401) together share one keychain read and one exchange, and a rotated refresh token
    /// is never raced by a refresh still using the old one.
    refreshing: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn validate_new_client(
    client_id: &str,
    client_secret: &str,
) -> Result<ClientCredentials, AccountError> {
    let client_id = client_id.trim();
    let client_secret = client_secret.trim();
    if !client_id.ends_with(".apps.googleusercontent.com")
        || client_id.contains(char::is_whitespace)
    {
        return Err(AccountError::Invalid(
            "That doesn't look like a client ID. It ends in .apps.googleusercontent.com.".into(),
        ));
    }
    if client_secret.is_empty() {
        return Err(AccountError::Invalid("Paste the client secret too.".into()));
    }
    Ok(ClientCredentials {
        client_id: client_id.to_owned(),
        client_secret: client_secret.to_owned(),
    })
}

impl AccountService {
    pub fn new(db: SqlitePool, secrets: Arc<dyn SecretStore>) -> Self {
        Self::with_endpoints(db, secrets, Endpoints::default(), SIGN_IN_TIMEOUT)
    }

    pub fn with_endpoints(
        db: SqlitePool,
        secrets: Arc<dyn SecretStore>,
        endpoints: Endpoints,
        sign_in_timeout: Duration,
    ) -> Self {
        let http = crate::http::client_builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("reqwest client builds with static config");
        Self {
            db,
            secrets,
            http,
            endpoints,
            sign_in_timeout,
            pending: Mutex::new(None),
            active: Mutex::new(None),
            tokens: Mutex::new(HashMap::new()),
            refreshing: Mutex::new(HashMap::new()),
        }
    }

    /// Keychain calls can block on an OS prompt, so they run off the async threads.
    async fn keychain<T: Send + 'static>(
        &self,
        op: impl FnOnce(&dyn SecretStore) -> Result<T, SecretsError> + Send + 'static,
    ) -> Result<T, AccountError> {
        let store = Arc::clone(&self.secrets);
        tokio::task::spawn_blocking(move || op(store.as_ref()))
            .await
            .map_err(|error| AccountError::Internal(error.to_string()))?
            .map_err(Into::into)
    }

    async fn account(&self, account_id: &str) -> Result<DbAccount, AccountError> {
        db_accounts::get_account(&self.db, account_id)
            .await?
            .ok_or(AccountError::NotFound)
    }

    async fn saved_credentials(
        &self,
        account: &DbAccount,
    ) -> Result<(ClientCredentials, String), AccountError> {
        let id = account.id.clone();
        let secrets = self
            .keychain(move |store| store.get(&id))
            .await?
            .ok_or(AccountError::NoSavedSignIn)?;
        Ok((
            ClientCredentials {
                client_id: account.client_id.clone(),
                client_secret: secrets.client_secret,
            },
            secrets.refresh_token,
        ))
    }

    /// Only the native transfer service receives these; refresh tokens never leave here.
    pub async fn client_for_transfer(
        &self,
        account_id: &str,
    ) -> Result<ClientCredentials, AccountError> {
        let account = self.account(account_id).await?;
        Ok(self.saved_credentials(&account).await?.0)
    }

    /// Starts listening for Google's redirect and returns the URL to open in the browser.
    /// Starting a new sign-in abandons any earlier one.
    pub async fn begin_sign_in(&self, choice: ClientChoice) -> Result<SignInStart, AccountError> {
        let extra_scopes = match &choice {
            ClientChoice::Calendar { .. } => auth::CALENDAR_SCOPES,
            ClientChoice::Drive { .. } => auth::DRIVE_SCOPES,
            ClientChoice::Contacts { .. } => auth::CONTACT_WRITE_SCOPES,
            ClientChoice::Availability { .. } => auth::FREEBUSY_SCOPES,
            ClientChoice::CalendarColors { .. } => auth::CALENDAR_LIST_SCOPES,
            _ => &[],
        };
        let (creds, expected_email) = match choice {
            ClientChoice::New {
                client_id,
                client_secret,
            } => (validate_new_client(&client_id, &client_secret)?, None),
            ClientChoice::SameAs { account_id } => {
                let account = self.account(&account_id).await?;
                (self.saved_credentials(&account).await?.0, None)
            }
            ClientChoice::Reconnect { account_id }
            | ClientChoice::Calendar { account_id }
            | ClientChoice::Drive { account_id }
            | ClientChoice::Contacts { account_id }
            | ClientChoice::Availability { account_id }
            | ClientChoice::CalendarColors { account_id } => {
                let account = self.account(&account_id).await?;
                let creds = self.saved_credentials(&account).await?.0;
                (creds, Some(account.email))
            }
        };

        let loopback = Loopback::bind().await.map_err(|error| {
            AccountError::Internal(format!("couldn't open a local port: {error}"))
        })?;
        let pkce = Pkce::generate();
        let state = auth::random_token();
        let flow_id = uuid::Uuid::new_v4().to_string();
        let auth_url = auth::authorization_url(
            &self.endpoints,
            &creds.client_id,
            &loopback.redirect_uri,
            &pkce.challenge,
            &state,
            expected_email.as_deref(),
            extra_scopes,
        );
        let redirect_uri = loopback.redirect_uri.clone();
        let callback = tokio::spawn(loopback.wait_for_code(state, self.sign_in_timeout));

        if let Some((_, previous)) =
            lock(&self.active).replace((flow_id.clone(), callback.abort_handle()))
        {
            previous.abort();
        }
        *lock(&self.pending) = Some(PendingSignIn {
            flow_id: flow_id.clone(),
            creds,
            verifier: pkce.verifier,
            redirect_uri,
            expected_email,
            callback,
        });
        Ok(SignInStart { flow_id, auth_url })
    }

    pub fn cancel_sign_in(&self, flow_id: &str) {
        let mut active = lock(&self.active);
        if active.as_ref().is_some_and(|(id, _)| id == flow_id) {
            if let Some((_, handle)) = active.take() {
                handle.abort();
            }
        }
    }

    /// Waits for the browser redirect, then exchanges the code and saves the account.
    pub async fn complete_sign_in(&self, flow_id: &str) -> Result<AccountInfo, AccountError> {
        let pending = {
            let mut slot = lock(&self.pending);
            match slot.take() {
                Some(pending) if pending.flow_id == flow_id => pending,
                other => {
                    *slot = other;
                    return Err(AccountError::NoSignIn);
                }
            }
        };
        let code = match pending.callback.await {
            Ok(result) => result?,
            Err(error) if error.is_cancelled() => return Err(OAuthError::Cancelled.into()),
            Err(error) => return Err(AccountError::Internal(error.to_string())),
        };

        let tokens = auth::exchange_code(
            &self.http,
            &self.endpoints,
            &pending.creds,
            &code,
            &pending.verifier,
            &pending.redirect_uri,
        )
        .await?;
        if !tokens.has_scope(auth::REQUIRED_SCOPE) {
            // Revoke the grant just issued, but only if it belongs to nobody connected:
            // see `revoke_unused_grant`. The email is unknown without the userinfo call,
            // and if that fails we can't tell, so nothing is revoked.
            let email = auth::user_info(&self.http, &self.endpoints, &tokens.access_token)
                .await
                .ok()
                .map(|profile| profile.email);
            let token = tokens
                .refresh_token
                .as_deref()
                .unwrap_or(&tokens.access_token);
            self.revoke_unused_grant(&pending.creds, token, email.as_deref())
                .await;
            return Err(OAuthError::MissingScope.into());
        }
        let refresh_token = tokens
            .refresh_token
            .clone()
            .ok_or(OAuthError::NoRefreshToken)?;
        let mut profile =
            auth::user_info(&self.http, &self.endpoints, &tokens.access_token).await?;

        // A flow cancelled or replaced while talking to Google must not save anything.
        {
            let mut active = lock(&self.active);
            if !active.as_ref().is_some_and(|(id, _)| id == flow_id) {
                return Err(OAuthError::Cancelled.into());
            }
            *active = None;
        }
        // Reconnecting must not quietly add (or overwrite) a different account.
        if let Some(expected) = pending.expected_email {
            if !expected.eq_ignore_ascii_case(&profile.email) {
                self.revoke_unused_grant(&pending.creds, &refresh_token, Some(&profile.email))
                    .await;
                return Err(AccountError::WrongAccount {
                    expected,
                    actual: profile.email,
                });
            }
            // Same address, maybe in other case: save it onto the stored account.
            profile.email = expected;
        }

        let account = self
            .save_account(
                &profile,
                &pending.creds,
                refresh_token,
                (tokens.access_token, tokens.expires_in),
            )
            .await?;
        Ok(account.into())
    }

    /// Best-effort revoke of a token Google just issued for a sign-in that is being
    /// rejected, so a stray grant isn't left on the user's Google account. Google's revoke
    /// drops the whole user + OAuth client grant, so it is skipped when `email` is unknown
    /// or already connected with this same client: that would sign a working account out.
    async fn revoke_unused_grant(
        &self,
        creds: &ClientCredentials,
        token: &str,
        email: Option<&str>,
    ) {
        let Some(email) = email else { return };
        match db_accounts::list_accounts(&self.db).await {
            Ok(accounts) => {
                if accounts.iter().any(|account| {
                    account.client_id == creds.client_id
                        && account.email.eq_ignore_ascii_case(email)
                }) {
                    return;
                }
            }
            // Can't tell whether the grant is shared, so leave it.
            Err(_) => return,
        }
        if let Some(error) = self.revoke_within_timeout(token).await {
            tracing::warn!("couldn't revoke the rejected sign-in's token: {error}");
        }
    }

    /// Asks Google to revoke `token`, giving up after [`REVOKE_TIMEOUT`]; the error when it
    /// didn't work (callers only log it).
    async fn revoke_within_timeout(&self, token: &str) -> Option<OAuthError> {
        let revoke = auth::revoke(&self.http, &self.endpoints, token);
        match tokio::time::timeout(REVOKE_TIMEOUT, revoke).await {
            Ok(Ok(())) => None,
            Ok(Err(error)) => Some(error),
            Err(_) => Some(OAuthError::Timeout),
        }
    }

    /// Signing in to an account that's already connected updates it in place, keeping
    /// its id (and cached mail); it may switch to a different OAuth client. `access` is the
    /// sign-in's access token and its lifetime in seconds, cached once the account is saved.
    async fn save_account(
        &self,
        profile: &auth::UserInfo,
        creds: &ClientCredentials,
        refresh_token: String,
        access: (String, u64),
    ) -> Result<DbAccount, AccountError> {
        let existing = db_accounts::get_account_by_email(&self.db, &profile.email).await?;
        let id = existing
            .as_ref()
            .map(|account| account.id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        // A refresh running for the account must not write its older secrets or token over
        // the new sign-in's.
        let gate = existing.as_ref().map(|_| self.refresh_gate(&id));
        let _refreshing = match &gate {
            Some(gate) => {
                let held = gate.lock().await;
                // Removed while this waited: no secrets may be left behind for it.
                if db_accounts::get_account(&self.db, &id).await?.is_none() {
                    drop(held);
                    self.drop_refresh_gate(&id, gate);
                    return Err(AccountError::NotFound);
                }
                Some(held)
            }
            None => None,
        };

        let secrets = AccountSecrets {
            client_secret: creds.client_secret.clone(),
            refresh_token,
        };
        let key = id.clone();
        self.keychain(move |store| store.put(&key, &secrets))
            .await?;

        let timestamp = now();
        let saved = match existing {
            Some(_) => {
                async {
                    db_accounts::update_client_id(&self.db, &id, &creds.client_id, timestamp)
                        .await?;
                    db_accounts::update_profile(
                        &self.db,
                        &id,
                        profile.name.as_deref(),
                        profile.picture.as_deref(),
                        timestamp,
                    )
                    .await
                }
                .await
            }
            None => {
                let inserted = async {
                    let color = db_accounts::free_color(&db_accounts::used_colors(&self.db).await?);
                    db_accounts::insert_account(
                        &self.db,
                        &DbAccount {
                            id: id.clone(),
                            email: profile.email.clone(),
                            display_name: profile.name.clone(),
                            profile_photo_url: profile.picture.clone(),
                            client_id: creds.client_id.clone(),
                            history_id: None,
                            created_at: timestamp,
                            updated_at: timestamp,
                            color,
                        },
                    )
                    .await
                }
                .await;
                if inserted.is_err() {
                    // Don't leave a secret behind for an account that doesn't exist.
                    let key = id.clone();
                    let _ = self.keychain(move |store| store.delete(&key)).await;
                }
                inserted
            }
        };
        saved?;
        let account = self.account(&id).await?;
        self.cache_token(&id, access.0, access.1);
        Ok(account)
    }

    pub async fn list_accounts(&self) -> Result<Vec<AccountInfo>, AccountError> {
        Ok(db_accounts::list_accounts(&self.db)
            .await?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    /// Draws the account in colour `color` (1..=12).
    pub async fn set_account_color(
        &self,
        account_id: &str,
        color: i64,
    ) -> Result<(), AccountError> {
        if !(1..=db_accounts::ACCOUNT_COLORS).contains(&color) {
            return Err(AccountError::Invalid(format!(
                "There is no account colour {color}."
            )));
        }
        if db_accounts::set_color(&self.db, account_id, color).await? {
            Ok(())
        } else {
            Err(AccountError::NotFound)
        }
    }

    /// Lists the accounts in `account_ids`' order from now on.
    pub async fn reorder_accounts(&self, account_ids: &[String]) -> Result<(), AccountError> {
        Ok(db_accounts::reorder(&self.db, account_ids).await?)
    }

    /// Revokes Google access (best effort), then deletes the secrets, cached mail, the
    /// account's resync position and the AI-assistant activity that mentions it (matched by
    /// its id or email in the logged arguments, summary and result: the log has no account
    /// column, so calls that named no account stay). Attachment files on disk are the mail
    /// service's ([`crate::mail::MailService::forget_account`]).
    pub async fn remove_account(&self, account_id: &str) -> Result<(), AccountError> {
        // Under the refresh gate, so a refresh running now can't write the account's secrets
        // or cache its token again once it's gone.
        let gate = self.refresh_gate(account_id);
        let removed = {
            let _refreshing = gate.lock().await;
            self.remove_locked(account_id).await
        };
        if matches!(removed, Ok(()) | Err(AccountError::NotFound)) {
            self.drop_refresh_gate(account_id, &gate);
        }
        removed
    }

    async fn remove_locked(&self, account_id: &str) -> Result<(), AccountError> {
        let account = self.account(account_id).await?;
        let id = account_id.to_owned();
        // Revoking is best effort: secrets that can't be read (a corrupt old keychain item)
        // must not keep the account from being removed.
        match self.keychain(move |store| store.get(&id)).await {
            Ok(Some(secrets)) => {
                if let Some(error) = self.revoke_within_timeout(&secrets.refresh_token).await {
                    tracing::warn!("couldn't revoke Google access for {account_id}: {error}");
                }
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!("couldn't read {account_id}'s secrets to revoke them: {error}");
            }
        }
        let id = account_id.to_owned();
        self.keychain(move |store| store.delete(&id)).await?;
        // One transaction, so a failure partway never leaves a half-removed account.
        let mut tx = crate::db::begin_write(&self.db).await?;
        db_accounts::delete_account(&mut *tx, account_id).await?;
        crate::db::settings::delete_inbox_tabs(&mut *tx, account_id).await?;
        crate::db::settings::delete_signatures(&mut *tx, account_id).await?;
        crate::db::settings::clear_resync(&mut *tx, account_id).await?;
        crate::db::assistant::delete_activity_mentioning(&mut tx, &[account_id, &account.email])
            .await?;
        tx.commit().await.map_err(anyhow::Error::new)?;
        lock(&self.tokens).remove(account_id);
        Ok(())
    }

    /// The account's refresh gate: token refreshes, saving a new sign-in and removal take it,
    /// so none of them writes over another.
    fn refresh_gate(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(
            lock(&self.refreshing)
                .entry(account_id.to_owned())
                .or_default(),
        )
    }

    /// Forget the gate of an account that is gone, unless another took its place meanwhile.
    fn drop_refresh_gate(&self, account_id: &str, gate: &Arc<tokio::sync::Mutex<()>>) {
        let mut gates = lock(&self.refreshing);
        if gates.get(account_id).is_some_and(|g| Arc::ptr_eq(g, gate)) {
            gates.remove(account_id);
        }
    }

    fn cache_token(&self, account_id: &str, token: String, expires_in: u64) {
        let expires_at = Instant::now() + Duration::from_secs(expires_in);
        lock(&self.tokens).insert(account_id.to_owned(), (token, expires_at));
    }

    /// The cached access token, if it won't expire within the margin.
    fn cached_token(&self, account_id: &str) -> Option<String> {
        let tokens = lock(&self.tokens);
        let (token, expires_at) = tokens.get(account_id)?;
        (*expires_at > Instant::now() + EXPIRY_MARGIN).then(|| token.clone())
    }

    /// A valid access token for API calls, refreshing it when it's about to expire.
    pub async fn access_token(&self, account_id: &str) -> Result<String, AccountError> {
        if let Some(token) = self.cached_token(account_id) {
            return Ok(token);
        }
        self.refresh_after(account_id, None).await
    }

    /// Exchanges the stored refresh token for a new access token. Callers that ask while
    /// another refresh for the account runs wait for it and share its token.
    pub async fn refresh_access_token(&self, account_id: &str) -> Result<String, AccountError> {
        let stale = lock(&self.tokens)
            .get(account_id)
            .map(|(token, _)| token.clone());
        self.refresh_after(account_id, stale.as_deref()).await
    }

    async fn refresh_after(
        &self,
        account_id: &str,
        rejected: Option<&str>,
    ) -> Result<String, AccountError> {
        let gate = self.refresh_gate(account_id);
        let refreshed = {
            let _refreshing = gate.lock().await;
            self.refresh_locked(account_id, rejected).await
        };
        if matches!(refreshed, Err(AccountError::NotFound)) {
            self.drop_refresh_gate(account_id, &gate);
        }
        refreshed
    }

    /// [`Self::refresh_after`] under the account's gate. Removal takes the gate too, so the
    /// account checked here still exists when the rotated secrets and token are written.
    async fn refresh_locked(
        &self,
        account_id: &str,
        rejected: Option<&str>,
    ) -> Result<String, AccountError> {
        // A late 401 can arrive after a different request already replaced its token.
        if let Some(token) = self
            .cached_token(account_id)
            .filter(|token| Some(token.as_str()) != rejected)
        {
            return Ok(token);
        }
        let account = self.account(account_id).await?;
        let (creds, refresh_token) = self.saved_credentials(&account).await?;
        let tokens = auth::refresh(&self.http, &self.endpoints, &creds, &refresh_token).await?;
        if let Some(rotated) = tokens.refresh_token.filter(|token| *token != refresh_token) {
            let secrets = AccountSecrets {
                client_secret: creds.client_secret,
                refresh_token: rotated,
            };
            let id = account_id.to_owned();
            self.keychain(move |store| store.put(&id, &secrets)).await?;
        }
        self.cache_token(account_id, tokens.access_token.clone(), tokens.expires_in);
        Ok(tokens.access_token)
    }
}

/// Supplies one account's access tokens to a [`GmailClient`](crate::gmail::GmailClient).
pub struct AccountTokens {
    service: Arc<AccountService>,
    account_id: String,
}

impl AccountTokens {
    pub fn new(service: Arc<AccountService>, account_id: impl Into<String>) -> Self {
        Self {
            service,
            account_id: account_id.into(),
        }
    }
}

#[async_trait::async_trait]
impl crate::gmail::TokenProvider for AccountTokens {
    async fn access_token(&self) -> Result<String, crate::gmail::GmailError> {
        self.service
            .access_token(&self.account_id)
            .await
            .map_err(token_error)
    }

    async fn refresh_access_token(
        &self,
        rejected: &str,
    ) -> Result<String, crate::gmail::GmailError> {
        self.service
            .refresh_after(&self.account_id, Some(rejected))
            .await
            .map_err(token_error)
    }
}

/// A dead or missing sign-in is `SignedOut`, so the UI can offer to sign in again. Not reaching
/// Google to refresh the token is `Offline` (no Gmail request went out), not a sign-in problem,
/// and neither is a token service that is busy or down for a moment (`RateLimit`: wait, then try
/// again), nor a keychain that can't be read right now (`KeychainLocked`: asleep or locked).
fn token_error(error: AccountError) -> crate::gmail::GmailError {
    match error {
        AccountError::OAuth(OAuthError::InvalidGrant) | AccountError::NoSavedSignIn => {
            crate::gmail::GmailError::SignedOut(error.to_string())
        }
        AccountError::OAuth(OAuthError::Network(message)) => {
            crate::gmail::GmailError::Offline(message)
        }
        // Not `Offline`: Google answers, so the app would go offline and back every few seconds.
        // Not `Api`: a send would count as maybe delivered.
        AccountError::OAuth(OAuthError::Unavailable(_)) => {
            crate::gmail::GmailError::RateLimit { retry_after: None }
        }
        AccountError::Secrets(SecretsError::Locked(_)) => {
            crate::gmail::GmailError::KeychainLocked(error.to_string())
        }
        other => crate::gmail::GmailError::Auth(other.to_string()),
    }
}

#[cfg(test)]
mod tests;
