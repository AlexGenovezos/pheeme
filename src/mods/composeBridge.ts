import type { Editor as TipTap } from "@tiptap/react";

export interface ComposeInsertPayload {
  text: string;
  replace: boolean;
}

type InsertHandler = (payload: ComposeInsertPayload) => void;

const targets = new Map<number, InsertHandler>();
/**
 * One per click on a mod's compose button: the mod hands the token back with its answer, which
 * lands in that click's window, once. Gone with the window, so a late answer lands nowhere.
 */
const tokens = new Map<string, { modId: string; windowId: number }>();

export function registerComposeTarget(id: number, handler: InsertHandler) {
  targets.set(id, handler);
  return () => {
    targets.delete(id);
    for (const [token, grant] of tokens) if (grant.windowId === id) tokens.delete(token);
  };
}

export function issueInsertToken(modId: string, windowId: number): string {
  const token = crypto.randomUUID();
  tokens.set(token, { modId, windowId });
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
  target({ text: payload.text, replace: payload.replace });
  return true;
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

/** Read plain body text from a TipTap compose editor, omitting any signature node. */
export function composeBodyText(editor: TipTap): string {
  const parts: string[] = [];
  editor.state.doc.forEach((node) => {
    if (node.type.name === "signature") return;
    parts.push(node.textContent);
  });
  return parts.join("\n").trim();
}

/** Insert or replace plain text in a TipTap compose editor while preserving any signature node. */
export function insertIntoComposeEditor(editor: TipTap, payload: ComposeInsertPayload) {
  const nodes = paragraphsOf(payload.text);
  if (payload.replace) {
    let bodyEnd = editor.state.doc.content.size;
    editor.state.doc.forEach((node, offset) => {
      if (node.type.name === "signature") bodyEnd = Math.min(bodyEnd, offset);
    });
    editor.chain().focus().insertContentAt({ from: 0, to: bodyEnd }, nodes).run();
    return;
  }
  editor.chain().focus().insertContent(nodes).run();
}
