// Signatures: each account's choice for new messages and for replies/forwards (its Gmail signature, one of its
// own, or none), and the Gmail signatures themselves, kept from the last fetch so a compose panel opens with one
// at once, offline too. Settings › Signatures edits them; the compose store puts the chosen one in the body.
// The choices live in the app's database (so AI assistants' drafts are signed the same way), mirrored in
// localStorage so a panel opened before they load still has them.
import { create } from "zustand";
import { dismissToast, toast } from "../components/ui/Toast";
import { readJson, writeJson } from "../lib/storage";
import {
  type CommandError,
  getSignatureSettings,
  gmailSignature,
  type SavedSignature,
  setSignatureSettings,
  toCommandError,
} from "../lib/tauri";
import { sameAddress, useSendAs } from "./sendAs";

export type { SavedSignature };
export type SignatureChoice = "gmail" | "custom" | "none";

export interface AccountSignatures {
  newMessages: SignatureChoice;
  replies: SignatureChoice;
  /** Legacy single custom signature (editor HTML), synced with the first item for compatibility. */
  custom: string;
  /** Named custom signatures saved for this account. */
  items: SavedSignature[];
  /** Which saved signature id is used when `newMessages === "custom"`. */
  newMessageId: string | null;
  /** Which saved signature id is used when `replies === "custom"`. */
  replyId: string | null;
}

export const DEFAULT_SIGNATURES: AccountSignatures = {
  newMessages: "gmail",
  replies: "gmail",
  custom: "",
  items: [],
  newMessageId: null,
  replyId: null,
};

/** One signature the compose panel's menu offers. */
export interface SignatureOption {
  /** `"gmail"` or `"custom:<id>"`. */
  key: string;
  label: string;
  html: string;
}

export interface GmailSignature {
  /** From the last fetch: HTML, `null` for none set in Gmail, `undefined` when never fetched. */
  html?: string | null;
  loading: boolean;
  /** The last fetch failed (`missing_scope`: sign in again and allow Gmail settings). */
  error?: CommandError;
}

/** What a compose panel is for, as far as signatures go. */
export type SignatureUse = "new" | "reply";

const SETTINGS_KEY = "pheeme.signatures";
const GMAIL_KEY = "pheeme.gmail-signatures";

function readRecord<T>(key: string): Record<string, T> {
  const parsed = readJson(key);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, T>) : {};
}

const CHOICES: readonly SignatureChoice[] = ["gmail", "custom", "none"];
const choice = (v: unknown, fallback: SignatureChoice) =>
  CHOICES.includes(v as SignatureChoice) ? (v as SignatureChoice) : fallback;

const parseItems = (raw: unknown): SavedSignature[] => {
  if (!Array.isArray(raw)) return [];
  const out: SavedSignature[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Partial<SavedSignature>;
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof item.name === "string" ? item.name : "",
      html: typeof item.html === "string" ? item.html : "",
    });
  }
  return out;
};

const parseSettings = (raw: Partial<AccountSignatures> | null | undefined): AccountSignatures => {
  const legacyCustom = typeof raw?.custom === "string" ? raw.custom : "";
  const parsedItems = parseItems(raw?.items);
  // Migrate an existing single custom signature into a named item so it can be edited/removed/switched.
  const items =
    parsedItems.length > 0
      ? parsedItems
      : legacyCustom
        ? [{ id: "default", name: "My signature", html: legacyCustom }]
        : [];
  const validId = (v: unknown) =>
    typeof v === "string" && items.some((i) => i.id === v) ? v : null;
  const newMessageId = validId(raw?.newMessageId) ?? items[0]?.id ?? null;
  const replyId = validId(raw?.replyId) ?? items[0]?.id ?? null;
  return {
    newMessages: choice(raw?.newMessages, DEFAULT_SIGNATURES.newMessages),
    replies: choice(raw?.replies, DEFAULT_SIGNATURES.replies),
    custom: items.find((i) => i.id === newMessageId)?.html ?? items[0]?.html ?? legacyCustom,
    items,
    newMessageId,
    replyId,
  };
};

