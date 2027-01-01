import { open } from "@tauri-apps/plugin-dialog";
import { FolderPlus, Puzzle } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { Button } from "../components/ui/Button";
import { Switch } from "../components/ui/Switch";
import { toCommandError } from "../lib/tauri";
import { isPreview } from "../preview/runtime";
import { SettingsRow, SettingsSection } from "../settings/rows";
import { matchesQuery, type SettingsPageDef } from "../settings/schema";
import { useSettingsStore } from "../settings/settingsStore";
import {
  clearModSecret,
  connectMod,
  connectionStatus,
  discardMod,
  disconnectMod,
  installMod,
  type ModConnection,
  type ModInfo,
  type ModMailScope,
  type ModManifest,
  type ModSecret,
  type PreparedMod,
  prepareMod,
  removeMod,
  secretStatus,
  setModEnabled,
  setModSecret,
} from "./api";
import { ModControls } from "./ModControls";
import { useModStore } from "./store";
import "./mods.css";

const MASKED_KEY = "****************";

const MAIL_SCOPE_LABELS: Record<ModMailScope, string> = {
  "read.current": "Read the open email conversation and the message you're writing",
  "read.search": "Search and read your email in every account, including mail not yet downloaded",
  "draft.create":
    "Create email drafts in any of your accounts and write into your replies (cannot send mail)",
};

/** An address from the manifest, as plain text to copy: not a link, since the mod chose it. */
function ModUrl({ url }: { url: string }) {
  return <span className="selectable">{url}</span>;
}

function ModUrlList({ urls }: { urls: string[] }) {
  return (
    <>
      {urls.map((url, index) => (
        <Fragment key={url}>
          {index > 0 && ", "}
          <ModUrl url={url} />
        </Fragment>
      ))}
    </>
  );
}

export function Permissions({ manifest }: { manifest: ModManifest }) {
  const { network, localNetwork = [], connections, secrets = [], mail = [] } = manifest.permissions;
  const hasAny =
    network.length > 0 ||
    localNetwork.length > 0 ||
    connections.length > 0 ||
    secrets.length > 0 ||
    mail.length > 0;
  return (
    <div className="mod-stack">
      <p>{hasAny ? "This mod requests:" : "This mod needs no network or account access."}</p>
      {hasAny && (
        <ul>
          {mail.map((scope) => (
            <li key={`mail:${scope}`}>{MAIL_SCOPE_LABELS[scope]}</li>
          ))}
          {network.map((host) => (
            <li key={host}>
              Contact <ModUrl url={host} />
            </li>
          ))}
          {localNetwork.map((host) => (
            <li key={`local:${host}`}>
              Contact local service <ModUrl url={host} /> (on this computer)
            </li>
          ))}
          {secrets.map((secret) => (
            <li key={`secret:${secret.id}`}>
              API key for {secret.name}
              <ul>
                <li>Stored in your system keychain and added to requests by Pheeme</li>
                <li>
                  Sent to <ModUrlList urls={secret.apiOrigins} />
                </li>
              </ul>
            </li>
          ))}
          {connections.map((connection) => (
            <li key={connection.id}>
              Connect to {connection.name}
              <ul>
                <li>
                  Sign in at <ModUrl url={connection.authorizationUrl} />
                </li>
                <li>
                  Exchange tokens at <ModUrl url={connection.tokenUrl} />
                </li>
                <li>
                  Use your connection at <ModUrlList urls={connection.apiOrigins} />
                </li>
                <li>Permissions: {connection.scopes.join(", ") || "Basic account access"}</li>
              </ul>
            </li>
          ))}
        </ul>
      )}
      <p className="mod-muted">
        {mail.length > 0
          ? "Mods have their own settings and storage. Mail access is limited to the scopes listed above; mods cannot send email."
          : "Mods have their own settings and storage. This mod has no access to your email."}
      </p>
    </div>
  );
}

