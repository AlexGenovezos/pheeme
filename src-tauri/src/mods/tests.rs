use super::*;
use std::{collections::HashMap, time::Instant};

#[derive(Default)]
struct MemoryKeychain(Mutex<HashMap<String, String>>);
impl Keychain for MemoryKeychain {
    fn read(&self, name: &str) -> keyring::Result<Option<String>> {
        Ok(self.0.lock().unwrap().get(name).cloned())
    }
    fn write(&self, name: &str, value: &str) -> keyring::Result<()> {
        self.0.lock().unwrap().insert(name.into(), value.into());
        Ok(())
    }
    fn delete(&self, name: &str) -> keyring::Result<()> {
        self.0.lock().unwrap().remove(name);
        Ok(())
    }
}

async fn service(root: &Path) -> Arc<ModService> {
    ModService::open(
        root.to_path_buf(),
        Arc::new(MemoryKeychain::default()),
        Arc::new(FakeMailBridge::default()),
        false,
        Arc::new(|| {}),
        Arc::new(|_| Ok(())),
    )
    .await
    .unwrap()
}

fn counter(folder: &Path, id: &str) {
    fs::create_dir_all(folder).unwrap();
    let mut manifest: Value =
        serde_json::from_str(include_str!("../../../examples/mods/counter/manifest.json")).unwrap();
    manifest["id"] = json!(id);
    fs::write(folder.join("manifest.json"), manifest.to_string()).unwrap();
    fs::write(
        folder.join("main.js"),
        include_str!("../../../examples/mods/counter/main.js"),
    )
    .unwrap();
}

async fn wait_for(service: &ModService, predicate: impl Fn(&Snapshot) -> bool) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if predicate(&service.snapshot()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("mod state did not settle");
}

#[tokio::test]
async fn real_package_actions_storage_restart_disable_and_remove() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "example.counter");
    let installed = root.path().join("installed");
    let mods = service(&installed).await;
    let prepared = mods.prepare(&source).unwrap();
    assert!(
        mods.snapshot().mods.is_empty(),
        "inspection must not execute code"
    );
    mods.install(&prepared.ticket).await.unwrap();
    wait_for(&mods, |s| s.mods[0].views.compact.len() == 2).await;
    mods.action("example.counter", "increment", Value::Null)
        .unwrap();
    wait_for(
        &mods,
        |s| matches!(&s.mods[0].views.compact[0], Block::Text {text} if text.ends_with(": 1")),
    )
    .await;
    mods.enable("example.counter", false).await.unwrap();
    assert!(mods
        .action("example.counter", "increment", Value::Null)
        .is_err());
    assert!(mods.snapshot().mods[0].views.compact.is_empty());
    mods.enable("example.counter", true).await.unwrap();
    wait_for(&mods, |s| {
        s.mods[0]
            .views
            .compact
            .first()
            .is_some_and(|b| matches!(b, Block::Text {text} if text.ends_with(": 1")))
    })
    .await;
    drop(mods);
    let mods = service(&installed).await;
    wait_for(&mods, |s| {
        s.mods[0]
            .views
            .panel
            .first()
            .is_some_and(|b| matches!(b, Block::Text {text} if text.ends_with(": 1")))
    })
    .await;
    mods.remove("example.counter", false).await.unwrap();
    assert!(mods.snapshot().mods.is_empty());
    assert!(!installed.join("data/example.counter.json").exists());
}

#[tokio::test]
async fn failed_update_restores_previous_package_and_safe_mode_never_runs_code() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "example.counter");
    let installed = root.path().join("installed");
    let mods = service(&installed).await;
    let first = mods.prepare(&source).unwrap();
    mods.install(&first.ticket).await.unwrap();
    fs::write(source.join("main.js"), "while (true) {}").unwrap();
    let update = mods.prepare(&source).unwrap();
    assert!(update.replacing);
    let start = Instant::now();
    assert!(mods.install(&update.ticket).await.is_err());
    assert!(start.elapsed() < Duration::from_secs(3));
    wait_for(&mods, |s| {
        s.mods[0].running && !s.mods[0].views.panel.is_empty()
    })
    .await;
    assert!(mods.snapshot().mods[0].error.is_some());
    drop(mods);
    let safe = ModService::open(
        installed,
        Arc::new(MemoryKeychain::default()),
        Arc::new(FakeMailBridge::default()),
        true,
        Arc::new(|| {}),
        Arc::new(|_| panic!("safe mode opened browser")),
    )
    .await
    .unwrap();
    assert!(safe.snapshot().safe_mode);
    assert!(!safe.snapshot().mods[0].running);
    assert!(safe.enable("example.counter", true).await.is_err());
    safe.enable("example.counter", false).await.unwrap();
    let installed = safe.root.clone();
    drop(safe);
    let normal = service(&installed).await;
    assert!(!normal.snapshot().mods[0].enabled);
    assert!(!normal.snapshot().mods[0].running);
}

