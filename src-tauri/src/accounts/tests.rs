use super::*;
use crate::db::test_support::TestDb;
use crate::secrets::MemoryStore;
use reqwest::Url;
use wiremock::matchers::{body_string_contains, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const CLIENT_A: &str = "a.apps.googleusercontent.com";
const CLIENT_B: &str = "b.apps.googleusercontent.com";

struct Harness {
    db: TestDb,
    service: AccountService,
    secrets: Arc<MemoryStore>,
    server: MockServer,
}

async fn harness() -> Harness {
    harness_with(|secrets| secrets).await
}

/// A harness whose service reads and writes the keychain through `store(secrets)`.
async fn harness_with(store: impl FnOnce(Arc<MemoryStore>) -> Arc<dyn SecretStore>) -> Harness {
    let db = TestDb::new().await;
    let server = MockServer::start().await;
    let secrets = Arc::new(MemoryStore::new());
    let endpoints = Endpoints {
        auth: format!("{}/auth", server.uri()),
        token: format!("{}/token", server.uri()),
        userinfo: format!("{}/userinfo", server.uri()),
        revoke: format!("{}/revoke", server.uri()),
    };
    let service = AccountService::with_endpoints(
        db.pool.clone(),
        store(secrets.clone()),
        endpoints,
        Duration::from_secs(10),
    );
    Harness {
        db,
        service,
        secrets,
        server,
    }
}

fn token_body(refresh: Option<&str>, scope: &str) -> serde_json::Value {
    let mut body = serde_json::json!({
        "access_token": "access-1", "expires_in": 3600, "scope": scope, "token_type": "Bearer"
    });
    if let Some(refresh) = refresh {
        body["refresh_token"] = refresh.into();
    }
    body
}

async fn mock_google(server: &MockServer, email: &str, refresh: &str) {
    server.reset().await;
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(token_body(Some(refresh), &auth::SCOPES.join(" "))),
        )
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path("/userinfo"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"email": email, "name": "Test User"})),
        )
        .mount(server)
        .await;
}

/// Plays the browser: follows the auth URL's redirect_uri with a code.
async fn approve(start: &SignInStart, code: &str) {
    let url = Url::parse(&start.auth_url).unwrap();
    let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
    let callback = format!("{}?state={}&code={code}", q["redirect_uri"], q["state"]);
    assert_eq!(
        crate::http::client()
            .get(callback)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
}

fn new_client(client_id: &str) -> ClientChoice {
    ClientChoice::New {
        client_id: format!("  {client_id} "),
        client_secret: "secret-a".into(),
    }
}

async fn sign_in(h: &Harness, choice: ClientChoice) -> Result<AccountInfo, AccountError> {
    let start = h.service.begin_sign_in(choice).await?;
    approve(&start, "code-1").await;
    h.service.complete_sign_in(&start.flow_id).await
}

#[tokio::test]
async fn sign_in_saves_account_with_secrets_only_in_keychain() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;

    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    assert_eq!(account.email, "me@example.com");
    assert_eq!(account.client_id, CLIENT_A, "client id is trimmed");
    assert_eq!(account.display_name.as_deref(), Some("Test User"));
    assert_eq!(
        h.service.list_accounts().await.unwrap(),
        vec![account.clone()]
    );
    assert_eq!(
        h.secrets.get(&account.id).unwrap(),
        Some(AccountSecrets {
            client_secret: "secret-a".into(),
            refresh_token: "refresh-1".into(),
        })
    );
    // The access token from sign-in is cached: no refresh call needed.
    assert_eq!(
        h.service.access_token(&account.id).await.unwrap(),
        "access-1"
    );
}

#[tokio::test]
async fn second_account_reuses_first_accounts_client() {
    let h = harness().await;
    mock_google(&h.server, "one@example.com", "refresh-1").await;
    let first = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    mock_google(&h.server, "two@example.com", "refresh-2").await;
    let second = sign_in(
        &h,
        ClientChoice::SameAs {
            account_id: first.id.clone(),
        },
    )
    .await
    .unwrap();

    assert_ne!(first.id, second.id);
    assert_eq!(second.client_id, CLIENT_A);
    let token_calls = h.server.received_requests().await.unwrap();
    let exchange = token_calls
        .iter()
        .find(|r| r.url.path() == "/token")
        .unwrap();
    let body = String::from_utf8_lossy(&exchange.body);
    assert!(body.contains("client_secret=secret-a"), "{body}");
    assert_eq!(h.service.list_accounts().await.unwrap().len(), 2);
    assert_eq!(
        h.secrets.get(&second.id).unwrap().unwrap().refresh_token,
        "refresh-2"
    );
}