export function ModsSettings({ query = "" }: { query?: string }) {
  const { mods, safeMode, error, loaded } = useModStore();
  const [prepared, setPrepared] = useState<PreparedMod | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Consent belongs to this screen. Closing it discards the unapproved package.
  useEffect(
    () => () => {
      if (prepared) void discardMod(prepared.ticket).catch(() => {});
    },
    [prepared],
  );
  async function preparePath(path: string) {
    setBusy(true);
    setFailure(null);
    try {
      setPrepared(await prepareMod(path));
    } catch (raw) {
      setFailure(toCommandError(raw).message);
    } finally {
      setBusy(false);
    }
  }
  async function chooseFolder() {
    setBusy(true);
    setFailure(null);
    try {
      const path = isPreview()
        ? "examples/mods/counter"
        : await open({ directory: true, multiple: false, title: "Choose a built mod folder" });
      if (typeof path === "string") setPrepared(await prepareMod(path));
    } catch (raw) {
      setFailure(toCommandError(raw).message);
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    if (!prepared) return;
    setBusy(true);
    setFailure(null);
    try {
      await installMod(prepared.ticket);
      setPrepared(null);
    } catch (raw) {
      setFailure(toCommandError(raw).message);
      setPrepared(null);
    } finally {
      await useModStore.getState().load();
      setBusy(false);
    }
  }
  const visible = mods.filter((m) =>
    matchesQuery(`${m.manifest.name} ${m.manifest.description} mods extensions plugins`, query),
  );
  return (
    <>
      <SettingsSection
        title="Your mods"
        action={
          <Button
            size="sm"
            icon={<FolderPlus />}
            disabled={busy}
            onClick={() => void chooseFolder()}
          >
            Install from folder
          </Button>
        }
      >
        {safeMode && (
          <p className="mod-stack" role="status">
            Mods are disabled for this launch. Restart Pheeme without the disable-mods option to run
            them.
          </p>
        )}
        {!loaded && (
          <p className="mod-stack" role="status">
            Loading mods…
          </p>
        )}
        {error && (
          <p className="mod-stack mod-error" role="alert">
            {error}
          </p>
        )}
        {failure && (
          <p className="mod-stack mod-error" role="alert">
            {failure}
          </p>
        )}
        {loaded && !mods.length && (
          <div className="mod-stack">
            <p>Add personal features without maintaining a fork.</p>
            <p className="mod-muted">
              Choose a mod folder to see its details and requested access before installing it.
            </p>
          </div>
        )}
        {isPreview() && (
          <p className="mod-stack mod-muted">
            Browser preview: Install from folder demonstrates the bundled Counter example.
          </p>
        )}
        {visible.map((mod) => (
          <InstalledMod
            key={mod.manifest.id}
            mod={mod}
            safeMode={safeMode}
            onUpdateFromFolder={mod.source ? () => void preparePath(mod.source!) : undefined}
          />
        ))}
      </SettingsSection>
      {prepared && (
        <SettingsSection
          title={`${prepared.replacing ? "Update" : "Install"} ${prepared.manifest.name}?`}
        >
          <div className="mod-stack">
            <p>{prepared.manifest.description}</p>
            <p className="mod-muted">
              Version {prepared.manifest.version}.{" "}
              {prepared.replacing
                ? "Replaces the installed package and keeps its preferences."
                : "Runs when Pheeme is open."}
            </p>
          </div>
          <Permissions manifest={prepared.manifest} />
          <div className="mod-stack mod-actions">
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setPrepared(null);
              }}
            >
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void confirm()}>
              {prepared.replacing ? "Approve update" : "Install and enable"}
            </Button>
          </div>
        </SettingsSection>
      )}
    </>
  );
}