#[tokio::test]
async fn asynchronous_startup_failure_rolls_back_before_update_returns() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "example.counter");
    let mods = service(&root.path().join("installed")).await;
    let first = mods.prepare(&source).unwrap();
    mods.install(&first.ticket).await.unwrap();
    let old_directory = mods.state.lock().unwrap().records["example.counter"]
        .directory
        .clone();
    let mut manifest: Value =
        serde_json::from_str(&fs::read_to_string(source.join("manifest.json")).unwrap()).unwrap();
    manifest["version"] = json!("2.0.0");
    fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
    fs::write(source.join("main.js"), "(async () => { await pheeme.storage.get('count'); throw new Error('async startup failed'); })();").unwrap();
    let update = mods.prepare(&source).unwrap();
    assert!(mods.install(&update.ticket).await.is_err());
    assert_eq!(mods.snapshot().mods[0].manifest.version, "1.0.0");
    assert!(mods.snapshot().mods[0].running);
    assert!(mods.root.join("packages").join(old_directory).exists());
}

#[tokio::test]
async fn runtime_has_no_ambient_capabilities_and_interrupts_adversarial_scripts() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "sandbox.test");
    let mods = service(&root.path().join("installed")).await;
    fs::write(source.join("main.js"), r#"
      for (const name of ["window", "document", "fetch", "XMLHttpRequest", "WebSocket", "process", "require", "std", "os", "__TAURI_INTERNALS__", "__host"]) {
        if (typeof globalThis[name] !== "undefined") throw new Error("ambient capability: " + name);
      }
      pheeme.render("panel", [{ type: "text", text: "isolated" }]);
    "#).unwrap();
    let prepared = mods.prepare(&source).unwrap();
    mods.install(&prepared.ticket).await.unwrap();
    wait_for(&mods, |s| !s.mods[0].views.panel.is_empty()).await;
    for script in [
        "while(true) {}",
        "function again() { Promise.resolve().then(again); } again();",
        "const a = []; while(true) a.push(new Uint8Array(1024 * 1024));",
        "throw new Error('failure')",
        "for(let i=0;i<1000;i++) pheeme.render('panel', []);",
    ] {
        fs::write(source.join("main.js"), script).unwrap();
        let prepared = mods.prepare(&source).unwrap();
        let start = Instant::now();
        assert!(
            mods.install(&prepared.ticket).await.is_err(),
            "script should fail: {script}"
        );
        assert!(start.elapsed() < Duration::from_secs(3));
    }
}

#[tokio::test]
async fn session_identity_storage_isolation_and_disable_cancel_late_work() {
    let root = tempfile::tempdir().unwrap();
    let mods = service(&root.path().join("installed")).await;
    for id in ["one", "two"] {
        let source = root.path().join(id);
        counter(&source, id);
        let prepared = mods.prepare(&source).unwrap();
        mods.install(&prepared.ticket).await.unwrap();
    }
    wait_for(&mods, |s| s.mods.iter().all(|m| !m.views.panel.is_empty())).await;
    let generation = mods.state.lock().unwrap().sessions["one"]
        .generation
        .clone();
    let call = |method: &str, args| runtime::Call {
        id: 1,
        method: method.into(),
        args,
    };
    mods.handle(
        "one",
        &generation,
        call("storage.set", json!({"key":"private", "value":"one"})),
    )
    .await
    .unwrap();
    let two_generation = mods.state.lock().unwrap().sessions["two"]
        .generation
        .clone();
    assert!(mods
        .handle(
            "two",
            &two_generation,
            call("storage.get", json!({"key":"private"}))
        )
        .await
        .unwrap()
        .is_null());
    assert!(mods
        .handle(
            "one",
            &generation,
            call("storage.set", json!({"key":"../two", "value":"bad"}))
        )
        .await
        .is_err());
    mods.enable("one", false).await.unwrap();
    assert!(mods
        .handle(
            "one",
            &generation,
            call("storage.set", json!({"key":"private", "value":"late"}))
        )
        .await
        .is_err());
    assert!(!mods.snapshot().mods[0].running);
    assert!(mods.snapshot().mods[1].running);
}

