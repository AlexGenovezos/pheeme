import { EditorContent, useEditor, type Editor as TipTap } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect, useLayoutEffect, useRef } from "react";
import { FormatBar } from "./FormatBar";
import { FORMATTING } from "./formatting";
import { InlineImageNode } from "./InlineImageNode";
import { pastedFiles } from "./paste";
import { BODY_REPORT_MS, registerBodyFlush } from "./pendingBody";
import { SignatureNode } from "./SignatureNode";

/** What TipTap gives back for an empty document; stored as "" so a blank message stays blank. */
const EMPTY = "<p></p>";
/**
 * Marks a change that fills in what the message would have started with had it been known (a signature fetched
 * after the panel opened): not the user's edit, so not one to undo.
 */
const FILL_IN = "pheeme-fill-in";

/** What the compose panel does for the editor: files pasted into it, and the images its text shows. */
export interface EditorFiles {
  /** Files pasted into the text (a screenshot, say). */
  paste(files: File[]): void;
  /** Where to read the image a `cid:` URL names. */
  image(contentId: string): Promise<string | null>;
}

/**
 * The message body's editor: rich text with Gmail's formatting (`formatting.ts`: fonts, sizes, colours, alignment,
 * indenting, quotes, lists, links) and pasted images, as HTML. The body (`EditorBody`) and its formatting bar
 * (`EditorToolbar`) render apart, so the bar can sit above the footer.
 */
export function useComposeEditor(
  initialHtml: string,
  /** `fillIn` when the change only filled in what the message starts with (`replaceSignature`'s `fillIn`). */
  onChange: (html: string, fillIn: boolean) => void,
  label = "Message",
  files?: EditorFiles,
  /**
   * A compose panel's id: its edits are then reported to `onChange` a moment after the last key, not on every
   * key, and `flushBody(id)` reports at once (see `pendingBody.ts`). Without one, every edit is reported as it is made.
   */
  panelId?: number,
) {
  const changed = useRef(onChange);
  const handlers = useRef(files);
  useEffect(() => {
    changed.current = onChange;
    handlers.current = files;
  }, [onChange, files]);
  // What is typed and not yet reported: the editor to read it from, and the timer that will.
  const pending = useRef<{ editor: TipTap; timer: ReturnType<typeof setTimeout> } | null>(null);
  const flush = useRef(() => {});
  useLayoutEffect(() => {
    flush.current = () => {
      const waiting = pending.current;
      if (!waiting) return;
      clearTimeout(waiting.timer);
      pending.current = null;
      if (waiting.editor.isDestroyed) return;
      const html = waiting.editor.getHTML();
      changed.current(html === EMPTY ? "" : html, false);
    };
  }, []);
  useLayoutEffect(() => {
    if (panelId === undefined) return;
    const unregister = registerBodyFlush(panelId, () => flush.current());
    // Layout cleanups run before the editor is destroyed: what is typed is handed over on the way out.
    return () => {
      flush.current();
      unregister();
    };
  }, [panelId]);
  return useEditor({
    extensions: [
      StarterKit.configure({
        heading: false,
        codeBlock: false,
        code: false,
        horizontalRule: false,
        link: { openOnClick: false, autolink: true, defaultProtocol: "https" },
      }),
      ...FORMATTING,
      SignatureNode,
      // `resolve` reads the ref when an image's node view asks, never during render.
      // oxlint-disable-next-line react/refs
      InlineImageNode.configure({
        resolve: (contentId) => handlers.current?.image(contentId) ?? Promise.resolve(null),
      }),
    ],
    content: initialHtml,
    editorProps: {
      attributes: { class: "compose-editor__content", "aria-label": label },
      // A paste of only files (a screenshot) goes to the panel, which puts images in the text and attaches the
      // rest; handled here so ProseMirror doesn't try to read it as text.
      handlePaste: (_view, event) => {
        const pasted = pastedFiles(event.clipboardData);
        if (pasted.length === 0) return false;
        handlers.current?.paste(pasted);
        return true;
      },
    },
    onUpdate: ({ editor: e, transaction }) => {
      const fillIn = transaction.getMeta(FILL_IN) === true;
      if (panelId === undefined || fillIn) {
        // A fill-in is reported as it happens, after anything typed before it.
        flush.current();
        const html = e.getHTML();
        changed.current(html === EMPTY ? "" : html, fillIn);
        return;
      }
      if (pending.current) clearTimeout(pending.current.timer);
      pending.current = { editor: e, timer: setTimeout(() => flush.current(), BODY_REPORT_MS) };
    },
  });
}

/** Take the images whose `cid:` names one of `contentIds` out of the text (their files couldn't be staged). */
export function removeImages(editor: TipTap, contentIds: string[]) {
  const srcs = new Set(contentIds.map((id) => `cid:${id}`));
  editor.commands.command(({ tr, state }) => {
    const found: Array<{ from: number; to: number }> = [];
    state.doc.descendants((node, pos) => {
      if (node.type.name === "inlineImage" && srcs.has(String(node.attrs.src)))
        found.push({ from: pos, to: pos + node.nodeSize });
    });
    for (const { from, to } of found.reverse()) tr.delete(from, to);
    // Not an edit to undo: undoing it would bring back an image that has no file.
    tr.setMeta("addToHistory", false);
    return found.length > 0;
  });
}

/**
 * Put `html` in place of the body's signature (or after the body when it has none); `null` removes it. `fillIn`
 * when it is what the message would have started with: kept out of Undo and reported as a fill-in.
 */
export function replaceSignature(editor: TipTap, html: string | null, opts?: { fillIn?: boolean }) {
  editor.commands.command(({ tr, state }) => {
    if (opts?.fillIn) tr.setMeta("addToHistory", false).setMeta(FILL_IN, true);
    let at: { from: number; to: number } | null = null;
    state.doc.forEach((node, offset) => {
      if (!at && node.type.name === "signature") at = { from: offset, to: offset + node.nodeSize };
    });
    const range = at as { from: number; to: number } | null;
    const signature = html ? state.schema.nodes.signature.create({ html }) : null;
    if (range && signature) tr.replaceWith(range.from, range.to, signature);
    else if (range) {
      // With the empty line the editor keeps after it, or switching back and forth would add one each time.
      const after = state.doc.resolve(range.to).nodeAfter;
      const line = after?.type.name === "paragraph" && after.content.size === 0;
      const last = after && range.to + after.nodeSize === state.doc.content.size;
      tr.delete(range.from, line && last && range.from > 0 ? state.doc.content.size : range.to);
    } else if (signature) tr.insert(state.doc.content.size, signature);
    return true;
  });
}

/** The HTML of the body's signature, or `null` when it has none. */
export function signatureOf(editor: TipTap): string | null {
  let html: string | null = null;
  editor.state.doc.forEach((node) => {
    if (html === null && node.type.name === "signature") html = String(node.attrs.html);
  });
  return html;
}

export function EditorBody({
  editor,
  focusSeq,
  inert,
}: {
  editor: TipTap | null;
  focusSeq: number;
  inert?: boolean;
}) {
  useEffect(() => {
    if (!inert && focusSeq > 0) editor?.commands.focus("start");
  }, [editor, focusSeq, inert]);
  return <EditorContent editor={editor} className="compose-editor" inert={inert} />;
}

export function EditorToolbar({ editor }: { editor: TipTap | null }) {
  return editor ? <FormatBar editor={editor} /> : null;
}