function InstalledMod({
  mod,
  safeMode,
  onUpdateFromFolder,
}: {
  mod: ModInfo;
  safeMode: boolean;
  onUpdateFromFolder?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [keep, setKeep] = useState(true);
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch (raw) {
      setFailure(toCommandError(raw).message);
    } finally {
      await useModStore.getState().load();
      setBusy(false);
    }
  }
  return (
    <div>
      <SettingsRow
        title={mod.manifest.name}
        description={`${mod.manifest.description} · v${mod.manifest.version}`}
        control={
          <Switch
            label={`Enable ${mod.manifest.name}`}
            checked={mod.enabled}
            disabled={busy || (safeMode && !mod.enabled)}
            onChange={(enabled) => void perform(() => setModEnabled(mod.manifest.id, enabled))}
          />
        }
      />
      <div className="mod-stack">
        <p className={mod.error ? "mod-error" : "mod-muted"} role={mod.error ? "alert" : undefined}>
          {mod.error ??
            (mod.running ? "Running" : safeMode ? "Disabled for this launch" : "Disabled")}
        </p>
        {failure && (
          <p className="mod-error" role="alert">
            {failure}
          </p>
        )}
        <div className="mod-actions">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => useSettingsStore.getState().openSettings(`mod:${mod.manifest.id}`)}
          >
            Settings
          </Button>
          <Button
            size="sm"
            disabled={busy || safeMode || !mod.running}
            onClick={() => void perform(() => setModEnabled(mod.manifest.id, true))}
          >
            Reload
          </Button>
          {onUpdateFromFolder && (
            <Button size="sm" disabled={busy} onClick={onUpdateFromFolder}>
              Update from folder
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(true)}>
            Remove
          </Button>
        </div>
        {removing && (
          <>
            <p>
              Remove {mod.manifest.name}? Its saved connections will be deleted. You may also need
              to revoke access in the provider’s account settings.
            </p>
            <label className="mod-field">
              <input
                type="checkbox"
                checked={keep}
                onChange={(event) => setKeep(event.target.checked)}
              />
              Keep preferences for a later reinstall
            </label>
            <div className="mod-actions">
              <Button size="sm" disabled={busy} onClick={() => setRemoving(false)}>
                Keep mod
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => void perform(() => removeMod(mod.manifest.id, keep))}
              >
                Confirm removal
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function ModSettings({ id }: { id: string }) {
  const mod = useModStore((s) => s.mods.find((m) => m.manifest.id === id));
  if (!mod) return <p className="mod-stack">This mod is no longer installed.</p>;
  return (
    <>
      <SettingsSection title="Preferences">
        <div className="mod-stack">
          {mod.running ? (
            <ModControls id={id} blocks={mod.views.settings} />
          ) : (
            <p>Enable this mod to use its settings.</p>
          )}
        </div>
      </SettingsSection>
      {(mod.manifest.permissions.secrets?.length ?? 0) > 0 && (
        <SettingsSection title="API keys">
          {mod.manifest.permissions.secrets!.map((secret) => (
            <SecretSettings key={secret.id} id={id} secret={secret} running={mod.running} />
          ))}
        </SettingsSection>
      )}
      {mod.manifest.permissions.connections.length > 0 && (
        <SettingsSection title="Connections">
          {mod.manifest.permissions.connections.map((connection) => (
            <ConnectionSettings
              key={connection.id}
              id={id}
              connection={connection}
              running={mod.running}
            />
          ))}
        </SettingsSection>
      )}
      <SettingsSection title="Access">
        <Permissions manifest={mod.manifest} />
      </SettingsSection>
    </>
  );
}

function ConnectionSettings({
  id,
  connection,
  running,
}: {
  id: string;
  connection: ModConnection;
  running: boolean;
}) {
  const [connected, setConnected] = useState<boolean | null>(null);
  // The saved login couldn't be read; disconnecting still removes it.
  const [readError, setReadError] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void connectionStatus(id, connection.id).then(
      (value) => {
        if (!live) return;
        setConnected(value);
        setReadError(null);
      },
      (raw) => {
        if (live) setReadError(toCommandError(raw).message);
      },
    );
    return () => {
      live = false;
    };
  }, [id, connection.id, running]);
  async function perform(disconnect: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (disconnect) await disconnectMod(id, connection.id);
      else await connectMod(id, connection.id, clientId.trim());
      setConnected(!disconnect);
      setReadError(null);
    } catch (raw) {
      setError(toCommandError(raw).message);
    } finally {
      setBusy(false);
      await useModStore.getState().load();
    }
  }
  const canDisconnect = connected === true || readError !== null;
  const shownError = error ?? readError;
  return (
    <div className="mod-stack">
      <strong>{connection.name}</strong>
      <p className="mod-muted">
        {readError !== null
          ? "Couldn't read the connection"
          : connected === null
            ? "Checking connection…"
            : connected
              ? "Connected"
              : "Not connected"}
      </p>
      {!connected && (
        <>
          <label className="mod-input-label">
            Public client ID
            <input
              className="mod-input"
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              maxLength={200}
              disabled={busy}
            />
          </label>
          <p className="mod-muted selectable">
            Register a public desktop client with this provider. Set its redirect URI to
            http://127.0.0.1:43821/callback.
          </p>
        </>
      )}
      {busy && (
        <p role="status">
          {canDisconnect
            ? "Disconnecting…"
            : "Finish signing in in your browser. Disable the mod to cancel."}
        </p>
      )}
      {shownError && (
        <p className="mod-error" role="alert">
          {shownError}
        </p>
      )}
      <div className="mod-actions">
        <Button
          size="sm"
          disabled={
            busy || (!canDisconnect && (connected === null || !running || !clientId.trim()))
          }
          onClick={() => void perform(canDisconnect)}
        >
          {canDisconnect ? "Disconnect" : "Connect"}
        </Button>
      </div>
      <p className="mod-muted">
        Disconnect removes the saved login from Pheeme. You can revoke the provider’s access grant
        in its account settings.
      </p>
    </div>
  );
}