#[test]
fn validation_rejects_escaping_paths_unknown_permissions_and_limits() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "example.counter");
    for entry in ["../main.js", "/main.js", "dir/../../main.js", "C:\\main.js"] {
        let mut manifest: Value =
            serde_json::from_str(&fs::read_to_string(source.join("manifest.json")).unwrap())
                .unwrap();
        manifest["entry"] = json!(entry);
        fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
        let target = root.path().join(uuid::Uuid::new_v4().to_string());
        assert!(package::stage(&source, &target).is_err());
    }
    counter(&source, "example.counter");
    fs::write(
        source.join("large.bin"),
        vec![0; package::MAX_PACKAGE as usize + 1],
    )
    .unwrap();
    assert!(package::stage(&source, &root.path().join("oversized")).is_err());
    let mut manifest: Value =
        serde_json::from_str(include_str!("../../../examples/mods/counter/manifest.json")).unwrap();
    manifest["permissions"]["filesystem"] = json!(true);
    assert!(serde_json::from_value::<Manifest>(manifest).is_err());
    assert!(!schema::valid_header_name(""));
    assert!(!schema::valid_header_value("a\r\nX-Other: b", 100));
    assert!(validate_blocks(&vec![Block::Text { text: "a".into() }; 5], true, 1).is_err());
}

#[cfg(unix)]
#[test]
fn package_rejects_symlinks() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "example.counter");
    std::os::unix::fs::symlink("/etc/passwd", source.join("secret")).unwrap();
    assert!(package::stage(&source, &root.path().join("copy")).is_err());
}

#[cfg(unix)]
#[test]
fn reading_a_package_file_refuses_a_symlink() {
    // Staging checks each entry's type before reading it; a symlink swapped in between is
    // refused by the open itself.
    let root = tempfile::tempdir().unwrap();
    let real = root.path().join("real.js");
    fs::write(&real, "ok").unwrap();
    let link = root.path().join("main.js");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    assert_eq!(package::read_limited(&real, 10).unwrap(), b"ok");
    assert!(package::read_limited(&link, 10).is_err());
}

#[tokio::test]
async fn declared_origins_do_not_grant_local_network_access() {
    let mut manifest: Manifest =
        serde_json::from_str(include_str!("../../../examples/mods/spotify/manifest.json")).unwrap();
    manifest.validate().unwrap();
    let request = |url: &str, connection: Option<&str>| network::Request {
        url: url.into(),
        method: "GET".into(),
        body: None,
        content_type: None,
        connection: connection.map(str::to_owned),
        secret: None,
        timeout_ms: None,
    };
    assert!(network::allowed(
        &manifest,
        &request("https://api.spotify.com/v1/me", Some("spotify"))
    )
    .is_ok());
    for url in [
        "https://api.spotify.com.evil.test/v1",
        "http://api.spotify.com/v1",
        "https://evil.test/v1",
        "https://api.spotify.com@evil.test/v1",
    ] {
        assert!(network::allowed(&manifest, &request(url, Some("spotify"))).is_err());
    }
    assert!(network::allowed(&manifest, &request("https://api.spotify.com/v1/me", None)).is_err());
    manifest
        .permissions
        .network
        .push("https://127.0.0.1".into());
    let url = network::allowed(&manifest, &request("https://127.0.0.1", None)).unwrap();
    assert!(network::client(&url).await.is_err());
}

#[test]
fn tokens_are_namespaced_and_disconnect_preserves_other_connections() {
    let store = MemoryKeychain::default();
    let tokens = oauth::Tokens {
        access_token: "access-secret".into(),
        refresh_token: Some("refresh-secret".into()),
        expires_at: i64::MAX,
        client_id: "client".into(),
    };
    oauth::commit(&store, "one", "spotify", &tokens).unwrap();
    oauth::commit(&store, "two", "spotify", &tokens).unwrap();
    assert!(oauth::read(&store, "one", "other").unwrap().is_none());
    oauth::disconnect(&store, "one", "spotify").unwrap();
    assert!(oauth::read(&store, "one", "spotify").unwrap().is_none());
    assert!(oauth::read(&store, "two", "spotify").unwrap().is_some());
}