let nextSigSeq = 1;
const makeSignatureId = (existing: SavedSignature[]) => {
  const used = new Set(existing.map((s) => s.id));
  const base =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `sig-${Date.now()}-${nextSigSeq++}`;
  if (!used.has(base)) return base;
  while (used.has(`sig-${nextSigSeq}`)) nextSigSeq += 1;
  return `sig-${nextSigSeq++}`;
};

function readSettings(): Record<string, AccountSignatures> {
  const out: Record<string, AccountSignatures> = {};
  for (const [id, raw] of Object.entries(readRecord<Partial<AccountSignatures>>(SETTINGS_KEY)))
    out[id] = parseSettings(raw);
  return out;
}

function readGmail(): Record<string, GmailSignature> {
  const out: Record<string, GmailSignature> = {};
  for (const [id, html] of Object.entries(readRecord<unknown>(GMAIL_KEY)))
    if (typeof html === "string" || html === null) out[id] = { html, loading: false };
  return out;
}

const textOf = (html: string) => {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return (doc.body.textContent ?? "").replace(/ /g, " ").trim();
};

/** Whether `html` shows anything: text, or an image (a logo-only signature). */
export function hasContent(html: string | null | undefined): html is string {
  if (!html) return false;
  if (textOf(html)) return true;
  return /<img\b/i.test(html);
}

/**
 * The block a signature takes in a message body; the editor keeps it as one piece (`SignatureNode`).
 * The HTML is only balanced here: the editor is the only place it is drawn or turned into what is sent, and
 * `SignatureNode` sanitizes it there (`signatureClean.ts`), so DOMPurify loads with the editor, not at launch.
 * Balancing keeps a stray `</div>` from closing the block early and turning the rest into body text; a
 * `template`'s content is inert, so parsing it runs nothing and loads nothing.
 */
export const SIGNATURE_OPEN = '<div class="gmail_signature" data-smartmail="gmail_signature">';
export const signatureBlock = (html: string) => `${SIGNATURE_OPEN}${balanced(html)}</div>`;

function balanced(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.innerHTML;
}

/** A fresh body: an empty line to type on, then the signature. Empty without one. */
export const bodyWithSignature = (html: string | null) =>
  html ? `<p></p>${signatureBlock(html)}` : "";

/**
 * Whether a `div.gmail_signature` is the message's own signature block: at the top of the body, or inside plain
 * `div`s only (Gmail on the web wraps the body in one). One inside a quote, a table, a list or another signature
 * came with someone else's mail and is ordinary content.
 */
export function isOwnSignatureBlock(el: Element): boolean {
  for (let up = el.parentElement; up; up = up.parentElement) {
    if (up.tagName === "BODY" || up.tagName === "HTML") continue;
    if (up.tagName !== "DIV") return false;
    if (up.matches(".gmail_quote, .gmail_attr, .gmail_signature, .gmail_extra")) return false;
  }
  return true;
}

/** `html` without its signature block, for telling whether anything was typed. */
export function withoutSignature(html: string): string {
  if (!html.includes("gmail_signature")) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.body.querySelectorAll(".gmail_signature").forEach((el) => el.remove());
  return doc.body.innerHTML;
}

