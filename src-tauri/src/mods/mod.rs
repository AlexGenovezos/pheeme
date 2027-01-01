pub mod mail;
pub mod network;
mod oauth;
mod package;
mod runtime;
pub mod schema;
mod secrets;
mod usage;

use crate::local_api;
use crate::lock::lock;
use crate::secrets::Keychain;
use runtime::{Event, Worker};
use schema::{
    ensure, validate_blocks, Block, MailScope, Manifest, Views, MAX_ACTION_JSON, MAX_JSON,
    MAX_TEXT_V2,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::sync::{watch, Mutex as AsyncMutex};
use usage::Usage;
pub use usage::UsageReport;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    manifest: Manifest,
    directory: String,
    enabled: bool,
    #[serde(default)]
    source: Option<String>,
}

struct Staged {
    manifest: Manifest,
    source: Option<String>,
}

struct Session {
    generation: String,
    worker: Worker,
    cancel: watch::Sender<bool>,
    views: Views,
}

#[derive(Default)]
struct State {
    records: BTreeMap<String, Record>,
    sessions: BTreeMap<String, Session>,
    staged: BTreeMap<String, Staged>,
    errors: BTreeMap<String, String>,
    current_thread: Option<mail::CurrentThread>,
    /// What each mod has cost since launch, kept across its restarts (not its removal).
    usage: BTreeMap<String, Arc<Usage>>,
}