#[tokio::test]
async fn disable_cancels_browser_login_and_no_credential_is_saved() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "login.test");
    let mut manifest: Value =
        serde_json::from_str(&fs::read_to_string(source.join("manifest.json")).unwrap()).unwrap();
    manifest["permissions"]["connections"] = json!([{
        "id":"test", "name":"Test", "authorizationUrl":"https://8.8.8.8/authorize", "tokenUrl":"https://8.8.8.8/token", "scopes":["read"], "apiOrigins":["https://8.8.8.8"]
    }]);
    fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
    let (opened, mut browser) = tokio::sync::mpsc::unbounded_channel();
    let keychain = Arc::new(MemoryKeychain::default());
    let mods = ModService::open(
        root.path().join("installed"),
        keychain.clone(),
        Arc::new(FakeMailBridge::default()),
        false,
        Arc::new(|| {}),
        Arc::new(move |url| {
            opened.send(url.to_owned()).unwrap();
            Ok(())
        }),
    )
    .await
    .unwrap();
    let prepared = mods.prepare(&source).unwrap();
    mods.install(&prepared.ticket).await.unwrap();
    let service = mods.clone();
    let login = tokio::spawn(async move { service.connect("login.test", "test", "client").await });
    let url = tokio::time::timeout(Duration::from_secs(3), browser.recv())
        .await
        .unwrap()
        .unwrap();
    let url = reqwest::Url::parse(&url).unwrap();
    assert!(url
        .query_pairs()
        .any(|(key, value)| key == "code_challenge_method" && value == "S256"));
    assert!(url
        .query_pairs()
        .any(|(key, value)| key == "state" && value.len() >= 32));
    mods.enable("login.test", false).await.unwrap();
    assert!(login.await.unwrap().is_err());
    assert!(keychain.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_failed_upgrade_keeps_the_old_versions_credentials() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "login.test");
    let connection = |origin: &str| {
        json!([{
            "id":"test", "name":"Test", "authorizationUrl":"https://8.8.8.8/authorize", "tokenUrl":"https://8.8.8.8/token", "scopes":["read"], "apiOrigins":[origin]
        }])
    };
    let write_manifest = |origin: &str| {
        let mut manifest: Value =
            serde_json::from_str(&fs::read_to_string(source.join("manifest.json")).unwrap())
                .unwrap();
        manifest["permissions"]["connections"] = connection(origin);
        fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
    };
    write_manifest("https://8.8.8.8");
    let keychain = Arc::new(MemoryKeychain::default());
    let installed = root.path().join("installed");
    let mods = ModService::open(
        installed.clone(),
        keychain.clone(),
        Arc::new(FakeMailBridge::default()),
        false,
        Arc::new(|| {}),
        Arc::new(|_| Ok(())),
    )
    .await
    .unwrap();
    mods.install(&mods.prepare(&source).unwrap().ticket)
        .await
        .unwrap();
    let tokens = oauth::Tokens {
        access_token: "access-secret".into(),
        refresh_token: None,
        expires_at: i64::MAX,
        client_id: "client".into(),
    };
    oauth::commit(keychain.as_ref(), "login.test", "test", &tokens).unwrap();

    // The new version sends the connection elsewhere; its package vanishes before it is moved.
    write_manifest("https://1.1.1.1");
    let update = mods.prepare(&source).unwrap();
    fs::remove_dir_all(installed.join("staging").join(&update.ticket)).unwrap();
    assert!(mods.install(&update.ticket).await.is_err());
    assert!(oauth::read(keychain.as_ref(), "login.test", "test")
        .unwrap()
        .is_some());

    // The new version is saved but can't start: the old one comes back with its credentials.
    let main = fs::read_to_string(source.join("main.js")).unwrap();
    fs::write(source.join("main.js"), "while (true) {}").unwrap();
    assert!(mods
        .install(&mods.prepare(&source).unwrap().ticket)
        .await
        .is_err());
    assert!(oauth::read(keychain.as_ref(), "login.test", "test")
        .unwrap()
        .is_some());
    fs::write(source.join("main.js"), main).unwrap();

    // Once an upgrade goes through, the old provider's credentials are gone.
    mods.install(&mods.prepare(&source).unwrap().ticket)
        .await
        .unwrap();
    assert!(oauth::read(keychain.as_ref(), "login.test", "test")
        .unwrap()
        .is_none());
}

/// Deletes fail for names containing `refuse`.
struct RefusingKeychain {
    inner: MemoryKeychain,
    refuse: &'static str,
}
impl Keychain for RefusingKeychain {
    fn read(&self, name: &str) -> keyring::Result<Option<String>> {
        self.inner.read(name)
    }
    fn write(&self, name: &str, value: &str) -> keyring::Result<()> {
        self.inner.write(name, value)
    }
    fn delete(&self, name: &str) -> keyring::Result<()> {
        if name.contains(self.refuse) {
            return Err(keyring::Error::NoEntry);
        }
        self.inner.delete(name)
    }
}