#[tokio::test]
async fn account_info_reports_synced() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    assert!(
        !account.synced,
        "a new account hasn't finished its first sync"
    );

    db_accounts::update_history_id(&h.service.db, &account.id, "42", 1)
        .await
        .unwrap();
    let listed = h.service.list_accounts().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert!(
        listed[0].synced,
        "a history id means the first sync is done"
    );
}

#[tokio::test]
async fn signing_in_again_updates_existing_account_and_client() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let first = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    mock_google(&h.server, "me@example.com", "refresh-2").await;
    let again = sign_in(&h, new_client(CLIENT_B)).await.unwrap();

    assert_eq!(again.id, first.id);
    assert_eq!(again.client_id, CLIENT_B);
    assert_eq!(h.service.list_accounts().await.unwrap().len(), 1);
    assert_eq!(
        h.secrets.get(&first.id).unwrap().unwrap().refresh_token,
        "refresh-2"
    );
}

#[tokio::test]
async fn missing_gmail_scope_or_refresh_token_saves_nothing() {
    let h = harness().await;
    for (body, code) in [
        (
            token_body(Some("r"), "https://www.googleapis.com/auth/userinfo.email"),
            "missing_scope",
        ),
        (
            token_body(None, &auth::SCOPES.join(" ")),
            "no_refresh_token",
        ),
    ] {
        h.server.reset().await;
        Mock::given(path("/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(&h.server)
            .await;
        let error = sign_in(&h, new_client(CLIENT_A)).await.unwrap_err();
        assert_eq!(error.code(), code);
    }
    assert!(h.service.list_accounts().await.unwrap().is_empty());
}

#[tokio::test]
async fn cancel_stops_a_waiting_sign_in() {
    let h = harness().await;
    let start = h.service.begin_sign_in(new_client(CLIENT_A)).await.unwrap();
    let complete = h.service.complete_sign_in(&start.flow_id);
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        h.service.cancel_sign_in(&start.flow_id);
    };
    let (result, ()) = tokio::join!(complete, cancel);
    assert_eq!(result.unwrap_err().code(), "cancelled");
}

#[tokio::test]
async fn cancel_during_token_exchange_saves_nothing() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    h.server.reset().await;
    Mock::given(path("/token"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(token_body(Some("r"), &auth::SCOPES.join(" ")))
                .set_delay(Duration::from_millis(300)),
        )
        .mount(&h.server)
        .await;
    Mock::given(path("/userinfo"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"email": "me@example.com"})),
        )
        .mount(&h.server)
        .await;

    let start = h.service.begin_sign_in(new_client(CLIENT_A)).await.unwrap();
    approve(&start, "code-1").await;
    let complete = h.service.complete_sign_in(&start.flow_id);
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        h.service.cancel_sign_in(&start.flow_id);
    };
    let (result, ()) = tokio::join!(complete, cancel);
    assert_eq!(result.unwrap_err().code(), "cancelled");
    assert!(h.service.list_accounts().await.unwrap().is_empty());
}

#[tokio::test]
async fn new_sign_in_replaces_old_one() {
    let h = harness().await;
    let old = h.service.begin_sign_in(new_client(CLIENT_A)).await.unwrap();
    let _new = h.service.begin_sign_in(new_client(CLIENT_A)).await.unwrap();
    assert_eq!(
        h.service
            .complete_sign_in(&old.flow_id)
            .await
            .unwrap_err()
            .code(),
        "no_sign_in"
    );
}

#[tokio::test]
async fn google_error_in_redirect_surfaces_its_code() {
    let h = harness().await;
    let start = h.service.begin_sign_in(new_client(CLIENT_A)).await.unwrap();
    let url = Url::parse(&start.auth_url).unwrap();
    let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
    crate::http::client()
        .get(format!(
            "{}?state={}&error=access_denied",
            q["redirect_uri"], q["state"]
        ))
        .send()
        .await
        .unwrap();
    let error = h
        .service
        .complete_sign_in(&start.flow_id)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "access_denied");
}