interface SignatureState {
  settings: Record<string, AccountSignatures>;
  gmail: Record<string, GmailSignature>;
  /** The account's choices (defaults when it has none saved). */
  forAccount(accountId: string): AccountSignatures;
  update(accountId: string, change: Partial<AccountSignatures>): void;
  /** Add a new named custom signature for an account and return it. */
  addSignature(accountId: string, name: string, html?: string): SavedSignature;
  /** Update the name or HTML of an existing saved signature. */
  updateSignature(
    accountId: string,
    id: string,
    change: Partial<Pick<SavedSignature, "name" | "html">>,
  ): void;
  /** Delete a saved signature, updating defaults if they pointed to it. */
  removeSignature(accountId: string, id: string): void;
  /**
   * Read the accounts' saved choices from the app. An account with none saved there yet takes the ones this
   * window kept in localStorage (from before they moved), so nothing is lost.
   */
  loadSaved(accountIds: string[]): Promise<void>;
  /** Fetch the account's Gmail signature again. Resolves once it's known (or the fetch failed). */
  refreshGmail(accountId: string): Promise<void>;
  /**
   * Fetch it once per session. An account that starts no message with it still offers it in the compose menu, but
   * isn't waited for. Nor is one that failed, fetched again: offline that takes half a minute, and an open message
   * fills the signature in when it comes.
   */
  refreshGmailOnce(accountId: string): Promise<void>;
  /**
   * The signature to start a message with, or `null` for none. With Gmail's chosen, a message `from` one of
   * the account's aliases takes that alias's Gmail signature.
   */
  signatureFor(accountId: string, use: SignatureUse, from?: string | null): string | null;
  /** All selectable non-empty signatures (Gmail/alias + custom) for this account & From address. */
  availableFor(accountId: string, from?: string | null): SignatureOption[];
}

const inflight = new Map<string, Promise<void>>();
/** Accounts whose Gmail signature was fetched this session. */
const fetched = new Set<string>();

/** Most signatures an account can have (`MAX_ITEMS` in `compose/signatures.rs`). */
export const MAX_SIGNATURES = 50;

/** The save under way per account, and the newest choices waiting for it. */
const saving = new Map<string, Promise<void>>();
const unsaved = new Map<string, AccountSignatures>();
/** The notice about an account's last save, while that one failed. */
const failedSave = new Map<string, number>();

/** Save an account's choices, one write at a time so an older one never lands last. */
function save(accountId: string, settings: AccountSignatures): Promise<void> {
  unsaved.set(accountId, settings);
  const running = saving.get(accountId);
  if (running) return running;
  const run = (async () => {
    for (let next = unsaved.get(accountId); next; next = unsaved.get(accountId)) {
      unsaved.delete(accountId);
      let error: CommandError | null = null;
      try {
        await setSignatureSettings(accountId, next);
      } catch (e) {
        error = toCommandError(e);
      }
      const shown = failedSave.get(accountId);
      if (shown !== undefined) dismissToast(shown);
      failedSave.delete(accountId);
      if (error)
        failedSave.set(
          accountId,
          toast({
            title: "Your signatures aren't saved",
            description: error.message,
            tone: "danger",
            duration: 0,
          }),
        );
    }
    saving.delete(accountId);
  })();
  saving.set(accountId, run);
  return run;
}