#[tokio::test]
async fn a_credential_that_cannot_be_deleted_rolls_the_upgrade_back_whole() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "login.test");
    let write_manifest = |origin: &str| {
        let mut manifest: Value =
            serde_json::from_str(&fs::read_to_string(source.join("manifest.json")).unwrap())
                .unwrap();
        manifest["permissions"]["connections"] = json!(["first", "second"].map(|id| json!({
            "id": id, "name": id, "authorizationUrl":"https://8.8.8.8/authorize", "tokenUrl":"https://8.8.8.8/token", "scopes":["read"], "apiOrigins":[origin]
        })));
        fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
    };
    write_manifest("https://8.8.8.8");
    let keychain = Arc::new(RefusingKeychain {
        inner: MemoryKeychain::default(),
        refuse: ":second",
    });
    let mods = ModService::open(
        root.path().join("installed"),
        keychain.clone(),
        Arc::new(FakeMailBridge::default()),
        false,
        Arc::new(|| {}),
        Arc::new(|_| Ok(())),
    )
    .await
    .unwrap();
    mods.install(&mods.prepare(&source).unwrap().ticket)
        .await
        .unwrap();
    let tokens = oauth::Tokens {
        access_token: "access-secret".into(),
        refresh_token: None,
        expires_at: i64::MAX,
        client_id: "client".into(),
    };
    for connection in ["first", "second"] {
        oauth::commit(keychain.as_ref(), "login.test", connection, &tokens).unwrap();
    }

    write_manifest("https://1.1.1.1");
    assert!(mods
        .install(&mods.prepare(&source).unwrap().ticket)
        .await
        .is_err());
    for connection in ["first", "second"] {
        assert!(
            oauth::read(keychain.as_ref(), "login.test", connection)
                .unwrap()
                .is_some(),
            "{connection}"
        );
    }
    let snapshot = mods.snapshot();
    assert!(snapshot.mods[0].enabled);
    assert!(snapshot.mods[0].running);

    // Nor does a login that can't be deleted stop the mod it stays with.
    assert!(mods.disconnect("login.test", "second").await.is_err());
    assert!(mods.snapshot().mods[0].running);
    assert!(mods.remove("login.test", false).await.is_err());
    assert!(mods.snapshot().mods[0].running);
}

#[derive(Default)]
struct FakeMailBridge {
    drafts: Mutex<Vec<mail::CreateDraftArgs>>,
}

#[async_trait::async_trait]
impl mail::MailBridge for FakeMailBridge {
    async fn get_thread(
        &self,
        _caller: &crate::local_api::Caller,
        account: Option<&str>,
        thread_id: &str,
        _max_chars_per_message: Option<usize>,
    ) -> Result<Value, String> {
        Ok(json!({
            "thread": { "threadId": thread_id, "account": account, "subject": "Hello" },
            "messages": [{ "messageId": "m1", "body": "Hi there" }]
        }))
    }

    async fn search_mail(
        &self,
        _caller: &crate::local_api::Caller,
        args: mail::SearchMailArgs,
    ) -> Result<Value, String> {
        Ok(json!({
            "searched": "cached",
            "threads": [{ "threadId": "t-search", "subject": args.query }]
        }))
    }

    async fn create_draft(
        &self,
        _caller: &crate::local_api::Caller,
        args: mail::CreateDraftArgs,
    ) -> Result<Value, String> {
        self.drafts.lock().unwrap().push(args);
        Ok(json!({
            "account": "me@example.com",
            "draftId": "d1",
            "messageId": "m-draft",
            "threadId": "t1",
            "signed": false
        }))
    }
}