#[tokio::test]
async fn begin_validates_credentials_and_accounts() {
    let h = harness().await;
    for (id, secret) in [("not-a-client-id", "s"), (CLIENT_A, "  ")] {
        let error = h
            .service
            .begin_sign_in(ClientChoice::New {
                client_id: id.into(),
                client_secret: secret.into(),
            })
            .await
            .unwrap_err();
        assert_eq!(error.code(), "invalid_input");
    }
    let error = h
        .service
        .begin_sign_in(ClientChoice::SameAs {
            account_id: "missing".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code(), "not_found");
}

#[tokio::test]
async fn remove_account_revokes_and_deletes_everything() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    Mock::given(method("POST"))
        .and(path("/revoke"))
        .and(body_string_contains("token=refresh-1"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&h.server)
        .await;

    h.service.remove_account(&account.id).await.unwrap();
    assert!(h.service.list_accounts().await.unwrap().is_empty());
    assert_eq!(h.secrets.get(&account.id).unwrap(), None);
    assert_eq!(
        h.service
            .remove_account(&account.id)
            .await
            .unwrap_err()
            .code(),
        "not_found"
    );
}

/// A keychain whose items can be written and deleted but not read (a corrupt old item).
struct UnreadableSecrets(Arc<MemoryStore>);

impl SecretStore for UnreadableSecrets {
    fn put(&self, account_id: &str, secrets: &AccountSecrets) -> Result<(), SecretsError> {
        self.0.put(account_id, secrets)
    }
    fn get(&self, _account_id: &str) -> Result<Option<AccountSecrets>, SecretsError> {
        Err(SecretsError::Other("corrupt item".into()))
    }
    fn delete(&self, account_id: &str) -> Result<(), SecretsError> {
        self.0.delete(account_id)
    }
}

#[tokio::test]
async fn remove_account_survives_unreadable_secrets() {
    let h = harness_with(|secrets| Arc::new(UnreadableSecrets(secrets))).await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    h.service.remove_account(&account.id).await.unwrap();
    assert!(h.service.list_accounts().await.unwrap().is_empty());
    assert_eq!(h.secrets.get(&account.id).unwrap(), None);
}

/// A token exchange that takes 200 ms and rotates the refresh token to `refresh-2`.
fn slow_rotation() -> Mock {
    Mock::given(path("/token")).respond_with(
        ResponseTemplate::new(200)
            .set_body_json(serde_json::json!({
                "access_token": "access-2", "expires_in": 3600, "refresh_token": "refresh-2"
            }))
            .set_delay(Duration::from_millis(200)),
    )
}

#[tokio::test]
async fn removing_during_a_refresh_waits_and_leaves_no_secrets_or_token() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    h.server.reset().await;
    slow_rotation().mount(&h.server).await;
    Mock::given(path("/revoke"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&h.server)
        .await;

    let (refreshed, removed) = tokio::join!(
        h.service.refresh_access_token(&account.id),
        h.service.remove_account(&account.id),
    );
    assert_eq!(refreshed.unwrap(), "access-2");
    removed.unwrap();
    assert_eq!(
        h.secrets.get(&account.id).unwrap(),
        None,
        "no rotated secrets left"
    );
    assert!(lock(&h.service.tokens).is_empty());
    assert!(lock(&h.service.refreshing).is_empty());
}

#[tokio::test]
async fn a_refresh_for_an_unknown_account_keeps_no_gate() {
    let h = harness().await;
    let error = h.service.access_token("missing").await.unwrap_err();
    assert_eq!(error.code(), "not_found");
    assert!(lock(&h.service.refreshing).is_empty());
}

#[tokio::test]
async fn remove_account_survives_failed_revoke() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    Mock::given(path("/revoke"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&h.server)
        .await;
    h.service.remove_account(&account.id).await.unwrap();
    assert!(h.service.list_accounts().await.unwrap().is_empty());
}

/// A signed-in account whose revoke Google will accept, ready to be removed.
async fn removable_account() -> (Harness, AccountInfo) {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    Mock::given(path("/revoke"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&h.server)
        .await;
    (h, account)
}

#[tokio::test]
async fn remove_account_forgets_inbox_tabs() {
    let (h, account) = removable_account().await;
    let pool = &h.db.pool;
    crate::db::settings::set_inbox_tabs(pool, &account.id, &["CATEGORY_SOCIAL".to_owned()])
        .await
        .unwrap();
    let key = format!("inbox_tabs.{}", account.id);
    let stored = || async {
        sqlx::query_scalar::<_, String>("SELECT value FROM app_settings WHERE key = ?")
            .bind(&key)
            .fetch_optional(pool)
            .await
            .unwrap()
    };
    assert!(stored().await.is_some());

    h.service.remove_account(&account.id).await.unwrap();
    assert_eq!(stored().await, None);
}

#[tokio::test]
async fn remove_account_forgets_resync_position_and_assistant_activity() {
    let (h, account) = removable_account().await;
    let pool = &h.db.pool;
    crate::db::settings::advance_resync(pool, &account.id, "m1", 1)
        .await
        .unwrap();
    for arguments in [
        r#"{"account":"me@example.com","query":"secret"}"#.to_owned(),
        format!(r#"{{"account":"{}"}}"#, account.id),
        r#"{"account":"keep@example.com"}"#.to_owned(),
    ] {
        crate::db::assistant::add_activity(
            pool,
            &crate::db::assistant::NewActivity {
                client_id: "c",
                client_name: "Claude",
                tool: "search_mail",
                summary: "",
                arguments: &arguments,
                result: None,
                error: None,
                at: 1,
            },
        )
        .await
        .unwrap();
    }

    h.service.remove_account(&account.id).await.unwrap();
    assert_eq!(
        crate::db::settings::resync_position(pool, &account.id)
            .await
            .unwrap(),
        None
    );
    let left = crate::db::assistant::list_activity(pool, 10).await.unwrap();
    assert_eq!(left.len(), 1);
    assert!(left[0].arguments.contains("keep@example.com"));
}

#[tokio::test]
async fn remove_account_deletes_nothing_when_one_delete_fails() {
    let (h, account) = removable_account().await;
    let pool = &h.db.pool;
    crate::db::settings::advance_resync(pool, &account.id, "m1", 1)
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER block_activity_delete BEFORE DELETE ON assistant_activity
             BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    )
    .execute(pool)
    .await
    .unwrap();
    crate::db::assistant::add_activity(
        pool,
        &crate::db::assistant::NewActivity {
            client_id: "c",
            client_name: "Claude",
            tool: "search_mail",
            summary: "",
            arguments: r#"{"account":"me@example.com"}"#,
            result: None,
            error: None,
            at: 1,
        },
    )
    .await
    .unwrap();

    assert!(h.service.remove_account(&account.id).await.is_err());
    assert!(
        h.service.list_accounts().await.unwrap().len() == 1,
        "the account row is still there"
    );
    assert_eq!(
        crate::db::settings::resync_position(pool, &account.id)
            .await
            .unwrap(),
        Some("m1".to_owned())
    );
}

#[tokio::test]
async fn refresh_rotates_tokens_and_reports_dead_sign_in() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    h.server.reset().await;
    Mock::given(path("/token"))
        .and(body_string_contains("refresh_token=refresh-1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "access_token": "access-2", "expires_in": 30, "refresh_token": "refresh-2"
        })))
        .expect(1)
        .mount(&h.server)
        .await;
    assert_eq!(
        h.service.refresh_access_token(&account.id).await.unwrap(),
        "access-2"
    );
    assert_eq!(
        h.secrets.get(&account.id).unwrap().unwrap().refresh_token,
        "refresh-2"
    );

    // 30 s lifetime is inside the expiry margin, so the next call refreshes again.
    h.server.reset().await;
    Mock::given(path("/token"))
        .respond_with(
            ResponseTemplate::new(400).set_body_json(serde_json::json!({"error": "invalid_grant"})),
        )
        .mount(&h.server)
        .await;
    let error = h.service.access_token(&account.id).await.unwrap_err();
    assert_eq!(error.code(), "invalid_grant");
    assert!(error.to_string().contains("Sign in again"));
}

