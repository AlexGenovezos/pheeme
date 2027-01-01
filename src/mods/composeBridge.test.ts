import { Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { expect, test, vi } from "vitest";
import { SignatureNode } from "../compose/SignatureNode";
import { signatureBlock } from "../compose/signatures";
import {
  applyComposeInsert,
  composeBodyText,
  fitActionText,
  insertIntoComposeEditor,
  issueInsertToken,
  registerComposeTarget,
  revokeInsertToken,
} from "./composeBridge";

test("an insert lands only in the composer whose click issued its token, once", () => {
  const a = vi.fn(() => true);
  const b = vi.fn(() => true);
  const stopA = registerComposeTarget(1, a);
  const stopB = registerComposeTarget(2, b);
  const answer = (modId: string, insertToken: string) =>
    applyComposeInsert({ modId, insertToken, text: "Hi", replace: false });

  // Not in answer to a click, or with another mod's token: dropped.
  expect(answer("ai", "made-up")).toBe(false);
  const fromA = issueInsertToken("ai", 1, null);
  expect(answer("other", fromA)).toBe(false);

  // Run in A, A closes, run twice in B: A's late answer lands nowhere, B's land in B.
  stopA();
  const b1 = issueInsertToken("ai", 2, null);
  const b2 = issueInsertToken("ai", 2, null);
  expect(answer("ai", fromA)).toBe(false);
  expect(answer("ai", b1)).toBe(true);
  expect(answer("ai", b1)).toBe(false);
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledTimes(1);
  expect(b).toHaveBeenCalledWith({ text: "Hi", replace: false }, null);

  // A failed run's token is revoked.
  revokeInsertToken(b2);
  expect(answer("ai", b2)).toBe(false);
  stopB();
});

test("a long draft is cut to what Rust accepts, counted in UTF-8 bytes", () => {
  const value = (currentText: string) => ({ currentText, insertToken: "0".repeat(36) });
  const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
  const short = "Thanks, see you then.";
  expect(fitActionText(short, value)).toBe(short);
  // 9,000 CJK characters are 27,000 bytes: over the 24 KiB cap though under 12,000 characters.
  const cut = fitActionText("語".repeat(9000), value);
  expect(cut.length).toBeLessThan(9000);
  expect(bytes(value(cut))).toBeLessThanOrEqual(24 * 1024);
  expect(bytes(value(cut + "語"))).toBeGreaterThan(24 * 1024);
});

test("a mod reads each list item and line on a line of its own", () => {
  const editor = new Editor({
    extensions: [StarterKit, SignatureNode],
    content: `<p>Bring:<br>today</p><ul><li><p>Milk</p></li><li><p>Eggs</p></li></ul><blockquote><p>One</p><p>Two</p></blockquote>${signatureBlock("<b>Me</b>")}`,
  });
  expect(composeBodyText(editor)).toBe("Bring:\ntoday\nMilk\nEggs\nOne\nTwo");
  editor.destroy();
});

test("a mod's answer never overwrites edits made meanwhile, nor the signature", () => {
  const editor = new Editor({
    extensions: [StarterKit, SignatureNode],
    content: `<p>Draft</p>${signatureBlock("<b>Me</b>")}`,
  });
  const signed = () => editor.getHTML().includes("<b>Me</b>");

  const polish = (before: typeof editor.state.doc | null) =>
    insertIntoComposeEditor(editor, { text: "Polished", replace: true }, before);

  // The user edited after clicking, if only the formatting: the replacement is refused.
  const clicked = editor.state.doc;
  editor.chain().selectAll().toggleBold().run();
  expect(polish(clicked)).toBe(false);
  expect(composeBodyText(editor)).toBe("Draft");
  // The mod got only part of the draft: refused.
  expect(polish(null)).toBe(false);
  // Unchanged: replaced, signature kept.
  expect(polish(editor.state.doc)).toBe(true);
  expect(composeBodyText(editor)).toBe("Polished");
  expect(signed()).toBe(true);

  // An insert over a selection that takes in the signature goes before it instead.
  editor.commands.selectAll();
  expect(insertIntoComposeEditor(editor, { text: "Added", replace: false }, null)).toBe(true);
  expect(signed()).toBe(true);
  expect(composeBodyText(editor)).toContain("Added");

  // Also a signature quoted into the body.
  editor.commands.setContent(`<p>Hi</p>${signatureBlock("<b>Me</b>")}`);
  editor.chain().selectAll().toggleBlockquote().run();
  expect(editor.state.doc.firstChild?.type.name).toBe("blockquote");
  expect(signed()).toBe(true);
  // A replacement would take the quoted signature with it: refused.
  expect(polish(editor.state.doc)).toBe(false);
  expect(signed()).toBe(true);
  editor.commands.selectAll();
  expect(insertIntoComposeEditor(editor, { text: "Added", replace: false }, null)).toBe(true);
  expect(signed()).toBe(true);
  editor.destroy();
});