#[derive(Default)]
struct TakenCredentials {
    connections: Vec<(String, oauth::Tokens)>,
    secrets: Vec<(String, String)>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModInfo {
    pub manifest: Manifest,
    pub enabled: bool,
    pub running: bool,
    pub error: Option<String>,
    pub views: Views,
    pub source: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub safe_mode: bool,
    pub mods: Vec<ModInfo>,
}

/// The mods for Send diagnostics: each one installed, whether it runs, and what it has cost.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub safe_mode: bool,
    pub seconds_since_launch: u64,
    pub mods: Vec<ModReport>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModReport {
    pub id: String,
    pub name: String,
    pub version: String,
    pub enabled: bool,
    pub running: bool,
    pub error: Option<String>,
    pub network_origins: usize,
    pub connections: usize,
    pub usage: UsageReport,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    pub ticket: String,
    pub manifest: Manifest,
    pub replacing: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ComposeInsert {
    pub text: String,
    #[serde(default)]
    pub replace: bool,
    /// From the compose button click being answered; the window inserts only into its composer.
    pub insert_token: String,
}

pub type OpenBrowser = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;
/// Hears a mod's `compose.insert` with the mod's ID; the window applies it only where the user
/// ran that mod from.
pub type ComposeInsertListener = Arc<dyn Fn(&str, ComposeInsert) + Send + Sync>;

pub struct ModService {
    root: PathBuf,
    state: Mutex<State>,
    operation: AsyncMutex<()>,
    keychain: Arc<dyn Keychain>,
    mail: Option<Arc<dyn mail::MailBridge>>,
    safe_mode: bool,
    changed: Arc<dyn Fn() + Send + Sync>,
    open_browser: OpenBrowser,
    compose_insert: OnceLock<ComposeInsertListener>,
    opened: Instant,
}

impl ModService {
    pub async fn open(
        root: PathBuf,
        keychain: Arc<dyn Keychain>,
        safe_mode: bool,
        changed: Arc<dyn Fn() + Send + Sync>,
        open_browser: OpenBrowser,
    ) -> Result<Arc<Self>, String> {
        Self::open_with_mail(root, keychain, None, safe_mode, changed, open_browser).await
    }

    pub async fn open_with_mail(
        root: PathBuf,
        keychain: Arc<dyn Keychain>,
        mail: Option<Arc<dyn mail::MailBridge>>,
        safe_mode: bool,
        changed: Arc<dyn Fn() + Send + Sync>,
        open_browser: OpenBrowser,
    ) -> Result<Arc<Self>, String> {
        fs::create_dir_all(root.join("packages")).map_err(|e| e.to_string())?;
        fs::create_dir_all(root.join("data")).map_err(|e| e.to_string())?;
        // Uncommitted staging is disposable and never contains preferences or credentials.
        if root.join("staging").exists() {
            fs::remove_dir_all(root.join("staging")).map_err(|e| e.to_string())?;
        }
        fs::create_dir(root.join("staging")).map_err(|e| e.to_string())?;
        let records: BTreeMap<String, Record> = if root.join("installed.json").exists() {
            serde_json::from_slice(&package::read_limited(
                &root.join("installed.json"),
                1024 * 1024,
            )?)
            .map_err(|_| "Installed mod metadata is unreadable; mail remains available")?
        } else {
            BTreeMap::new()
        };
        ensure(records.len() <= 32, "Too many installed mods")?;
        for (id, record) in &records {
            ensure(
                schema::valid_id(id)
                    && id == &record.manifest.id
                    && uuid::Uuid::parse_str(&record.directory).is_ok(),
                "Invalid installed mod metadata",
            )?;
            package::relative_path(&record.manifest.entry)?;
        }
        let service = Arc::new(Self {
            root,
            state: Mutex::new(State {
                records,
                ..State::default()
            }),
            operation: AsyncMutex::new(()),
            keychain,
            mail,
            safe_mode,
            changed,
            open_browser,
            compose_insert: OnceLock::new(),
            opened: Instant::now(),
        });
        if !safe_mode {
            let ids: Vec<_> = lock(&service.state)
                .records
                .iter()
                .filter(|(_, record)| record.enabled)
                .map(|(id, _)| id.clone())
                .collect();
            let startup = service.clone();
            tokio::spawn(async move {
                let _operation = startup.operation.lock().await;
                for id in ids {
                    let should_start = {
                        let state = lock(&startup.state);
                        state.records.get(&id).is_some_and(|record| record.enabled)
                            && !state.sessions.contains_key(&id)
                    };
                    if !should_start {
                        continue;
                    }
                    if let Err(error) = startup.start(&id).await {
                        startup.fail(&id, None, &error);
                    }
                }
                (startup.changed)();
            });
        }
        Ok(service)
    }

    fn persist(&self, state: &State) -> Result<(), String> {
        package::atomic_json(&self.root.join("installed.json"), &state.records)
    }

    pub fn snapshot(&self) -> Snapshot {
        let state = lock(&self.state);
        Snapshot {
            safe_mode: self.safe_mode,
            mods: state
                .records
                .iter()
                .map(|(id, r)| {
                    let session = state
                        .sessions
                        .get(id)
                        .filter(|s| !s.worker.stopped.load(Ordering::SeqCst));
                    ModInfo {
                        manifest: r.manifest.clone(),
                        enabled: r.enabled,
                        running: session.is_some(),
                        error: state.errors.get(id).cloned(),
                        views: session.map(|s| s.views.clone()).unwrap_or_default(),
                        source: r.source.clone(),
                    }
                })
                .collect(),
        }
    }

    /// Every installed mod and what it has cost since launch, for Send diagnostics.
    pub fn report(&self) -> Report {
        let state = lock(&self.state);
        Report {
            safe_mode: self.safe_mode,
            seconds_since_launch: self.opened.elapsed().as_secs(),
            mods: state
                .records
                .iter()
                .map(|(id, r)| ModReport {
                    id: id.clone(),
                    name: r.manifest.name.clone(),
                    version: r.manifest.version.clone(),
                    enabled: r.enabled,
                    running: state
                        .sessions
                        .get(id)
                        .is_some_and(|s| !s.worker.stopped.load(Ordering::SeqCst)),
                    error: state.errors.get(id).cloned(),
                    network_origins: r.manifest.permissions.network.len(),
                    connections: r.manifest.permissions.connections.len(),
                    usage: state.usage.get(id).map(|u| u.report()).unwrap_or_default(),
                })
                .collect(),
        }
    }

    pub fn prepare(&self, source: &Path) -> Result<Prepared, String> {
        let mut state = lock(&self.state);
        // One pending consent at a time, and at most one bounded staged package.
        let stale: Vec<_> = state.staged.keys().cloned().collect();
        for ticket in stale {
            let _ = fs::remove_dir_all(self.root.join("staging").join(&ticket));
        }
        state.staged.clear();
        let ticket = uuid::Uuid::new_v4().to_string();
        let destination = self.root.join("staging").join(&ticket);
        let manifest = match package::stage(source, &destination) {
            Ok(manifest) => manifest,
            Err(error) => {
                let _ = fs::remove_dir_all(destination);
                return Err(error);
            }
        };
        let replacing = state.records.contains_key(&manifest.id);
        if !replacing && state.records.len() >= 32 {
            let _ = fs::remove_dir_all(destination);
            return Err("You can install up to 32 mods".into());
        }
        let source_path = source
            .canonicalize()
            .ok()
            .and_then(|p| p.to_str().map(str::to_owned))
            .or_else(|| source.to_str().map(str::to_owned));
        state.staged.insert(
            ticket.clone(),
            Staged {
                manifest: manifest.clone(),
                source: source_path,
            },
        );
        Ok(Prepared {
            ticket,
            manifest,
            replacing,
        })
    }

    pub fn discard(&self, ticket: &str) -> Result<(), String> {
        let mut state = lock(&self.state);
        if state.staged.remove(ticket).is_some() {
            fs::remove_dir_all(self.root.join("staging").join(ticket))
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub async fn install(self: &Arc<Self>, ticket: &str) -> Result<(), String> {
        let _operation = self.operation.lock().await;
        let (id, previous, directory, taken) = {
            let mut state = lock(&self.state);
            let staged = state
                .staged
                .remove(ticket)
                .ok_or("Installation expired; select the folder again")?;
            let manifest = staged.manifest;
            let source = staged.source;
            let id = manifest.id.clone();
            let previous = state.records.get(&id).cloned();
            // A changed OAuth or API key declaration cannot inherit credentials from the old config.
            let stale_connections: Vec<String> = previous
                .iter()
                .flat_map(|old| &old.manifest.permissions.connections)
                .filter(|c| !manifest.permissions.connections.contains(c))
                .map(|c| c.id.clone())
                .collect();
            let stale_secrets: Vec<String> = previous
                .iter()
                .flat_map(|old| &old.manifest.permissions.secrets)
                .filter(|s| !manifest.permissions.secrets.contains(s))
                .map(|s| s.id.clone())
                .collect();
            let directory = uuid::Uuid::new_v4().to_string();
            fs::rename(
                self.root.join("staging").join(ticket),
                self.root.join("packages").join(&directory),
            )
            .map_err(|e| e.to_string())?;
            // Deleted, and held, before the new version is saved, so nothing saved ever pairs it
            // with them; if the install fails from here on, they are put back.
            let taken = match self.take_credentials(&id, &stale_connections, &stale_secrets) {
                Ok(taken) => taken,
                Err(error) => {
                    let _ = fs::remove_dir_all(self.root.join("packages").join(directory));
                    return Err(error);
                }
            };
            state.records.insert(
                id.clone(),
                Record {
                    manifest,
                    directory: directory.clone(),
                    enabled: !self.safe_mode,
                    source,
                },
            );
            state.errors.remove(&id);
            if let Err(error) = self.persist(&state) {
                self.restore_credentials(&id, &taken);
                if let Some(old) = &previous {
                    state.records.insert(id.clone(), old.clone());
                } else {
                    state.records.remove(&id);
                }
                let _ = fs::remove_dir_all(self.root.join("packages").join(directory));
                return Err(error);
            }
            // Only now: an install that failed above leaves the old version running.
            Self::stop_locked(&mut state, &id);
            (id, previous, directory, taken)
        };
        if !self.safe_mode {
            if let Err(error) = self.start(&id).await {
                {
                    let mut state = lock(&self.state);
                    Self::stop_locked(&mut state, &id);
                    if let Some(old) = &previous {
                        state.records.insert(id.clone(), old.clone());
                    } else {
                        state.records.get_mut(&id).unwrap().enabled = false;
                    }
                    state
                        .errors
                        .insert(id.clone(), format!("Mod could not start: {error}"));
                    self.persist(&state)?;
                }
                if let Some(old) = &previous {
                    self.restore_credentials(&id, &taken);
                    let _ = fs::remove_dir_all(self.root.join("packages").join(directory));
                    if old.enabled {
                        if let Err(reason) = self.start(&id).await {
                            self.fail(&id, None, &reason);
                        }
                    }
                }
                (self.changed)();
                return Err(format!("Mod could not start: {error}. The previous package was retained where available."));
            }
        }
        if let Some(old) = previous {
            let _ = fs::remove_dir_all(self.root.join("packages").join(old.directory));
        }
        (self.changed)();
        Ok(())
    }

    /// Deletes the mod's credentials for `connections` and `secrets` and returns them, so a
    /// failed install can put them back; if one can't be deleted, those already deleted are put
    /// back first.
    fn take_credentials(
        &self,
        id: &str,
        connections: &[String],
        secret_ids: &[String],
    ) -> Result<TakenCredentials, String> {
        let keychain = self.keychain.as_ref();
        let mut taken = TakenCredentials::default();
        for connection in connections {
            // Only what could be put back is deleted.
            let tokens = oauth::read(keychain, id, connection)
                .and_then(|tokens| oauth::disconnect(keychain, id, connection).map(|()| tokens));
            let tokens = match tokens {
                Ok(tokens) => tokens,
                Err(e) => {
                    self.restore_credentials(id, &taken);
                    return Err(e);
                }
            };
            if let Some(tokens) = tokens {
                taken.connections.push((connection.clone(), tokens));
            }
        }
        for secret_id in secret_ids {
            let value = secrets::read(keychain, id, secret_id)
                .and_then(|value| secrets::clear(keychain, id, secret_id).map(|()| value));
            let value = match value {
                Ok(value) => value,
                Err(e) => {
                    self.restore_credentials(id, &taken);
                    return Err(e);
                }
            };
            if let Some(value) = value {
                taken.secrets.push((secret_id.clone(), value));
            }
        }
        Ok(taken)
    }

    fn restore_credentials(&self, id: &str, taken: &TakenCredentials) {
        for (connection, tokens) in &taken.connections {
            if let Err(e) = oauth::commit(self.keychain.as_ref(), id, connection, tokens) {
                tracing::warn!(error = %e, "couldn't restore a mod's credentials");
            }
        }
        for (secret_id, value) in &taken.secrets {
            if let Err(e) = secrets::save(self.keychain.as_ref(), id, secret_id, value) {
                tracing::warn!(error = %e, "couldn't restore a mod's API key");
            }
        }
    }

    /// Whether there was a session to stop.
    fn stop_locked(state: &mut State, id: &str) -> bool {
        let Some(session) = state.sessions.remove(id) else {
            return false;
        };
        let _ = session.cancel.send(true);
        true
    }

    /// Stops a session that failed, counting the stop once: whichever of the failure's paths
    /// (the worker's event, a startup that never became ready) gets there first removes it.
    fn stop_failed_locked(state: &mut State, id: &str) {
        if Self::stop_locked(state, id) {
            if let Some(usage) = state.usage.get(id) {
                usage.stopped();
            }
        }
    }

    pub async fn enable(self: &Arc<Self>, id: &str, enabled: bool) -> Result<(), String> {
        let _operation = self.operation.lock().await;
        ensure(
            !enabled || !self.safe_mode,
            "Mods are disabled for this launch; quit and restart without --disable-mods",
        )?;
        {
            let mut state = lock(&self.state);
            let record = state.records.get_mut(id).ok_or("Mod is not installed")?;
            record.enabled = enabled;
            Self::stop_locked(&mut state, id);
            state.errors.remove(id);
            self.persist(&state)?;
        }
        if enabled {
            if let Err(error) = self.start(id).await {
                self.fail(id, None, &error);
                return Err(error);
            }
        }
        (self.changed)();
        Ok(())
    }

    pub async fn remove(&self, id: &str, keep_preferences: bool) -> Result<(), String> {
        let _operation = self.operation.lock().await;
        let mut state = lock(&self.state);
        let record = state
            .records
            .get(id)
            .cloned()
            .ok_or("Mod is not installed")?;
        for connection in &record.manifest.permissions.connections {
            oauth::disconnect(self.keychain.as_ref(), id, &connection.id)?;
        }
        for secret in &record.manifest.permissions.secrets {
            secrets::clear(self.keychain.as_ref(), id, &secret.id)?;
        }
        state.records.remove(id);
        if let Err(error) = self.persist(&state) {
            state.records.insert(id.into(), record);
            return Err(error);
        }
        // Only now: a removal that failed leaves the mod running.
        Self::stop_locked(&mut state, id);
        state.errors.remove(id);
        state.usage.remove(id);
        let _ = fs::remove_dir_all(self.root.join("packages").join(record.directory));
        if !keep_preferences {
            let _ = fs::remove_file(self.root.join("data").join(format!("{id}.json")));
        }
        drop(state);
        (self.changed)();
        Ok(())
    }

    async fn start(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let record = lock(&self.state)
            .records
            .get(id)
            .cloned()
            .ok_or("Mod is not installed")?;
        record.manifest.validate()?;
        let source = String::from_utf8(package::read_limited(
            &self
                .root
                .join("packages")
                .join(&record.directory)
                .join(&record.manifest.entry),
            package::MAX_PACKAGE,
        )?)
        .map_err(|_| "Mod entry must be UTF-8")?;
        let (events, mut receiver) = tokio::sync::mpsc::channel(64);
        let usage = lock(&self.state)
            .usage
            .entry(id.to_owned())
            .or_insert_with(|| Arc::new(Usage::new(id)))
            .clone();
        usage.started();
        let (worker, ready) =
            Worker::start(source, record.manifest.api_version, events, usage.clone())?;
        let generation = uuid::Uuid::new_v4().to_string();
        let (cancel, mut cancelled) = watch::channel(false);
        lock(&self.state).sessions.insert(
            id.into(),
            Session {
                generation: generation.clone(),
                worker,
                cancel,
                views: Views::default(),
            },
        );
        let service = Arc::downgrade(self);
        let task_id = id.to_owned();
        tokio::spawn(async move {
            let id = task_id;
            let mut window = std::time::Instant::now();
            let mut calls = 0;
            loop {
                let event = tokio::select! { _ = cancelled.changed() => return, event = receiver.recv() => event };
                let Some(service) = service.upgrade() else {
                    return;
                };
                if window.elapsed() >= Duration::from_secs(1) {
                    window = std::time::Instant::now();
                    calls = 0;
                }
                calls += 1;
                if calls > 120 {
                    service.fail(
                        &id,
                        Some(&generation),
                        "Mod exceeded 120 API calls per second",
                    );
                    return;
                }
                let Some(Event::Call(call)) = event else {
                    service.fail(&id, Some(&generation), "Mod stopped after an execution, memory or message limit, or a script error");
                    return;
                };
                let reply_id = call.id;
                let method = call.method.clone();
                let began = std::time::Instant::now();
                let result = tokio::select! {
                    _ = cancelled.changed() => return,
                    result = service.handle(&id, &generation, call) => result,
                };
                usage.call(&method, began.elapsed(), result.is_ok());
                if reply_id != 0 {
                    service.send(&id, &generation, json!({"type":"reply", "id":reply_id, "value":result.as_ref().ok(), "error":result.err()}));
                }
            }
        });
        match tokio::time::timeout(Duration::from_secs(35), ready).await {
            Ok(Ok(true)) => {}
            _ => {
                Self::stop_failed_locked(&mut lock(&self.state), id);
                return Err("JavaScript failed or exceeded its execution or memory limit".into());
            }
        }
        Ok(())
    }

    fn fail(&self, id: &str, generation: Option<&str>, reason: &str) {
        let mut state = lock(&self.state);
        if generation.is_some_and(|g| !state.sessions.get(id).is_some_and(|s| s.generation == g)) {
            return;
        }
        Self::stop_failed_locked(&mut state, id);
        if let Some(record) = state.records.get_mut(id) {
            record.enabled = false;
        }
        state.errors.insert(id.into(), reason.into());
        if self.persist(&state).is_err() {
            tracing::warn!("Could not persist disabled mod state");
        }
        drop(state);
        (self.changed)();
    }

    fn live<'a>(state: &'a State, id: &str, generation: &str) -> Result<&'a Session, String> {
        state
            .sessions
            .get(id)
            .filter(|s| s.generation == generation && !s.worker.stopped.load(Ordering::SeqCst))
            .ok_or("Mod session is no longer active".into())
    }

    fn send(&self, id: &str, generation: &str, message: Value) {
        let state = lock(&self.state);
        if let Ok(session) = Self::live(&state, id, generation) {
            if session.worker.sender.try_send(message).is_err() {
                session.worker.stopped.store(true, Ordering::SeqCst);
            }
        }
    }

    pub fn on_compose_insert(&self, listener: ComposeInsertListener) {
        let _ = self.compose_insert.set(listener);
    }

    pub fn set_mail_context(&self, current: Option<mail::CurrentThread>) {
        let mut state = lock(&self.state);
        if state.current_thread == current {
            return;
        }
        state.current_thread = current.clone();
        let payload = json!({"type": "action", "id": "mail.thread_changed", "value": current});
        for (id, session) in &state.sessions {
            if session.worker.stopped.load(Ordering::SeqCst) {
                continue;
            }
            let allowed = state.records.get(id).is_some_and(|r| {
                r.manifest.api_version >= 2
                    && r.manifest
                        .permissions
                        .mail
                        .contains(&MailScope::ReadCurrent)
            });
            if allowed {
                let _ = session.worker.sender.try_send(payload.clone());
            }
        }
    }

    pub fn action(&self, id: &str, action: &str, value: Value) -> Result<(), String> {
        ensure(
            schema::valid_id(action)
                && serde_json::to_vec(&value)
                    .map_err(|_| "Invalid action value")?
                    .len()
                    <= MAX_ACTION_JSON,
            "Invalid action",
        )?;
        let state = lock(&self.state);
        let session = state.sessions.get(id).ok_or("Mod is not running")?;
        Self::live(&state, id, &session.generation)?;
        let record = &state.records[id];
        let views = &session.views;
        let button = |blocks: &Vec<Block>| {
            blocks
                .iter()
                .any(|b| matches!(b, Block::Button { id, disabled: false, .. } if id == action))
        };
        // Each control carries only its own kind of value; only a compose button carries the
        // draft, so a stale compose click can't hand it to a same-named control or command.
        let allowed = match &value {
            Value::Null => {
                record.manifest.commands.iter().any(|c| c.id == action)
                    || [
                        &views.settings,
                        &views.panel,
                        &views.compact,
                        &views.compose,
                    ]
                    .into_iter()
                    .any(button)
            }
            Value::Object(_) => button(&views.compose),
            _ => [&views.settings, &views.panel, &views.compact]
                .into_iter()
                .flatten()
                .any(|block| match block {
                    Block::Toggle { id, .. } => id == action && value.is_boolean(),
                    Block::Input { id, .. } | Block::Textarea { id, .. } => {
                        id == action && value.is_string()
                    }
                    _ => false,
                }),
        };
        ensure(allowed, "Action is not contributed by this mod")?;
        session
            .worker
            .sender
            .try_send(json!({"type":"action", "id":action, "value":value}))
            .map_err(|_| "Mod is busy; try again".into())
    }

    /// Checks the mod may use `scope`, and names it for Activity.
    fn require_mail(
        &self,
        id: &str,
        generation: &str,
        scope: MailScope,
    ) -> Result<local_api::Caller, String> {
        let state = lock(&self.state);
        Self::live(&state, id, generation)?;
        let manifest = &state
            .records
            .get(id)
            .ok_or("Mod is not installed")?
            .manifest;
        ensure(
            manifest.api_version >= 2,
            "Mail access requires apiVersion 2",
        )?;
        ensure(
            manifest.permissions.mail.contains(&scope),
            "This mod does not have the required mail permission",
        )?;
        Ok(local_api::Caller {
            client_id: format!("mod:{id}"),
            client_name: format!("{} (mod)", manifest.name),
        })
    }

    async fn handle(
        &self,
        id: &str,
        generation: &str,
        call: runtime::Call,
    ) -> Result<Value, String> {
        {
            let state = lock(&self.state);
            Self::live(&state, id, generation)?;
        }
        match call.method.as_str() {
            "render" => {
                let surface = call.args["surface"].as_str().ok_or("Expected a surface")?;
                let blocks: Vec<Block> = serde_json::from_value(call.args["blocks"].clone())
                    .map_err(|_| "Invalid controls")?;
                let mut state = lock(&self.state);
                Self::live(&state, id, generation)?;
                let api_version = state
                    .records
                    .get(id)
                    .ok_or("Mod is not installed")?
                    .manifest
                    .api_version;
                if surface == "compose" {
                    // A compose button's click hands the mod the draft being written.
                    let reads = state.records.get(id).is_some_and(|r| {
                        r.manifest
                            .permissions
                            .mail
                            .contains(&MailScope::ReadCurrent)
                    });
                    ensure(
                        api_version >= 2 && reads,
                        "Compose buttons require apiVersion 2 and the read.current mail permission",
                    )?;
                }
                validate_blocks(
                    &blocks,
                    surface == "compact" || surface == "compose",
                    api_version,
                )?;
                let views = &mut state.sessions.get_mut(id).unwrap().views;
                match surface {
                    "settings" => views.settings = blocks,
                    "panel" => views.panel = blocks,
                    "compact" => views.compact = blocks,
                    "compose" => views.compose = blocks,
                    _ => return Err("Unknown mod surface".into()),
                }
                drop(state);
                (self.changed)();
                Ok(Value::Null)
            }
            "storage.get" | "storage.set" => {
                let key = call.args["key"].as_str().ok_or("Expected a storage key")?;
                ensure(schema::valid_id(key), "Invalid storage key")?;
                let state = lock(&self.state);
                Self::live(&state, id, generation)?;
                let path = self.root.join("data").join(format!("{id}.json"));
                let mut data: BTreeMap<String, Value> = if path.exists() {
                    serde_json::from_slice(&package::read_limited(&path, MAX_JSON as u64)?)
                        .map_err(|_| "Mod storage is unreadable")?
                } else {
                    BTreeMap::new()
                };
                if call.method == "storage.get" {
                    return Ok(data.get(key).cloned().unwrap_or(Value::Null));
                }
                data.insert(key.into(), call.args["value"].clone());
                ensure(
                    data.len() <= 128
                        && serde_json::to_vec(&data)
                            .map_err(|_| "Invalid storage data")?
                            .len()
                            <= MAX_JSON,
                    "Mod storage exceeds 64 KiB or 128 keys",
                )?;
                package::atomic_json(&path, &data)?;
                Ok(Value::Null)
            }
            "http" => {
                let request: network::Request =
                    serde_json::from_value(call.args).map_err(|_| "Invalid network request")?;
                let manifest = {
                    let state = lock(&self.state);
                    Self::live(&state, id, generation)?;
                    state
                        .records
                        .get(id)
                        .ok_or("Mod is not installed")?
                        .manifest
                        .clone()
                };
                let url = network::allowed(&manifest, &request)?;
                let timeout = network::timeout_for(&manifest, &request);
                let mut headers = Vec::new();
                let token = if let Some(connection_id) = &request.connection {
                    let connection = manifest
                        .permissions
                        .connections
                        .iter()
                        .find(|c| &c.id == connection_id)
                        .ok_or("Unknown connection")?;
                    let tokens = oauth::read(self.keychain.as_ref(), id, connection_id)?
                        .ok_or("Connect this service in Settings first")?;
                    let tokens = if tokens.expires_at <= chrono::Utc::now().timestamp() + 30 {
                        let refreshed = oauth::refresh(connection, tokens).await?;
                        let state = lock(&self.state);
                        Self::live(&state, id, generation)?;
                        oauth::commit(self.keychain.as_ref(), id, connection_id, &refreshed)?;
                        refreshed
                    } else {
                        tokens
                    };
                    Some(tokens.access_token)
                } else if let Some(secret_id) = &request.secret {
                    let secret = manifest
                        .permissions
                        .secrets
                        .iter()
                        .find(|s| &s.id == secret_id)
                        .ok_or("Unknown API key secret")?;
                    let value = secrets::read(self.keychain.as_ref(), id, secret_id)?
                        .ok_or("Configure this API key in Settings first")?;
                    headers.push((secret.header.clone(), format!("{}{}", secret.prefix, value)));
                    for (name, val) in &secret.headers {
                        headers.push((name.clone(), val.clone()));
                    }
                    None
                } else {
                    None
                };
                {
                    let state = lock(&self.state);
                    Self::live(&state, id, generation)?;
                }
                serde_json::to_value(network::request(url, request, token, headers, timeout).await?)
                    .map_err(|_| "Invalid network response".into())
            }
            "connection.status" => {
                let connection = call.args["id"].as_str().ok_or("Expected a connection ID")?;
                let state = lock(&self.state);
                Self::live(&state, id, generation)?;
                ensure(
                    state
                        .records
                        .get(id)
                        .ok_or("Mod is not installed")?
                        .manifest
                        .permissions
                        .connections
                        .iter()
                        .any(|c| c.id == connection),
                    "Unknown connection",
                )?;
                Ok(
                    json!({"connected":oauth::read(self.keychain.as_ref(), id, connection)?.is_some()}),
                )
            }
            "secret.status" => {
                let secret_id = call.args["id"].as_str().ok_or("Expected a secret ID")?;
                let state = lock(&self.state);
                Self::live(&state, id, generation)?;
                let manifest = &state
                    .records
                    .get(id)
                    .ok_or("Mod is not installed")?
                    .manifest;
                ensure(
                    manifest.api_version >= 2,
                    "API key secrets require apiVersion 2",
                )?;
                ensure(
                    manifest
                        .permissions
                        .secrets
                        .iter()
                        .any(|s| s.id == secret_id),
                    "Unknown API key secret",
                )?;
                Ok(
                    json!({"configured": secrets::read(self.keychain.as_ref(), id, secret_id)?.is_some()}),
                )
            }
            "mail.get_current_thread" => {
                let args: mail::GetCurrentThreadArgs = serde_json::from_value(call.args)
                    .map_err(|_| "Invalid getCurrentThread arguments")?;
                let caller = self.require_mail(id, generation, MailScope::ReadCurrent)?;
                let current = lock(&self.state).current_thread.clone();
                let Some(current) = current else {
                    return Ok(Value::Null);
                };
                let bridge = self.mail.as_ref().ok_or("Mail access is unavailable")?;
                bridge
                    .get_thread(
                        &caller,
                        Some(&current.account_id),
                        &current.thread_id,
                        args.max_chars_per_message,
                    )
                    .await
            }
            "mail.get_thread" => {
                let args: mail::GetThreadArgs =
                    serde_json::from_value(call.args).map_err(|_| "Invalid getThread arguments")?;
                let caller = self.require_mail(id, generation, MailScope::ReadSearch)?;
                let bridge = self.mail.as_ref().ok_or("Mail access is unavailable")?;
                bridge
                    .get_thread(
                        &caller,
                        args.account.as_deref(),
                        &args.thread_id,
                        args.max_chars_per_message,
                    )
                    .await
            }
            "mail.search" => {
                let args: mail::SearchMailArgs = serde_json::from_value(call.args)
                    .map_err(|_| "Invalid mail search arguments")?;
                let caller = self.require_mail(id, generation, MailScope::ReadSearch)?;
                let bridge = self.mail.as_ref().ok_or("Mail access is unavailable")?;
                bridge.search_mail(&caller, args).await
            }
            "mail.create_draft" => {
                let args: mail::CreateDraftArgs = serde_json::from_value(call.args)
                    .map_err(|_| "Invalid createDraft arguments")?;
                let caller = self.require_mail(id, generation, MailScope::DraftCreate)?;
                let bridge = self.mail.as_ref().ok_or("Mail access is unavailable")?;
                bridge.create_draft(&caller, args).await
            }
            "compose.insert" => {
                let payload: ComposeInsert = serde_json::from_value(call.args)
                    .map_err(|_| "Invalid compose.insert arguments")?;
                ensure(
                    !payload.text.is_empty() && payload.text.len() <= MAX_TEXT_V2,
                    "Inserted compose text must be between 1 and 16384 bytes",
                )?;
                ensure(
                    payload.insert_token.len() <= 64,
                    "Invalid compose insert token",
                )?;
                self.require_mail(id, generation, MailScope::DraftCreate)?;
                let listener = self
                    .compose_insert
                    .get()
                    .ok_or("Compose insert is unavailable")?;
                listener(id, payload);
                Ok(Value::Null)
            }
            "error" => {
                self.fail(id, Some(generation), "A mod action failed. Check its configuration, then enable the mod to try again.");
                Ok(Value::Null)
            }
            _ => Err("Unsupported mod API method".into()),
        }
    }

    pub fn secret_status(&self, id: &str, secret_id: &str) -> Result<bool, String> {
        let state = lock(&self.state);
        ensure(
            state.records.get(id).is_some_and(|r| {
                r.manifest
                    .permissions
                    .secrets
                    .iter()
                    .any(|s| s.id == secret_id)
            }),
            "Unknown mod API key",
        )?;
        Ok(secrets::read(self.keychain.as_ref(), id, secret_id)?.is_some())
    }

    pub async fn set_secret(
        self: &Arc<Self>,
        id: &str,
        secret_id: &str,
        value: &str,
    ) -> Result<(), String> {
        self.update_secret(id, secret_id, Some(value)).await
    }

    pub async fn clear_secret(self: &Arc<Self>, id: &str, secret_id: &str) -> Result<(), String> {
        self.update_secret(id, secret_id, None).await
    }

    /// Starts a mod stopped for a changed key or login again, if it was on.
    async fn restart(self: &Arc<Self>, id: &str, enabled: bool) -> Result<(), String> {
        if enabled && !self.safe_mode {
            if let Err(error) = self.start(id).await {
                self.fail(id, None, &error);
                return Err(error);
            }
        }
        (self.changed)();
        Ok(())
    }

    async fn update_secret(
        self: &Arc<Self>,
        id: &str,
        secret_id: &str,
        value: Option<&str>,
    ) -> Result<(), String> {
        if let Some(raw) = value {
            let trimmed = raw.trim();
            ensure(
                !trimmed.is_empty() && schema::valid_header_value(trimmed, 2000),
                "Enter a valid API key",
            )?;
        }
        let _operation = self.operation.lock().await;
        let enabled = {
            let mut state = lock(&self.state);
            let record = state.records.get(id).ok_or("Unknown mod")?;
            ensure(
                record
                    .manifest
                    .permissions
                    .secrets
                    .iter()
                    .any(|s| s.id == secret_id),
                "Unknown API key secret",
            )?;
            let enabled = record.enabled;
            // Saved before stopping, so a keychain failure leaves the mod running.
            match value {
                Some(raw) => secrets::save(self.keychain.as_ref(), id, secret_id, raw)?,
                None => secrets::clear(self.keychain.as_ref(), id, secret_id)?,
            }
            Self::stop_locked(&mut state, id);
            enabled
        };
        self.restart(id, enabled).await
    }

    pub fn connection_status(&self, id: &str, connection: &str) -> Result<bool, String> {
        let state = lock(&self.state);
        ensure(
            state.records.get(id).is_some_and(|r| {
                r.manifest
                    .permissions
                    .connections
                    .iter()
                    .any(|c| c.id == connection)
            }),
            "Unknown mod connection",
        )?;
        Ok(oauth::read(self.keychain.as_ref(), id, connection)?.is_some())
    }

    pub async fn connect(
        self: &Arc<Self>,
        id: &str,
        connection_id: &str,
        client_id: &str,
    ) -> Result<(), String> {
        let (connection, generation, mut cancelled) = {
            let state = lock(&self.state);
            let session = state
                .sessions
                .get(id)
                .ok_or("Enable the mod before connecting")?;
            Self::live(&state, id, &session.generation)?;
            let connection = state.records[id]
                .manifest
                .permissions
                .connections
                .iter()
                .find(|c| c.id == connection_id)
                .cloned()
                .ok_or("Unknown connection")?;
            (
                connection,
                session.generation.clone(),
                session.cancel.subscribe(),
            )
        };
        let tokens = tokio::select! {
            _ = cancelled.changed() => return Err("Login cancelled because the mod stopped".into()),
            result = oauth::connect(&connection, client_id, self.open_browser.clone()) => result?,
        };
        let _operation = self.operation.lock().await;
        {
            let mut state = lock(&self.state);
            Self::live(&state, id, &generation)?;
            oauth::commit(self.keychain.as_ref(), id, connection_id, &tokens)?;
            Self::stop_locked(&mut state, id);
        }
        // A fresh session cannot race an old refresh into overwriting the new login.
        if let Err(error) = self.start(id).await {
            self.fail(id, None, &error);
            return Err(error);
        }
        (self.changed)();
        Ok(())
    }

    pub async fn disconnect(self: &Arc<Self>, id: &str, connection_id: &str) -> Result<(), String> {
        // Restart the session to cancel in-flight refreshes and authenticated requests.
        let _operation = self.operation.lock().await;
        let enabled = {
            let mut state = lock(&self.state);
            let record = state.records.get(id).ok_or("Unknown mod")?;
            ensure(
                record
                    .manifest
                    .permissions
                    .connections
                    .iter()
                    .any(|c| c.id == connection_id),
                "Unknown connection",
            )?;
            let enabled = record.enabled;
            // Deleted before stopping, so a keychain failure leaves the mod running.
            oauth::disconnect(self.keychain.as_ref(), id, connection_id)?;
            Self::stop_locked(&mut state, id);
            enabled
        };
        self.restart(id, enabled).await
    }
}

#[cfg(test)]
mod tests;