#[tokio::test]
async fn simultaneous_refreshes_share_one_exchange() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    h.server.reset().await;
    slow_rotation().expect(1).mount(&h.server).await;
    // Two requests got a 401 with the same token, then a third 401 came back late.
    let (a, b) = tokio::join!(
        h.service.refresh_after(&account.id, Some("access-1")),
        h.service.refresh_after(&account.id, Some("access-1"))
    );
    assert_eq!(
        (a.unwrap(), b.unwrap()),
        ("access-2".into(), "access-2".into())
    );
    assert_eq!(
        h.service
            .refresh_after(&account.id, Some("access-1"))
            .await
            .unwrap(),
        "access-2"
    );
    h.server.verify().await;
    // And two found none cached (at launch): one exchange, with the rotated token.
    lock(&h.service.tokens).remove(&account.id);
    h.server.reset().await;
    Mock::given(path("/token"))
        .and(body_string_contains("refresh_token=refresh-2"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({
                    "access_token": "access-3", "expires_in": 3600, "refresh_token": "refresh-3"
                }))
                .set_delay(Duration::from_millis(200)),
        )
        .expect(1)
        .mount(&h.server)
        .await;
    let (a, b) = tokio::join!(
        h.service.access_token(&account.id),
        h.service.access_token(&account.id)
    );
    assert_eq!(
        (a.unwrap(), b.unwrap()),
        ("access-3".into(), "access-3".into())
    );
    h.server.verify().await;
    assert_eq!(
        h.secrets.get(&account.id).unwrap().unwrap().refresh_token,
        "refresh-3"
    );
}

