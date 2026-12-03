import type { Editor as TipTap } from "@tiptap/react";

export interface ComposeInsertPayload {
  text: string;
  replace: boolean;
}

type InsertHandler = (payload: ComposeInsertPayload) => void;

const targets = new Map<number, InsertHandler>();
let activeId: number | null = null;

export function registerComposeTarget(id: number, handler: InsertHandler) {
  targets.set(id, handler);
  activeId = id;
  return () => {
    targets.delete(id);
    if (activeId === id) {
      const remaining = [...targets.keys()];
      activeId = remaining.length ? remaining[remaining.length - 1] : null;
    }
  };
}

export function activateComposeTarget(id: number) {
  if (targets.has(id)) activeId = id;
}

export function applyComposeInsert(payload: ComposeInsertPayload): boolean {
  const all = [...targets.values()];
  const target = (activeId !== null ? targets.get(activeId) : undefined) ?? all[all.length - 1];
  if (!target) return false;
  target(payload);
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