export const useSignatures = create<SignatureState>((set, get) => ({
  settings: readSettings(),
  gmail: readGmail(),

  forAccount: (accountId) => get().settings[accountId] ?? DEFAULT_SIGNATURES,

  update(accountId, change) {
    const normalized = parseSettings({ ...get().forAccount(accountId), ...change });
    const settings = { ...get().settings, [accountId]: normalized };
    writeJson(SETTINGS_KEY, settings);
    set({ settings });
    void save(accountId, normalized);
  },

  addSignature(accountId, name, html = "") {
    const current = get().forAccount(accountId);
    const item: SavedSignature = {
      id: makeSignatureId(current.items),
      name: name.trim() || `Signature ${current.items.length + 1}`,
      html,
    };
    const items = [...current.items, item];
    get().update(accountId, {
      items,
      newMessageId: current.newMessageId ?? item.id,
      replyId: current.replyId ?? item.id,
    });
    return item;
  },

  updateSignature(accountId, id, change) {
    const current = get().forAccount(accountId);
    const items = current.items.map((item) => (item.id === id ? { ...item, ...change } : item));
    get().update(accountId, { items });
  },

  removeSignature(accountId, id) {
    const current = get().forAccount(accountId);
    const items = current.items.filter((item) => item.id !== id);
    const fallbackId = items[0]?.id ?? null;
    const newMessageId = current.newMessageId === id ? fallbackId : current.newMessageId;
    const replyId = current.replyId === id ? fallbackId : current.replyId;
    get().update(accountId, {
      items,
      newMessageId,
      replyId,
      newMessages:
        current.newMessages === "custom" && items.length === 0 ? "none" : current.newMessages,
      replies: current.replies === "custom" && items.length === 0 ? "none" : current.replies,
      custom: items.length === 0 ? "" : current.custom,
    });
  },

  async loadSaved(accountIds) {
    await Promise.all(
      accountIds.map(async (id) => {
        while (saving.has(id)) await saving.get(id);
        if (failedSave.has(id)) return; // what's here is newer than what the app has
        const local = get().settings[id];
        try {
          const saved = await getSignatureSettings(id);
          if (get().settings[id] !== local) return; // changed meanwhile, and saved since
          if (saved) {
            const settings = { ...get().settings, [id]: parseSettings(saved) };
            writeJson(SETTINGS_KEY, settings);
            set({ settings });
          } else if (local) await save(id, local);
        } catch (e) {
          console.warn("couldn't load signature settings", e);
        }
      }),
    );
  },

  refreshGmail(accountId) {
    const running = inflight.get(accountId);
    if (running) return running;
    const patch = (change: Partial<GmailSignature>) =>
      set((s) => ({
        gmail: {
          ...s.gmail,
          [accountId]: { ...(s.gmail[accountId] ?? { loading: false }), ...change },
        },
      }));
    fetched.add(accountId);
    patch({ loading: true });
    const run = gmailSignature(accountId).then(
      (html) => {
        patch({ html, loading: false, error: undefined });
        const cached: Record<string, string | null> = {};
        for (const [id, g] of Object.entries(get().gmail))
          if (g.html !== undefined) cached[id] = g.html;
        writeJson(GMAIL_KEY, cached);
      },
      (e: unknown) => {
        fetched.delete(accountId); // the next message tries again
        patch({ loading: false, error: toCommandError(e) });
      },
    );
    const done = run.finally(() => inflight.delete(accountId));
    inflight.set(accountId, done);
    return done;
  },

  refreshGmailOnce(accountId) {
    const prefs = get().forAccount(accountId);
    const used = prefs.newMessages === "gmail" || prefs.replies === "gmail";
    const failed = get().gmail[accountId]?.error !== undefined;
    const run = fetched.has(accountId) ? inflight.get(accountId) : get().refreshGmail(accountId);
    return failed || !used || !run ? Promise.resolve() : run;
  },

  signatureFor(accountId, use, from) {
    const prefs = get().forAccount(accountId);
    const picked = use === "new" ? prefs.newMessages : prefs.replies;
    const alias = useSendAs
      .getState()
      .lists[accountId]?.find((a) => !a.isPrimary && sameAddress(a.email, from));
    const customId = use === "new" ? prefs.newMessageId : prefs.replyId;
    const customHtml =
      prefs.items.find((i) => i.id === customId)?.html ?? prefs.items[0]?.html ?? prefs.custom;
    const html =
      picked === "gmail"
        ? alias
          ? alias.signature
          : get().gmail[accountId]?.html
        : picked === "custom"
          ? customHtml
          : null;
    return hasContent(html) ? html : null;
  },

  availableFor(accountId, from) {
    const prefs = get().forAccount(accountId);
    const out: SignatureOption[] = [];
    const alias = useSendAs
      .getState()
      .lists[accountId]?.find((a) => !a.isPrimary && sameAddress(a.email, from));
    const gmailHtml = alias ? alias.signature : get().gmail[accountId]?.html;
    if (hasContent(gmailHtml)) {
      out.push({
        key: "gmail",
        label: alias ? `Gmail (${alias.email})` : "Gmail signature",
        html: gmailHtml,
      });
    }
    for (const item of prefs.items) {
      if (!hasContent(item.html)) continue;
      out.push({
        key: `custom:${item.id}`,
        label: item.name.trim() || "Untitled signature",
        html: item.html,
      });
    }
    return out;
  },
}));

/** Test helper: re-read what's stored. */
export function __resetSignaturesForTests() {
  inflight.clear();
  fetched.clear();
  saving.clear();
  unsaved.clear();
  failedSave.clear();
  useSignatures.setState({ settings: readSettings(), gmail: readGmail() });
}