#[test]
fn api_v2_manifest_validates_secrets_mail_and_textarea_and_gates_v1() {
    let mut v1: Manifest =
        serde_json::from_str(include_str!("../../../examples/mods/counter/manifest.json")).unwrap();
    v1.permissions.mail.push(MailScope::ReadCurrent);
    assert!(v1.validate().is_err(), "v1 mods cannot request mail scopes");

    let v2: Manifest = serde_json::from_value(json!({
        "id": "example.ai",
        "name": "AI Assistant",
        "version": "1.0.0",
        "apiVersion": 2,
        "entry": "main.js",
        "permissions": {
            "mail": ["read.current", "draft.create"],
            "secrets": [{
                "id": "openai",
                "name": "OpenAI",
                "header": "Authorization",
                "prefix": "Bearer ",
                "apiOrigins": ["https://api.openai.com"],
                "headers": { "X-Client": "pheeme" }
            }]
        }
    }))
    .unwrap();
    v2.validate().unwrap();

    let textarea = Block::Textarea {
        id: "prompt".into(),
        label: "Prompt".into(),
        value: "Summarize this".into(),
        placeholder: Some("Ask AI...".into()),
        rows: Some(4),
        submit_label: Some("Run".into()),
    };
    assert!(validate_blocks(std::slice::from_ref(&textarea), false, 1).is_err());
    assert!(validate_blocks(std::slice::from_ref(&textarea), true, 2).is_err());
    assert!(validate_blocks(&[textarea], false, 2).is_ok());
}

#[tokio::test]
async fn api_v2_enforces_mail_scopes_and_keychain_secrets() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(
        source.join("manifest.json"),
        json!({
            "id": "example.ai",
            "name": "AI Helper",
            "version": "1.0.0",
            "apiVersion": 2,
            "entry": "main.js",
            "permissions": {
                "mail": ["read.current", "draft.create"],
                "secrets": [{
                    "id": "provider",
                    "name": "Provider Key",
                    "header": "x-api-key",
                    "apiOrigins": ["https://8.8.8.8"]
                }]
            }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        source.join("main.js"),
        r#"
        if (pheeme.apiVersion !== 2) throw new Error("expected apiVersion 2");
        pheeme.on("draft", async (body) => {
          // A call without its argument is refused, not fatal.
          await pheeme.http.request().then(() => { throw new Error("expected a refusal"); }, () => {});
          const current = await pheeme.mail.getCurrentThread();
          const created = await pheeme.mail.createDraft({
            subject: current ? "Re: " + current.thread.subject : "New",
            body: String(body),
          });
          await pheeme.render("panel", [
            { type: "text", text: "Draft: " + created.draftId },
            { type: "textarea", id: "draft", label: "Draft", value: String(body), rows: 4, submitLabel: "Save draft" }
          ]);
        });
        pheeme.render("panel", [
          { type: "textarea", id: "draft", label: "Draft", value: "", rows: 4, submitLabel: "Save draft" }
        ]);
        "#,
    )
    .unwrap();

    let keychain = Arc::new(MemoryKeychain::default());
    let mail = Arc::new(FakeMailBridge::default());
    let mods = ModService::open(
        root.path().join("installed"),
        keychain.clone(),
        mail.clone(),
        false,
        Arc::new(|| {}),
        Arc::new(|_| Ok(())),
    )
    .await
    .unwrap();
    mods.install(&mods.prepare(&source).unwrap().ticket)
        .await
        .unwrap();
    wait_for(&mods, |s| !s.mods[0].views.panel.is_empty()).await;

    // Keychain secret lifecycle
    assert!(!mods.secret_status("example.ai", "provider").unwrap());
    mods.set_secret("example.ai", "provider", "sk-test-123")
        .await
        .unwrap();
    assert!(mods.secret_status("example.ai", "provider").unwrap());

    let generation = mods.state.lock().unwrap().sessions["example.ai"]
        .generation
        .clone();

    // An invalid key is refused before anything changes: the saved key stays, the mod runs on.
    for bad in ["", "   ", "sk\ntest", &"k".repeat(2001)] {
        assert_eq!(
            mods.set_secret("example.ai", "provider", bad).await,
            Err("Enter a valid API key".into())
        );
    }
    assert_eq!(
        secrets::read(keychain.as_ref(), "example.ai", "provider").unwrap(),
        Some("sk-test-123".into())
    );
    assert_eq!(
        mods.state.lock().unwrap().sessions["example.ai"].generation,
        generation
    );

    // Scoped mail: current thread + createDraft work, search is rejected without read.search
    assert!(mods
        .handle(
            "example.ai",
            &generation,
            runtime::Call {
                id: 1,
                method: "mail.search".into(),
                args: json!({"query": "invoice"}),
            }
        )
        .await
        .is_err());

    mods.set_mail_context(Some(mail::CurrentThread {
        account_id: "acc-1".into(),
        thread_id: "t-42".into(),
    }));
    mods.action("example.ai", "draft", json!("Thanks for the update!"))
        .unwrap();
    wait_for(
        &mods,
        |s| matches!(&s.mods[0].views.panel[0], Block::Text { text } if text == "Draft: d1"),
    )
    .await;
    {
        let drafts = mail.drafts.lock().unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].subject.as_deref(), Some("Re: Hello"));
        assert_eq!(drafts[0].body, "Thanks for the update!");
    }

    mods.clear_secret("example.ai", "provider").await.unwrap();
    assert!(!mods.secret_status("example.ai", "provider").unwrap());

    // A compose button hands the mod the draft, so it needs read.current.
    let generation = mods.state.lock().unwrap().sessions["example.ai"]
        .generation
        .clone();
    let compose = |id| runtime::Call {
        id,
        method: "render".into(),
        args: json!({"surface": "compose", "blocks": [
            {"type": "button", "id": "polish", "label": "Polish", "disabled": false}
        ]}),
    };
    mods.handle("example.ai", &generation, compose(2))
        .await
        .unwrap();
    // A compose click's draft (an object) reaches only a compose button, never another control.
    assert!(mods
        .action("example.ai", "draft", json!({"currentText": "x"}))
        .is_err());
    mods.action("example.ai", "polish", json!({"currentText": "x"}))
        .unwrap();
    mods.state
        .lock()
        .unwrap()
        .records
        .get_mut("example.ai")
        .unwrap()
        .manifest
        .permissions
        .mail
        .retain(|s| *s != MailScope::ReadCurrent);
    assert!(mods
        .handle("example.ai", &generation, compose(3))
        .await
        .is_err());
}

