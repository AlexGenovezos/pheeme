import { call } from "../lib/ipc/call";

export interface ModConnection {
  id: string;
  name: string;
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string[];
  apiOrigins: string[];
}

export interface ModSecret {
  id: string;
  name: string;
  header: string;
  prefix: string;
  apiOrigins: string[];
  headers: Record<string, string>;
}

export type ModMailScope = "read.current" | "read.search" | "draft.create";

export interface ModManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: number;
  entry: string;
  description: string;
  commands: { id: string; title: string; shortcut: string | null }[];
  permissions: {
    network: string[];
    localNetwork?: string[];
    connections: ModConnection[];
    secrets?: ModSecret[];
    mail?: ModMailScope[];
  };
}

export type ModBlock =
  | { type: "text"; text: string }
  | { type: "button"; id: string; label: string; disabled: boolean }
  | { type: "toggle"; id: string; label: string; value: boolean }
  | { type: "input"; id: string; label: string; value: string }
  | {
      type: "textarea";
      id: string;
      label: string;
      value: string;
      placeholder?: string | null;
      rows?: number | null;
      submitLabel?: string | null;
    };

export interface ModInfo {
  manifest: ModManifest;
  enabled: boolean;
  running: boolean;
  error: string | null;
  views: { settings: ModBlock[]; panel: ModBlock[]; compact: ModBlock[]; compose?: ModBlock[] };
  source?: string | null;
}

export interface ModSnapshot {
  safeMode: boolean;
  mods: ModInfo[];
}
export interface PreparedMod {
  ticket: string;
  manifest: ModManifest;
  replacing: boolean;
}

export const listMods = () => call("list_mods");
export const prepareMod = (path: string) => call("prepare_mod_install", { path });
export const discardMod = (ticket: string) => call("discard_mod_install", { ticket });
export const installMod = (ticket: string) => call("install_mod", { ticket });
export const setModEnabled = (id: string, enabled: boolean) =>
  call("set_mod_enabled", { id, enabled });
export const removeMod = (id: string, keepPreferences: boolean) =>
  call("remove_mod", { id, keepPreferences });
export const modAction = (id: string, action: string, value: unknown = null) =>
  call("mod_action", { id, action, value });
export const connectionStatus = (id: string, connection: string) =>
  call("mod_connection_status", { id, connection });
export const connectMod = (id: string, connection: string, clientId: string) =>
  call("connect_mod", { id, connection, clientId });
export const disconnectMod = (id: string, connection: string) =>
  call("disconnect_mod", { id, connection });
export const secretStatus = (id: string, secret: string) =>
  call("mod_secret_status", { id, secret });
export const setModSecret = (id: string, secret: string, value: string) =>
  call("set_mod_secret", { id, secret, value });
export const clearModSecret = (id: string, secret: string) =>
  call("clear_mod_secret", { id, secret });
export const setModMailContext = (accountId: string | null, threadId: string | null) =>
  call("set_mod_mail_context", { accountId, threadId });
