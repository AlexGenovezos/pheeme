import { mockIPC } from "@tauri-apps/api/mocks";
import { beforeEach, expect, test, vi } from "vitest";
import { useToastStore } from "../components/ui/Toast";
import {
  __resetSignaturesForTests,
  bodyWithSignature,
  hasContent,
  useSignatures,
  withoutSignature,
} from "./signatures";

let fetches: string[];
let answer: (accountId: string) => unknown;

beforeEach(() => {
  localStorage.clear();
  __resetSignaturesForTests();
  fetches = [];
  answer = () => "<b>Me</b>";
  mockIPC((cmd, args) => {
    if (cmd !== "gmail_signature") return undefined;
    const accountId = String((args as { accountId: string }).accountId);
    fetches.push(accountId);
    return answer(accountId);
  });
});

const sig = () => useSignatures.getState();

test("new messages and replies use Gmail's signature until told otherwise", async () => {
  expect(sig().signatureFor("a1", "new")).toBeNull(); // not fetched yet
  await sig().refreshGmail("a1");
  expect(sig().signatureFor("a1", "new")).toBe("<b>Me</b>");
  expect(sig().signatureFor("a1", "reply")).toBe("<b>Me</b>");

  sig().update("a1", { custom: "<p>Cheers, Me</p>", replies: "custom", newMessages: "none" });
  expect(sig().signatureFor("a1", "new")).toBeNull();
  expect(sig().signatureFor("a1", "reply")).toBe("<p>Cheers, Me</p>");
  expect(sig().signatureFor("a2", "reply")).toBeNull(); // another account keeps its own choices
});

test("an empty own signature counts as none", () => {
  sig().update("a1", { custom: "<p></p>", newMessages: "custom" });
  expect(sig().signatureFor("a1", "new")).toBeNull();
  const [item] = sig().forAccount("a1").items;
  sig().updateSignature("a1", item.id, { html: '<p><img src="https://x/logo.png"></p>' });
  expect(sig().signatureFor("a1", "new")).toContain("logo.png");
});

test("choices and the last Gmail signature survive a relaunch", async () => {
  await sig().refreshGmail("a1");
  sig().update("a1", { replies: "none" });
  useSignatures.setState({ settings: {}, gmail: {} });
  __resetSignaturesForTests();
  expect(sig().forAccount("a1").replies).toBe("none");
  expect(sig().gmail.a1).toEqual({ html: "<b>Me</b>", loading: false });
});

test("a failed fetch keeps the signature it already had", async () => {
  await sig().refreshGmail("a1");
  answer = () => {
    throw { code: "missing_scope", message: "Insufficient Permission" };
  };
  await sig().refreshGmail("a1");
  expect(sig().gmail.a1.error?.code).toBe("missing_scope");
  expect(sig().signatureFor("a1", "new")).toBe("<b>Me</b>");
});

test("fetched once a session, and not waited for by accounts that don't use it", async () => {
  await sig().refreshGmailOnce("a1");
  await sig().refreshGmailOnce("a1");
  sig().update("a2", { newMessages: "none", replies: "custom" });
  answer = () => new Promise(() => {}); // never answers
  await sig().refreshGmailOnce("a2");
  expect(fetches).toEqual(["a1", "a2"]); // the compose menu still offers it
});

test("a fetch that failed is tried again next time, without making a reply wait for it", async () => {
  answer = () => {
    throw { code: "missing_scope", message: "Insufficient Permission" };
  };
  await sig().refreshGmailOnce("a1");
  let arrive!: (html: string) => void;
  answer = () => new Promise<string>((resolve) => (arrive = resolve));
  await sig().refreshGmailOnce("a1"); // settles though Gmail hasn't answered
  await sig().refreshGmailOnce("a1");
  expect(fetches).toEqual(["a1", "a1"]);
  arrive("<b>Me</b>");
  await vi.waitFor(() => expect(sig().signatureFor("a1", "reply")).toBe("<b>Me</b>"));
  expect(sig().gmail.a1.error).toBeUndefined();
});

test("the body: a line to type on, then the signature, which doesn't count as typing", () => {
  expect(bodyWithSignature(null)).toBe("");
  // Sanitizing happens where it is drawn (SignatureNode.test.ts), not here.
  const body = bodyWithSignature("<b>Me</b>");
  expect(body).toBe(
    '<p></p><div class="gmail_signature" data-smartmail="gmail_signature"><b>Me</b></div>',
  );
  expect(withoutSignature(body)).toBe("<p></p>");
  expect(hasContent("<p>&nbsp;</p>")).toBe(false);
});

test("a signature's stray closing tags stay inside its block", () => {
  const body = bodyWithSignature("<div>Me</div></div><p>Phone");
  expect(body).toBe(
    '<p></p><div class="gmail_signature" data-smartmail="gmail_signature"><div>Me</div><p>Phone</p></div>',
  );
  expect(withoutSignature(body)).toBe("<p></p>");
});