#[tokio::test]
async fn account_tokens_feed_the_gmail_client() {
    use crate::gmail::TokenProvider;
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    let tokens = AccountTokens::new(Arc::new(h.service), account.id);

    assert_eq!(tokens.access_token().await.unwrap(), "access-1");

    h.server.reset().await;
    Mock::given(path("/token"))
        .respond_with(
            ResponseTemplate::new(400).set_body_json(serde_json::json!({"error": "invalid_grant"})),
        )
        .mount(&h.server)
        .await;
    let error = tokens.refresh_access_token("access-1").await.unwrap_err();
    assert!(
        matches!(error, crate::gmail::GmailError::SignedOut(ref m) if m.contains("Sign in again")),
        "{error:?}"
    );
    assert_eq!(error.code(), "signed_out");
}

#[tokio::test]
async fn reconnect_keeps_the_account_and_preselects_its_address() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    mock_google(&h.server, "Me@Example.com", "refresh-2").await;
    let start = h
        .service
        .begin_sign_in(ClientChoice::Reconnect {
            account_id: account.id.clone(),
        })
        .await
        .unwrap();
    let q: HashMap<_, _> = Url::parse(&start.auth_url)
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect();
    assert_eq!(q["login_hint"], "me@example.com");
    assert_eq!(q["client_id"], CLIENT_A);
    approve(&start, "code-2").await;
    let again = h.service.complete_sign_in(&start.flow_id).await.unwrap();

    assert_eq!(again.id, account.id);
    assert_eq!(h.service.list_accounts().await.unwrap().len(), 1);
    assert_eq!(
        h.secrets.get(&account.id).unwrap().unwrap().refresh_token,
        "refresh-2"
    );
}

#[tokio::test]
async fn reconnect_as_another_address_saves_nothing() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    mock_google(&h.server, "other@example.com", "refresh-2").await;
    // The stranger isn't connected, so the grant just issued to them is revoked.
    Mock::given(method("POST"))
        .and(path("/revoke"))
        .and(body_string_contains("token=refresh-2"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&h.server)
        .await;
    let error = sign_in(
        &h,
        ClientChoice::Reconnect {
            account_id: account.id.clone(),
        },
    )
    .await
    .unwrap_err();

    assert_eq!(error.code(), "wrong_account");
    assert!(error.to_string().contains("me@example.com"), "{error}");
    assert_eq!(
        h.service.list_accounts().await.unwrap(),
        vec![account.clone()]
    );
    assert_eq!(
        h.secrets.get(&account.id).unwrap().unwrap().refresh_token,
        "refresh-1"
    );
}