#[tokio::test]
async fn example_ai_assistant_installs_renders_and_reacts_to_key_and_thread_changes() {
    let root = tempfile::tempdir().unwrap();
    let example = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/mods/ai-assistant");
    let keychain = Arc::new(MemoryKeychain::default());
    let mail = Arc::new(FakeMailBridge::default());
    let mods = ModService::open(
        root.path().join("installed"),
        keychain,
        mail,
        false,
        Arc::new(|| {}),
        Arc::new(|_| Ok(())),
    )
    .await
    .unwrap();

    let prepared = mods.prepare(&example).unwrap();
    assert_eq!(prepared.manifest.id, "example.ai-assistant");
    assert_eq!(prepared.manifest.api_version, 2);
    mods.install(&prepared.ticket).await.unwrap();

    wait_for(&mods, |s| {
        s.mods
            .first()
            .is_some_and(|m| m.running && !m.views.panel.is_empty() && !m.views.settings.is_empty())
    })
    .await;

    // Saving an OpenAI key restarts the mod and ensures Summarize and Compose actions are enabled.
    mods.set_secret("example.ai-assistant", "openai", "sk-example")
        .await
        .unwrap();
    wait_for(&mods, |s| {
        s.mods[0].views.panel.iter().any(|b| {
            matches!(
                b,
                Block::Button {
                    id,
                    disabled: false,
                    ..
                } if id == "summarize"
            )
        }) && s.mods[0].views.compose.iter().any(|b| {
            matches!(
                b,
                Block::Button {
                    id,
                    disabled: false,
                    ..
                } if id == "compose_draft"
            )
        })
    })
    .await;

    // compose.insert delivers text to the host listener when draft.create is granted.
    let inserted = Arc::new(Mutex::new(Vec::new()));
    let sink = inserted.clone();
    mods.on_compose_insert(Arc::new(move |mod_id, payload| {
        assert_eq!(mod_id, "example.ai-assistant");
        sink.lock().unwrap().push(payload);
    }));
    let generation = mods.state.lock().unwrap().sessions["example.ai-assistant"]
        .generation
        .clone();
    mods.handle(
        "example.ai-assistant",
        &generation,
        runtime::Call {
            id: 1,
            method: "compose.insert".into(),
            args: json!({"text": "Sounds great, Tuesday works!", "replace": true, "insertToken": "t1"}),
        },
    )
    .await
    .unwrap();
    {
        let items = inserted.lock().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "Sounds great, Tuesday works!");
        assert!(items[0].replace);
        assert_eq!(items[0].insert_token, "t1");
    }

    // Opening a conversation updates the mod status via mail.thread_changed.
    mods.set_mail_context(Some(mail::CurrentThread {
        account_id: "acc-1".into(),
        thread_id: "t-99".into(),
    }));
    wait_for(&mods, |s| {
        matches!(
            s.mods[0].views.panel.first(),
            Some(Block::Text { text }) if text.contains("Conversation open")
        )
    })
    .await;
}