function SecretSettings({
  id,
  secret,
  running,
}: {
  id: string;
  secret: ModSecret;
  running: boolean;
}) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [value, setValue] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void secretStatus(id, secret.id).then(
      (status) => {
        if (live) setConfigured(status);
      },
      (raw) => {
        if (live) setError(toCommandError(raw).message);
      },
    );
    return () => {
      live = false;
    };
  }, [id, secret.id, running]);
  const masked = configured === true && !editing;
  async function save() {
    if (!editing && configured) return;
    setBusy(true);
    setError(null);
    try {
      await setModSecret(id, secret.id, value.trim());
      setValue("");
      setEditing(false);
      setConfigured(true);
    } catch (raw) {
      setError(toCommandError(raw).message);
    } finally {
      setBusy(false);
      await useModStore.getState().load();
    }
  }
  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await clearModSecret(id, secret.id);
      setValue("");
      setEditing(false);
      setConfigured(false);
    } catch (raw) {
      setError(toCommandError(raw).message);
    } finally {
      setBusy(false);
      await useModStore.getState().load();
    }
  }
  return (
    <div className="mod-stack">
      <strong>{secret.name}</strong>
      <p className="mod-muted" role="status">
        {configured === null
          ? "Checking API key…"
          : configured
            ? "Saved in system keychain"
            : "Not configured"}
      </p>
      <p className="mod-muted selectable">
        Sent only to <ModUrlList urls={secret.apiOrigins} />.
      </p>
      <form
        className="mod-field"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mod-input-label">
          {configured ? "Replace API key" : "API key"}
          <input
            type="password"
            autoComplete="off"
            className="mod-input"
            value={masked ? MASKED_KEY : value}
            onFocus={() => {
              if (configured && !editing) {
                setEditing(true);
                setValue("");
              }
            }}
            onBlur={() => {
              if (configured && !value) setEditing(false);
            }}
            onChange={(event) => {
              setEditing(true);
              setValue(event.target.value);
            }}
            maxLength={2000}
            disabled={busy}
          />
        </label>
        <Button size="sm" type="submit" disabled={busy || masked || !value.trim()}>
          Save key
        </Button>
      </form>
      {error && (
        <p className="mod-error" role="alert">
          {error}
        </p>
      )}
      <div className="mod-actions">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || configured !== true}
          onClick={() => void remove()}
        >
          Remove key
        </Button>
      </div>
    </div>
  );
}

export function modSettingsPages(mods: ModInfo[]): SettingsPageDef[] {
  return mods.map((mod) => ({
    id: `mod:${mod.manifest.id}`,
    modId: mod.manifest.id,
    title: mod.manifest.name,
    icon: Puzzle,
    group: "Mods",
    keywords: [mod.manifest.description],
    matches: (query) =>
      [...mod.views.settings, ...mod.views.panel].some((block) =>
        matchesQuery(block.type === "text" ? block.text : block.label, query),
      ),
  }));
}