#[tokio::test]
async fn wrong_account_that_is_already_connected_keeps_its_grant() {
    let h = harness().await;
    mock_google(&h.server, "one@example.com", "refresh-1").await;
    let one = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    mock_google(&h.server, "two@example.com", "refresh-2").await;
    let _two = sign_in(
        &h,
        ClientChoice::SameAs {
            account_id: one.id.clone(),
        },
    )
    .await
    .unwrap();

    // Reconnecting `one` but signing in as `two`: revoking would sign `two` out.
    Mock::given(path("/revoke"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&h.server)
        .await;
    let error = sign_in(
        &h,
        ClientChoice::Reconnect {
            account_id: one.id.clone(),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "wrong_account");
    h.server.verify().await;
}

#[tokio::test]
async fn missing_scope_revokes_only_a_grant_nobody_connected_uses() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    let thin = token_body(
        Some("thin-refresh"),
        "https://www.googleapis.com/auth/userinfo.email",
    );
    let mock_thin = |email: &'static str| {
        let thin = thin.clone();
        let server = &h.server;
        async move {
            mock_google(server, email, "unused").await;
            server.reset().await;
            Mock::given(path("/token"))
                .respond_with(ResponseTemplate::new(200).set_body_json(thin))
                .mount(server)
                .await;
            Mock::given(path("/userinfo"))
                .respond_with(
                    ResponseTemplate::new(200).set_body_json(serde_json::json!({"email": email})),
                )
                .mount(server)
                .await;
        }
    };

    // Re-auth of a connected account: its grant is shared, so it is left alone.
    mock_thin("me@example.com").await;
    Mock::given(path("/revoke"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&h.server)
        .await;
    let error = sign_in(
        &h,
        ClientChoice::Reconnect {
            account_id: account.id.clone(),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "missing_scope");
    h.server.verify().await;

    // A new user who withheld the scope: the grant just issued is revoked.
    mock_thin("new@example.com").await;
    Mock::given(path("/revoke"))
        .and(body_string_contains("token=thin-refresh"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&h.server)
        .await;
    let error = sign_in(&h, new_client(CLIENT_A)).await.unwrap_err();
    assert_eq!(error.code(), "missing_scope");
    h.server.verify().await;
}

#[tokio::test]
async fn calendar_consent_requires_the_same_account() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();

    let start = h
        .service
        .begin_sign_in(ClientChoice::Calendar {
            account_id: account.id.clone(),
        })
        .await
        .unwrap();
    let q: HashMap<_, _> = Url::parse(&start.auth_url)
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect();
    assert_eq!(q["login_hint"], "me@example.com");
    assert!(q["scope"].split(' ').any(|s| s == auth::CALENDAR_SCOPE));
    h.service.cancel_sign_in(&start.flow_id);

    mock_google(&h.server, "other@example.com", "refresh-2").await;
    let error = sign_in(
        &h,
        ClientChoice::Calendar {
            account_id: account.id.clone(),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "wrong_account");
    assert_eq!(
        h.secrets.get(&account.id).unwrap().unwrap().refresh_token,
        "refresh-1"
    );
}

#[tokio::test]
async fn missing_keychain_entry_asks_to_sign_in_again() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    h.secrets.delete(&account.id).unwrap();
    let error = h
        .service
        .refresh_access_token(&account.id)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "no_saved_sign_in");
}

#[tokio::test]
async fn optional_drive_and_contact_consent_keep_identity_and_scopes_separate() {
    let h = harness().await;
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let account = sign_in(&h, new_client(CLIENT_A)).await.unwrap();
    for (choice, expected, absent) in [
        (
            ClientChoice::Drive {
                account_id: account.id.clone(),
            },
            auth::DRIVE_SCOPES[0],
            auth::CONTACT_WRITE_SCOPES[0],
        ),
        (
            ClientChoice::Contacts {
                account_id: account.id.clone(),
            },
            auth::CONTACT_WRITE_SCOPES[0],
            auth::DRIVE_SCOPES[0],
        ),
        (
            ClientChoice::Availability {
                account_id: account.id.clone(),
            },
            auth::FREEBUSY_SCOPES[0],
            // Never the broader calendar scopes: availability is its own consent.
            auth::CALENDAR_SCOPE,
        ),
        (
            ClientChoice::CalendarColors {
                account_id: account.id.clone(),
            },
            auth::CALENDAR_LIST_SCOPES[0],
            auth::CALENDAR_SCOPE,
        ),
    ] {
        let start = h.service.begin_sign_in(choice).await.unwrap();
        let q: HashMap<_, _> = Url::parse(&start.auth_url)
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect();
        assert_eq!(q["login_hint"], account.email);
        assert_eq!(q["include_granted_scopes"], "true");
        assert!(q["scope"].split(' ').any(|s| s == expected));
        assert!(!q["scope"].split(' ').any(|s| s == absent));
        assert!(!q["scope"]
            .split(' ')
            .any(|s| s == "https://www.googleapis.com/auth/drive"));
        h.service.cancel_sign_in(&start.flow_id);
    }
    mock_google(&h.server, "other@example.com", "refresh-2").await;
    let error = sign_in(
        &h,
        ClientChoice::Drive {
            account_id: account.id.clone(),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "wrong_account");
    assert_eq!(
        h.secrets.get(&account.id).unwrap().unwrap().refresh_token,
        "refresh-1"
    );
}

struct BrokenStore;
impl SecretStore for BrokenStore {
    fn put(&self, _: &str, _: &AccountSecrets) -> Result<(), SecretsError> {
        Err(SecretsError::Unavailable(keyring::Error::NoStorageAccess(
            Box::new(std::io::Error::other("locked")),
        )))
    }
    fn get(&self, _: &str) -> Result<Option<AccountSecrets>, SecretsError> {
        Err(SecretsError::Corrupt)
    }
    fn delete(&self, _: &str) -> Result<(), SecretsError> {
        Err(SecretsError::Other("nope".into()))
    }
}

#[tokio::test]
async fn keychain_failure_aborts_sign_in_without_saving() {
    let mut h = harness().await;
    h.service.secrets = Arc::new(BrokenStore);
    mock_google(&h.server, "me@example.com", "refresh-1").await;
    let error = sign_in(&h, new_client(CLIENT_A)).await.unwrap_err();
    assert_eq!(error.code(), "keychain_unavailable");
    assert!(h.service.list_accounts().await.unwrap().is_empty());
}

#[test]
fn client_choice_deserializes_from_frontend_shape() {
    let new: ClientChoice = serde_json::from_value(serde_json::json!({
        "kind": "new", "clientId": "x", "clientSecret": "y"
    }))
    .unwrap();
    assert!(matches!(new, ClientChoice::New { .. }));
    let same: ClientChoice =
        serde_json::from_value(serde_json::json!({"kind": "sameAs", "accountId": "a"})).unwrap();
    assert!(matches!(same, ClientChoice::SameAs { account_id } if account_id == "a"));
    let reconnect: ClientChoice =
        serde_json::from_value(serde_json::json!({"kind": "reconnect", "accountId": "a"})).unwrap();
    assert!(matches!(reconnect, ClientChoice::Reconnect { account_id } if account_id == "a"));
    let calendar: ClientChoice =
        serde_json::from_value(serde_json::json!({"kind": "calendar", "accountId": "a"})).unwrap();
    assert!(matches!(calendar, ClientChoice::Calendar { account_id } if account_id == "a"));
    let availability: ClientChoice =
        serde_json::from_value(serde_json::json!({"kind": "availability", "accountId": "a"}))
            .unwrap();
    assert!(matches!(availability, ClientChoice::Availability { account_id } if account_id == "a"));
}

#[test]
fn unreachable_token_refresh_is_offline_not_auth() {
    let error = token_error(AccountError::OAuth(OAuthError::Network("dns".into())));
    assert!(
        matches!(error, crate::gmail::GmailError::Offline(_)),
        "{error:?}"
    );
}

#[test]
fn a_token_service_outage_is_a_wait_not_a_sign_in_problem() {
    let error = token_error(AccountError::OAuth(OAuthError::Unavailable(503)));
    assert_eq!(error.code(), "rate_limit");
}

#[test]
fn unreadable_keychain_is_a_wait_not_a_sign_in_problem() {
    let error = token_error(AccountError::Secrets(SecretsError::Locked(
        keyring::Error::NoEntry,
    )));
    assert!(
        matches!(error, crate::gmail::GmailError::KeychainLocked(_)),
        "{error:?}"
    );
    assert_eq!(error.code(), "keychain_locked");
}

#[test]
fn error_codes_are_stable() {
    assert_eq!(
        AccountError::Secrets(SecretsError::Locked(keyring::Error::NoEntry)).code(),
        "keychain_locked"
    );
    assert_eq!(
        AccountError::Secrets(SecretsError::Corrupt).code(),
        "keychain_corrupt"
    );
    assert_eq!(
        AccountError::Secrets(SecretsError::Other("x".into())).code(),
        "keychain_error"
    );
    assert_eq!(
        AccountError::from(anyhow::anyhow!("boom")).code(),
        "internal"
    );
}