#[test]
fn api_v2_local_network_validates_loopback_and_blocks_reserved_ports() {
    let mut v1: Manifest =
        serde_json::from_str(include_str!("../../../examples/mods/counter/manifest.json")).unwrap();
    v1.permissions
        .local_network
        .push("http://127.0.0.1:11434".into());
    assert!(v1.validate().is_err());

    let make = |origin: &str| -> Result<Manifest, String> {
        let m: Manifest = serde_json::from_value(json!({
            "id": "example.local",
            "name": "Local",
            "version": "1.0.0",
            "apiVersion": 2,
            "entry": "main.js",
            "permissions": { "localNetwork": [origin] }
        }))
        .unwrap();
        m.validate().map(|()| m)
    };

    let ollama = make("http://127.0.0.1:11434").unwrap();
    let port_80 = make("http://127.0.0.1:80").unwrap();
    for bad in [
        "http://127.0.0.1:43821",
        "http://127.0.0.1:43830",
        "http://localhost:43830",
        "http://192.168.1.5:11434",
        "http://127.0.0.1",
        "http://localhost/",
        "https://127.0.0.1:11434",
    ] {
        assert!(make(bad).is_err(), "expected {bad} to be rejected");
    }

    let req = |url: &str, secret: Option<&str>| network::Request {
        url: url.into(),
        method: "GET".into(),
        body: None,
        content_type: None,
        connection: None,
        secret: secret.map(str::to_owned),
        timeout_ms: None,
    };
    assert!(network::allowed(&ollama, &req("http://127.0.0.1:11434/api/tags", None)).is_ok());
    assert!(network::allowed(&ollama, &req("http://127.0.0.1:11435/api/tags", None)).is_err());
    assert!(network::allowed(&port_80, &req("http://127.0.0.1:80/status", None)).is_ok());
    assert!(network::allowed(&ollama, &req("http://127.0.0.1/api/tags", None)).is_err());
    assert!(network::allowed(&ollama, &req("http://127.0.0.1:11434/api/tags", Some("k"))).is_err());
}

#[tokio::test]
async fn report_counts_what_a_running_mod_cost_and_forgets_it_on_removal() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "example.counter");
    let mods = service(&root.path().join("installed")).await;
    let prepared = mods.prepare(&source).unwrap();
    mods.install(&prepared.ticket).await.unwrap();
    wait_for(&mods, |s| s.mods[0].views.compact.len() == 2).await;
    mods.action("example.counter", "increment", Value::Null)
        .unwrap();
    wait_for(
        &mods,
        |s| matches!(&s.mods[0].views.compact[0], Block::Text {text} if text.ends_with(": 1")),
    )
    .await;

    let report = mods.report();
    assert!(!report.safe_mode);
    let counter = &report.mods[0];
    assert_eq!(
        (counter.id.as_str(), counter.enabled, counter.running),
        ("example.counter", true, true)
    );
    let usage = &counter.usage;
    assert_eq!(usage.starts, 1);
    // Its first run and the action, at least.
    assert!(usage.messages >= 2, "{usage:?}");
    assert!(usage.renders >= 2, "{usage:?}");
    assert!(usage.storage_calls >= 1, "{usage:?}");
    assert_eq!((usage.http_requests, usage.stops), (0, 0));

    mods.enable("example.counter", false).await.unwrap();
    mods.enable("example.counter", true).await.unwrap();
    assert_eq!(
        mods.report().mods[0].usage.starts,
        2,
        "kept across restarts"
    );

    mods.remove("example.counter", false).await.unwrap();
    let prepared = mods.prepare(&source).unwrap();
    mods.install(&prepared.ticket).await.unwrap();
    assert_eq!(
        mods.report().mods[0].usage.starts,
        1,
        "a new install starts over"
    );
}

#[tokio::test]
async fn a_script_cut_off_at_its_limit_is_counted_once_with_its_time() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    counter(&source, "example.counter");
    fs::write(source.join("main.js"), "while (true) {}").unwrap();
    let mods = service(&root.path().join("installed")).await;
    let prepared = mods.prepare(&source).unwrap();
    assert!(mods.install(&prepared.ticket).await.is_err());
    assert!(mods.enable("example.counter", true).await.is_err());

    let usage = &mods.report().mods[0].usage;
    assert_eq!((usage.starts, usage.stops), (2, 2), "{usage:?}");
    assert_eq!(usage.messages, 2, "{usage:?}");
    // Cut off at 250 ms from just before the run.
    assert!(usage.slowest_message_ms >= 200, "{usage:?}");
}