test("choices are saved in the app, and ones kept only in this window move there once", async () => {
  const saved: Record<string, unknown> = {
    a2: { newMessages: "none", replies: "custom", custom: "<p>From the app</p>" },
  };
  mockIPC((cmd, args) => {
    const { accountId, settings } = args as { accountId: string; settings?: unknown };
    if (cmd === "signature_settings") return saved[accountId] ?? null;
    if (cmd === "set_signature_settings") saved[accountId] = settings;
    return undefined;
  });
  // From before the move: only in localStorage.
  localStorage.setItem(
    "pheeme.signatures",
    JSON.stringify({ a1: { newMessages: "custom", replies: "gmail", custom: "<p>Old</p>" } }),
  );
  __resetSignaturesForTests();

  await sig().loadSaved(["a1", "a2", "a3"]);
  expect(saved.a1).toMatchObject({
    newMessages: "custom",
    replies: "gmail",
    custom: "<p>Old</p>",
    items: [{ id: "default", name: "My signature", html: "<p>Old</p>" }],
  });
  expect(sig().forAccount("a2").custom).toBe("<p>From the app</p>");
  expect(sig().signatureFor("a2", "reply")).toBe("<p>From the app</p>");
  expect(saved.a3).toBeUndefined(); // nothing to move, so defaults stay unsaved

  sig().update("a3", { newMessages: "none" });
  await Promise.resolve();
  expect(saved.a3).toMatchObject({ newMessages: "none", replies: "gmail", custom: "", items: [] });
  // The window keeps a copy for panels opened before the next load.
  expect(JSON.parse(localStorage.getItem("pheeme.signatures") ?? "{}").a2.custom).toBe(
    "<p>From the app</p>",
  );
});

test("saves go one at a time, newest last, and a failed one says so and isn't undone by a load", async () => {
  const sent: Array<{ name: string; settle(error?: unknown): void }> = [];
  mockIPC((cmd, args) => {
    if (cmd === "signature_settings") return { newMessages: "gmail", items: [] };
    if (cmd !== "set_signature_settings") return undefined;
    const { settings } = args as { settings: { items: Array<{ name: string }> } };
    return new Promise<void>((resolve, reject) =>
      sent.push({
        name: settings.items[0].name,
        settle: (error) => (error ? reject(error) : resolve()),
      }),
    );
  });
  const { id } = sig().addSignature("a1", "W");
  sig().updateSignature("a1", id, { name: "Wo" });
  sig().updateSignature("a1", id, { name: "Work" });
  expect(sent.map((s) => s.name)).toEqual(["W"]);
  sent[0].settle();
  await vi.waitFor(() => expect(sent.map((s) => s.name)).toEqual(["W", "Work"]));

  const loading = sig().loadSaved(["a1"]);
  sent[1].settle({ code: "invalid", message: "That signature is too long." });
  await loading;
  expect(sig().forAccount("a1").items[0].name).toBe("Work");
  const notices = () => useToastStore.getState().toasts.map((t) => t.description);
  expect(notices()).toEqual(["That signature is too long."]);

  sig().updateSignature("a1", id, { name: "Short" });
  sent[2].settle();
  await vi.waitFor(() => expect(notices()).toEqual([]));
});

test("multiple named signatures can be added, updated, selected per use, and removed", () => {
  const work = sig().addSignature("a1", "Work", "<p>Work</p>");
  const casual = sig().addSignature("a1", "Casual", "<p>Hi</p>");
  sig().update("a1", {
    newMessages: "custom",
    newMessageId: work.id,
    replies: "custom",
    replyId: casual.id,
  });
  expect(sig().signatureFor("a1", "new")).toBe("<p>Work</p>");
  expect(sig().signatureFor("a1", "reply")).toBe("<p>Hi</p>");
  expect(
    sig()
      .availableFor("a1")
      .map((o) => o.label),
  ).toEqual(["Work", "Casual"]);

  sig().updateSignature("a1", work.id, { name: "Office", html: "<p>Office</p>" });
  expect(sig().signatureFor("a1", "new")).toBe("<p>Office</p>");

  sig().removeSignature("a1", work.id);
  expect(sig().forAccount("a1").items).toHaveLength(1);
  expect(sig().signatureFor("a1", "new")).toBe("<p>Hi</p>");

  sig().removeSignature("a1", casual.id);
  expect(sig().forAccount("a1").newMessages).toBe("none");
  expect(sig().signatureFor("a1", "new")).toBeNull();
});

test("a choice made while the saved ones are still being read stands", async () => {
  let answer!: (settings: unknown) => void;
  mockIPC((cmd) =>
    cmd === "signature_settings" ? new Promise((resolve) => (answer = resolve)) : undefined,
  );
  const loading = sig().loadSaved(["a1"]);
  sig().update("a1", { newMessages: "none" });
  answer({ newMessages: "gmail", replies: "gmail", custom: "" });
  await loading;
  expect(sig().forAccount("a1").newMessages).toBe("none");
});

test("cleaning a body's signature touches only a body made by bodyWithSignature", async () => {
  const { cleanBodySignature } = await import("./signatureClean");
  const made = bodyWithSignature('<div style="position:fixed;color:red">Me</div>');
  expect(cleanBodySignature(made)).toBe(
    '<p></p><div class="gmail_signature" data-smartmail="gmail_signature"><div style="color: red;">Me</div></div>',
  );
  // Anything else is left exactly as it is: whole documents, comments, text after the signature.
  for (const other of [
    '<!--[if mso]><x><![endif]--><html><head><style>p{color:red}</style></head><body class="x"><p>Hi</p><div class="gmail_signature"><div style="position:fixed">Me</div></div></body></html>',
    `${made}<p>after</p>`,
    `${made}<!--note--><div>a sibling after the signature</div>`,
    "<p>No signature</p>",
  ])
    expect(cleanBodySignature(other)).toBe(other);
});
