import type { Node as Doc } from "@tiptap/pm/model";
import type { Editor as TipTap } from "@tiptap/react";

export interface ComposeInsertPayload {
  text: string;
  replace: boolean;
}

/**
 * `before` is the document when the mod was clicked, or null when the mod got only part of the
 * draft; a replacement applies only over that same document.
 */
type InsertHandler = (payload: ComposeInsertPayload, before: Doc | null) => boolean;

const targets = new Map<number, InsertHandler>();
/**
 * One per click on a mod's compose button: the mod hands the token back with its answer, which
 * lands in that click's window, once. Gone with the window, so a late answer lands nowhere.
 */
const tokens = new Map<string, { modId: string; windowId: number; before: Doc | null }>();

export function registerComposeTarget(id: number, handler: InsertHandler) {
  targets.set(id, handler);
  return () => {
    targets.delete(id);
    for (const [token, grant] of tokens) if (grant.windowId === id) tokens.delete(token);
  };
}

export function issueInsertToken(modId: string, windowId: number, before: Doc | null): string {
  const token = crypto.randomUUID();
  tokens.set(token, { modId, windowId, before });
  return token;
}

/** The run failed, so no answer is coming. */
export function revokeInsertToken(token: string) {
  tokens.delete(token);
}

export function applyComposeInsert(
  payload: ComposeInsertPayload & { modId: string; insertToken: string },
): boolean {
  const grant = tokens.get(payload.insertToken);
  if (!grant || grant.modId !== payload.modId) return false;
  tokens.delete(payload.insertToken);
  const target = targets.get(grant.windowId);
  if (!target) return false;
  return target({ text: payload.text, replace: payload.replace }, grant.before);
}

const MAX_ACTION_BYTES = 24 * 1024; // Rust's cap on an action value, as JSON
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** The longest start of `text` that keeps the action `withText(text)` under Rust's cap. */
export function fitActionText(text: string, withText: (text: string) => unknown): string {
  const fits = (n: number) => jsonBytes(withText(text.slice(0, n))) <= MAX_ACTION_BYTES;
  if (fits(text.length)) return text;
  let [lo, hi] = [0, text.length];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[lo - 1] ?? "") ? lo - 1 : lo);
}

function paragraphsOf(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) =>
      line.length > 0
        ? { type: "paragraph", content: [{ type: "text", text: line }] }
        : { type: "paragraph" },
    );
}

/** Read plain body text from a TipTap compose editor, a line per paragraph, list item and line break, omitting any signature node. */
export function composeBodyText(editor: TipTap): string {
  const parts: string[] = [];
  editor.state.doc.forEach((node) => {
    if (node.type.name === "signature") return;
    parts.push(
      node.textBetween(0, node.content.size, "\n", (leaf) =>
        leaf.type.name === "hardBreak" ? "\n" : "",
      ),
    );
  });
  return parts.join("\n").trim();
}

/**
 * Insert or replace plain text in a TipTap compose editor, never touching the signature. A
 * replacement applies only while the document is still `before`: not after the user edited it
 * meanwhile, nor when the mod got only the start of a long draft (`before` null), nor over a
 * signature quoted into the body.
 */
export function insertIntoComposeEditor(
  editor: TipTap,
  payload: ComposeInsertPayload,
  before: Doc | null,
): boolean {
  const { doc, selection } = editor.state;
  const nodes = paragraphsOf(payload.text);
  let bodyEnd = doc.content.size;
  doc.forEach((node, offset) => {
    if (node.type.name === "signature") bodyEnd = Math.min(bodyEnd, offset);
  });
  if (payload.replace) {
    if (!before || !doc.eq(before)) return false;
    // A signature quoted into the body would go with it.
    let quoted = false;
    doc.nodesBetween(0, bodyEnd, (node) => {
      quoted ||= node.type.name === "signature";
    });
    if (quoted) return false;
    editor.chain().focus().insertContentAt({ from: 0, to: bodyEnd }, nodes).run();
    return true;
  }
  // A selection reaching the signature (also one quoted into the body) isn't typed over.
  let signed = selection.to > bodyEnd;
  doc.nodesBetween(selection.from, selection.to, (node) => {
    signed ||= node.type.name === "signature";
  });
  if (signed)
    editor.chain().focus().insertContentAt(Math.min(selection.from, bodyEnd), nodes).run();
  else editor.chain().focus().insertContent(nodes).run();
  return true;
}
