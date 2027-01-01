// Signatures: each account's choice for new messages and for replies/forwards (its Gmail signature, one of its
// own, or none), and the Gmail signatures themselves, kept from the last fetch so a compose panel opens with one
// at once, offline too. Settings › Compose edits them; the compose store puts the chosen one in the body.
// The choices live in the app's database (so AI assistants' drafts are signed the same way), mirrored in
// localStorage so a panel opened before they load still has them.
import { create } from "zustand";
import { readJson, writeJson } from "../lib/storage";
import {
  type CommandError,
  getSignatureSettings,
  gmailSignature,
  setSignatureSettings,
  toCommandError,
} from "../lib/tauri";
import { sameAddress, useSendAs } from "./sendAs";

export type SignatureChoice = "gmail" | "custom" | "none";

export interface AccountSignatures {
  newMessages: SignatureChoice;
  replies: SignatureChoice;
  /** The account's own signature (editor HTML), used where `custom` is chosen. */
  custom: string;
}

export const DEFAULT_SIGNATURES: AccountSignatures = {
  newMessages: "gmail",
  replies: "gmail",
  custom: "",
};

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

const parseSettings = (raw: Partial<AccountSignatures> | null | undefined): AccountSignatures => ({
  newMessages: choice(raw?.newMessages, DEFAULT_SIGNATURES.newMessages),
  replies: choice(raw?.replies, DEFAULT_SIGNATURES.replies),
  custom: typeof raw?.custom === "string" ? raw.custom : "",
});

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
  /**
   * Read the accounts' saved choices from the app. An account with none saved there yet takes the ones this
   * window kept in localStorage (from before they moved), so nothing is lost.
   */
  loadSaved(accountIds: string[]): Promise<void>;
  /** Fetch the account's Gmail signature again. Resolves once it's known (or the fetch failed). */
  refreshGmail(accountId: string): Promise<void>;
  /**
   * Fetch it once per session, when the account uses it. One that failed is fetched again, but not waited for:
   * offline that takes half a minute, and an open message fills the signature in when it comes.
   */
  refreshGmailOnce(accountId: string): Promise<void>;
  /**
   * The signature to start a message with, or `null` for none. With Gmail's chosen, a message `from` one of
   * the account's aliases takes that alias's Gmail signature.
   */
  signatureFor(accountId: string, use: SignatureUse, from?: string | null): string | null;
}

const inflight = new Map<string, Promise<void>>();
/** Accounts whose Gmail signature was fetched this session. */
const fetched = new Set<string>();

export const useSignatures = create<SignatureState>((set, get) => ({
  settings: readSettings(),
  gmail: readGmail(),

  forAccount: (accountId) => get().settings[accountId] ?? DEFAULT_SIGNATURES,

  update(accountId, change) {
    const settings = {
      ...get().settings,
      [accountId]: { ...get().forAccount(accountId), ...change },
    };
    writeJson(SETTINGS_KEY, settings);
    set({ settings });
    setSignatureSettings(accountId, settings[accountId]).catch((e: unknown) =>
      console.warn("couldn't save signature settings", e),
    );
  },

  async loadSaved(accountIds) {
    const local = get().settings;
    // One changed in Settings meanwhile is newer than what was read, and on its way to the app.
    const unchanged = (id: string) => get().settings[id] === local[id];
    const loaded = await Promise.all(
      accountIds.map(async (id) => {
        try {
          const saved = await getSignatureSettings(id);
          if (saved) return [id, parseSettings(saved)] as const;
          if (local[id] && unchanged(id)) await setSignatureSettings(id, local[id]);
        } catch (e) {
          console.warn("couldn't load signature settings", e);
        }
        return null;
      }),
    );
    const settings = { ...get().settings };
    for (const entry of loaded) if (entry && unchanged(entry[0])) settings[entry[0]] = entry[1];
    writeJson(SETTINGS_KEY, settings);
    set({ settings });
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
    if (!used) return inflight.get(accountId) ?? Promise.resolve();
    const failed = get().gmail[accountId]?.error !== undefined;
    const run = fetched.has(accountId) ? inflight.get(accountId) : get().refreshGmail(accountId);
    return failed || !run ? Promise.resolve() : run;
  },

  signatureFor(accountId, use, from) {
    const prefs = get().forAccount(accountId);
    const picked = use === "new" ? prefs.newMessages : prefs.replies;
    const alias = useSendAs
      .getState()
      .lists[accountId]?.find((a) => !a.isPrimary && sameAddress(a.email, from));
    const html =
      picked === "gmail"
        ? alias
          ? alias.signature
          : get().gmail[accountId]?.html
        : picked === "custom"
          ? prefs.custom
          : null;
    return hasContent(html) ? html : null;
  },
}));

/** Test helper: re-read what's stored. */
export function __resetSignaturesForTests() {
  inflight.clear();
  fetched.clear();
  useSignatures.setState({ settings: readSettings(), gmail: readGmail() });
}
