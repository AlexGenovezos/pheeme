import { mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissToast, ToastProvider, useToastStore } from "../components/ui/Toast";
import { registry } from "../keyboard/registry";
import { ContextMenuHost } from "../shell/ContextMenuHost";
import { useAccountStore } from "../store/accountStore";
import { ComposeHost } from "./ComposeHost";
import { __resetComposeSettingsForTests, useComposeSettings } from "./composeSettings";
import { __resetComposeStoreForTests, useComposeStore } from "./composeStore";
import { flushBody } from "./pendingBody";
import { __resetSendAsForTests, useSendAs } from "./sendAs";
import { __resetSignaturesForTests, useSignatures } from "./signatures";

let calls: Array<{ cmd: string; args: Record<string, unknown> }>;

beforeEach(() => {
  localStorage.clear();
  __resetComposeSettingsForTests();
  __resetComposeStoreForTests();
  __resetSignaturesForTests();
  __resetSendAsForTests();
  useToastStore.getState().toasts.forEach((t) => dismissToast(t.id));
  useAccountStore.setState({
    accounts: [
      {
        id: "a1",
        email: "me@example.com",
        displayName: null,
        clientId: "c",
        synced: true,
        color: 1,
      },
      {
        id: "a2",
        email: "me@example.org",
        displayName: null,
        clientId: "c",
        synced: true,
        color: 1,
      },
    ],
  });
  calls = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd === "send_email") return { opId: "op1", sendAt: Date.now() + 5000 };
    if (cmd === "save_draft") return { draftId: "d1", messageId: "m1", threadId: "t1" };
    return undefined;
  });
});

const renderHost = () =>
  render(
    <ToastProvider>
      <ComposeHost />
      <ContextMenuHost />
    </ToastProvider>,
  );

async function openNew() {
  renderHost();
  act(() => void useComposeStore.getState().compose("a1"));
  // The panel lazy-loads the editor; slow CI runners can take over findBy's default 1 s.
  return screen.findByRole("region", { name: "New message" }, { timeout: 5000 });
}

test("Drive inserts escaped links into the draft and the picker owns the Send shortcut", async () => {
  mockIPC((cmd) => {
    if (cmd === "drive_files")
      return {
        files: [
          {
            id: "drive-file",
            name: "Report <script>",
            mimeType: "application/pdf",
            size: "42",
            resourceKey: "key",
          },
        ],
        nextPageToken: null,
      };
    return undefined;
  });
  const panel = await openNew();
  fireEvent.click(within(panel).getByRole("button", { name: "Attach from Google Drive" }));
  const dialog = await screen.findByRole("dialog", { name: "Attach from Google Drive" });
  fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
  expect(useComposeStore.getState().windows[0].error).toBeNull();
  fireEvent.click(await within(dialog).findByRole("button", { name: /Report <script>/ }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Insert 1 link" }));
  // The editor reports its text to the store a moment after the edit.
  await waitFor(() =>
    expect(useComposeStore.getState().windows[0].draft.bodyHtml).toContain("Report &lt;script&gt;"),
  );
  const draft = useComposeStore.getState().windows[0].draft;
  expect(draft.bodyHtml).toContain(
    "https://drive.google.com/file/d/drive-file/view?resourcekey=key",
  );
  expect(draft.attachments).toEqual([]);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("typed addresses become chips; Backspace takes the last one back to edit", async () => {
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.change(to, { target: { value: "Mira <mira@example.com>" } });
  fireEvent.keyDown(to, { key: "Enter" });
  fireEvent.change(to, { target: { value: "bo@x.test" } });
  fireEvent.keyDown(to, { key: "," });
  const chips = within(panel).getByRole("list", { name: "To recipients" });
  expect(within(chips).getByRole("button", { name: "Edit Mira" })).toBeInTheDocument();
  expect(useComposeStore.getState().windows[0].draft.to.map((r) => r.address)).toEqual([
    "mira@example.com",
    "bo@x.test",
  ]);
  fireEvent.keyDown(to, { key: "Backspace" });
  expect(to).toHaveValue("bo@x.test");
  expect(useComposeStore.getState().windows[0].draft.to).toHaveLength(1);
});

test("a chip clicked to edit goes back in when the field is left, even unchanged", async () => {
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.change(to, { target: { value: '"Okafor, Mira" <mira@example.com>, bo@x.test' } });
  fireEvent.keyDown(to, { key: "Enter" });
  fireEvent.click(within(panel).getByRole("button", { name: "Edit Okafor, Mira" }));
  expect(to).toHaveFocus();
  act(() => to.blur());
  expect(useComposeStore.getState().windows[0].draft.to).toEqual([
    { name: null, address: "bo@x.test" },
    { name: "Okafor, Mira", address: "mira@example.com" },
  ]);
});

test("the Enter that confirms an input method's conversion doesn't add the half-typed name", async () => {
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.change(to, { target: { value: "田中" } });
  fireEvent.keyDown(to, { key: "Enter", isComposing: true });
  fireEvent.keyDown(to, { key: "Enter", keyCode: 229 }); // WebKit, after the conversion ended
  expect(to).toHaveValue("田中");
  expect(useComposeStore.getState().windows[0].draft.to).toEqual([]);
});

const PEOPLE = [
  { name: "Mira Tan", address: "mira@example.com" },
  { name: null, address: "mira.k@example.net" },
];

function suggestPeople() {
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd === "suggest_contacts") return PEOPLE;
    return undefined;
  });
}

test("typing suggests people; arrows move, Enter picks with the name", async () => {
  suggestPeople();
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.focus(to);
  fireEvent.change(to, { target: { value: "mir" } });
  const list = await within(panel).findByRole("listbox", { name: "Suggested To recipients" });
  expect(calls.find((c) => c.cmd === "suggest_contacts")?.args).toMatchObject({
    accountId: "a1",
    query: "mir",
  });
  const options = within(list).getAllByRole("option");
  expect(options.map((o) => o.textContent)).toEqual([
    "Mira Tanmira@example.com",
    "mira.k@example.net",
  ]);
  expect(to).toHaveAttribute("aria-activedescendant", options[0].id);
  fireEvent.keyDown(to, { key: "ArrowDown" });
  expect(to).toHaveAttribute("aria-activedescendant", options[1].id);
  fireEvent.keyDown(to, { key: "ArrowUp" });
  fireEvent.keyDown(to, { key: "Enter" });
  expect(useComposeStore.getState().windows[0].draft.to).toEqual([
    { name: "Mira Tan", address: "mira@example.com" },
  ]);
  expect(to).toHaveValue("");
  expect(within(panel).queryByRole("listbox")).not.toBeInTheDocument();
});

test("people already added aren't suggested again, and clicking one adds it", async () => {
  suggestPeople();
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.focus(to);
  fireEvent.change(to, { target: { value: "mira@example.com" } });
  await within(panel).findByRole("listbox");
  fireEvent.keyDown(to, { key: "Enter" });
  // A whole typed address goes in as typed, with the suggestion's name.
  expect(useComposeStore.getState().windows[0].draft.to).toEqual([
    { name: "Mira Tan", address: "mira@example.com" },
  ]);
  fireEvent.change(to, { target: { value: "mi" } });
  const list = await within(panel).findByRole("listbox");
  const options = within(list).getAllByRole("option");
  expect(options).toHaveLength(1);
  fireEvent.mouseDown(options[0]);
  fireEvent.click(options[0]);
  expect(useComposeStore.getState().windows[0].draft.to.map((r) => r.address)).toEqual([
    "mira@example.com",
    "mira.k@example.net",
  ]);
});

test("suggestions for earlier text can't be picked while the new ones load", async () => {
  let answer: (people: typeof PEOPLE) => void = () => {};
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd !== "suggest_contacts") return undefined;
    if ((args as { query: string }).query === "mi") return PEOPLE;
    return new Promise((resolve) => (answer = resolve));
  });
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.focus(to);
  fireEvent.change(to, { target: { value: "mi" } });
  await within(panel).findByRole("listbox");
  fireEvent.change(to, { target: { value: "bob" } });
  expect(within(panel).queryByRole("listbox")).not.toBeInTheDocument();
  fireEvent.keyDown(to, { key: "Enter" });
  expect(useComposeStore.getState().windows[0].draft.to.map((r) => r.address)).toEqual(["bob"]);
  await act(async () => answer([]));
});

test("Escape hides suggestions without closing the panel", async () => {
  suggestPeople();
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.focus(to);
  fireEvent.change(to, { target: { value: "mir" } });
  await within(panel).findByRole("listbox");
  fireEvent.keyDown(to, { key: "Escape" });
  expect(within(panel).queryByRole("listbox")).not.toBeInTheDocument();
  expect(screen.getByRole("region", { name: "New message" })).toBeInTheDocument();
  // Typed text without a pick still becomes a chip as before.
  fireEvent.keyDown(to, { key: "Enter" });
  expect(useComposeStore.getState().windows[0].draft.to.map((r) => r.address)).toEqual(["mir"]);
});

test("Cc and Bcc appear on request", async () => {
  const panel = await openNew();
  expect(within(panel).queryByRole("combobox", { name: "Cc" })).not.toBeInTheDocument();
  fireEvent.click(within(panel).getByRole("button", { name: "Cc" }));
  expect(within(panel).getByRole("combobox", { name: "Cc" })).toBeInTheDocument();
});

test("a new message can come from any account", async () => {
  const panel = await openNew();
  expect(within(panel).getByRole("button", { name: /me@example\.com/ })).toBeInTheDocument();
});

test("Send without recipients says why instead of sending", async () => {
  const panel = await openNew();
  fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
  expect(await within(panel).findByRole("alert")).toHaveTextContent("Add at least one recipient.");
  expect(calls.some((c) => c.cmd === "send_email")).toBe(false);
});

test("mod+Enter sends and the panel closes", async () => {
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.change(to, { target: { value: "mira@example.com" } });
  fireEvent.keyDown(to, { key: "Enter" });
  fireEvent.keyDown(to, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(calls.some((c) => c.cmd === "send_email")).toBe(true));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "New message" })).not.toBeInTheDocument(),
  );
  expect(screen.getByText("Sending…")).toBeInTheDocument();
});

test("closing with unsaved changes asks: Save draft, Discard or keep editing", async () => {
  const panel = await openNew();
  fireEvent.change(within(panel).getByRole("textbox", { name: "Subject" }), {
    target: { value: "Plans" },
  });
  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  const prompt = within(panel).getByRole("alertdialog", { name: "Save draft or discard?" });
  fireEvent.click(within(prompt).getByRole("button", { name: "Save draft" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "New message" })).not.toBeInTheDocument(),
  );
  expect(calls.find((c) => c.cmd === "save_draft")?.args).toMatchObject({
    accountId: "a1",
    message: { subject: "Plans" },
  });
});

test("closing with Escape from To keeps the address being typed", async () => {
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  act(() => to.focus());
  fireEvent.change(to, { target: { value: "mira@example.com" } });
  fireEvent.keyDown(to, { key: "Escape" });
  expect(within(panel).getByText("Save this message as a draft?")).toBeInTheDocument();
  expect(useComposeStore.getState().windows[0].draft.to).toEqual([
    { name: null, address: "mira@example.com" },
  ]);
});

test("minimized panels show the subject and open again on click", async () => {
  const panel = await openNew();
  fireEvent.change(within(panel).getByRole("textbox", { name: "Subject" }), {
    target: { value: "Plans" },
  });
  fireEvent.click(within(panel).getByRole("button", { name: "Minimize" }));
  const small = await screen.findByRole("region", { name: "Plans" });
  fireEvent.click(within(small).getByRole("button", { name: "Plans" }));
  expect(await screen.findByRole("textbox", { name: "Subject" })).toHaveValue("Plans");
});

test("autosave runs every 30 s while typing goes on", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const panel = await openNew();
    const subject = within(panel).getByRole("textbox", { name: "Subject" });
    for (let i = 1; i <= 6; i++) {
      fireEvent.change(subject, { target: { value: `Plans ${i}` } });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
    }
  } finally {
    vi.useRealTimers();
  }
  await waitFor(() =>
    expect(calls.filter((c) => c.cmd === "save_draft").length).toBeGreaterThan(0),
  );
});

afterEach(() => vi.useRealTimers());

test("opening a saved draft and closing it untouched doesn't ask", async () => {
  renderHost();
  act(() => {
    const id = useComposeStore.getState().compose("a1", { subject: "Saved", draftId: "d1" });
    useComposeStore.setState((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, kind: "draft" as const } : w)),
    }));
  });
  const panel = await screen.findByRole("region", { name: "Draft" });
  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("region", { name: "Draft" })).not.toBeInTheDocument();
});

async function addressed() {
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.change(to, { target: { value: "mira@example.com" } });
  fireEvent.keyDown(to, { key: "Enter" });
  return { panel, to };
}
const sent = () => calls.filter((c) => c.cmd === "send_email").length;

test("confirm before sending: Send asks first, then sends once", async () => {
  act(() => useComposeSettings.getState().setConfirmSend(true));
  const { panel } = await addressed();
  fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
  const prompt = within(panel).getByRole("alertdialog", { name: "Send this message?" });
  expect(sent()).toBe(0);
  fireEvent.click(within(prompt).getByRole("button", { name: "Send" }));
  await waitFor(() => expect(sent()).toBe(1));
});

test("confirm before sending: mod+Enter asks, and Keep editing or Escape closes the prompt", async () => {
  act(() => useComposeSettings.getState().setConfirmSend(true));
  const { panel, to } = await addressed();
  fireEvent.keyDown(to, { key: "Enter", ctrlKey: true });
  const prompt = within(panel).getByRole("alertdialog", { name: "Send this message?" });
  expect(sent()).toBe(0);
  fireEvent.click(within(prompt).getByRole("button", { name: "Keep editing" }));
  expect(within(panel).queryByRole("alertdialog")).not.toBeInTheDocument();
  fireEvent.keyDown(to, { key: "Enter", ctrlKey: true });
  expect(within(panel).getByRole("alertdialog", { name: "Send this message?" })).toBeVisible();
  fireEvent.keyDown(to, { key: "Escape" });
  expect(within(panel).queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(sent()).toBe(0);
});

test("without confirm before sending, Send sends straight away", async () => {
  const { panel } = await addressed();
  fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
  expect(within(panel).queryByRole("alertdialog")).not.toBeInTheDocument();
  await waitFor(() => expect(sent()).toBe(1));
});

test("closing while the send prompt is open leaves only the close prompt", async () => {
  act(() => useComposeSettings.getState().setConfirmSend(true));
  const { panel } = await addressed();
  fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
  expect(within(panel).getByRole("alertdialog", { name: "Send this message?" })).toBeVisible();
  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  const prompts = within(panel).getAllByRole("alertdialog");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toHaveAccessibleName("Save draft or discard?");
  const keepEditing = within(prompts[0]).getByRole("button", { name: "Keep editing" });
  const saveDraft = within(prompts[0]).getByRole("button", { name: "Save draft" });
  expect(keepEditing).toHaveFocus();
  fireEvent.keyDown(keepEditing, { key: "Tab", shiftKey: true });
  expect(saveDraft).toHaveFocus();
  fireEvent.keyDown(saveDraft, { key: "Tab" });
  expect(keepEditing).toHaveFocus();
});

test("the send prompt takes focus on its Send button", async () => {
  act(() => useComposeSettings.getState().setConfirmSend(true));
  const { panel } = await addressed();
  fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
  const prompt = within(panel).getByRole("alertdialog", { name: "Send this message?" });
  const send = within(prompt).getByRole("button", { name: "Send" });
  await waitFor(() => expect(send).toHaveFocus());
  fireEvent.keyDown(send, { key: "Tab" });
  expect(within(prompt).getByRole("button", { name: "Keep editing" })).toHaveFocus();
});

test("restoring a minimized draft leaves focus in its open confirmation", async () => {
  const { panel } = await addressed();
  const id = useComposeStore.getState().windows[0].id;
  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  fireEvent.click(within(panel).getByRole("button", { name: "Minimize" }));
  act(() => useComposeStore.getState().setMinimized(id, false));

  const prompt = screen.getByRole("alertdialog", { name: "Save draft or discard?" });
  const keepEditing = within(prompt).getByRole("button", { name: "Keep editing" });
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(keepEditing).toHaveFocus();
});

test("the signature shows whole in the editor, stays one block, and follows the From account", async () => {
  useSignatures.setState({
    gmail: {
      a1: {
        html: '<table><tr><td><img src="https://x/logo.png" alt="Logo"></td><td><b>Me</b> One</td></tr></table>',
        loading: false,
      },
      a2: { html: "<i>Me Two</i>", loading: false },
    },
  });
  const panel = await openNew();
  const editor = within(panel).getByRole("textbox", { name: "Message" });
  const block = editor.querySelector(".gmail_signature")!;
  expect(block.querySelector("img")?.getAttribute("src")).toBe("https://x/logo.png");
  expect(block.querySelector("table b")?.textContent).toBe("Me");
  expect(block.getAttribute("contenteditable")).toBe("false");

  act(() => useComposeStore.getState().setAccount(1, "a2"));
  await waitFor(
    () =>
      expect(useComposeStore.getState().windows[0].draft.bodyHtml).toBe(
        '<p></p><div class="gmail_signature" data-smartmail="gmail_signature"><i>Me Two</i></div><p></p>',
      ), // the editor keeps a line after a block, to click into
  );
  expect(editor.querySelectorAll(".gmail_signature")).toHaveLength(1);
  expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Me Two");
});

test.each([
  ["when it arrives", false],
  ["while minimized", true],
])(
  "a new message opened before the first Gmail signature fetch gets it %s",
  async (_, minimized) => {
    let answer: (html: string) => void = () => {};
    mockIPC((cmd) =>
      cmd === "gmail_signature" ? new Promise<string>((resolve) => (answer = resolve)) : undefined,
    );
    const fetching = useSignatures.getState().refreshGmail("a1");
    const panel = await openNew();
    const editor = () => within(panel).getByRole("textbox", { name: "Message" });
    expect(editor().querySelector(".gmail_signature")).toBeNull();

    if (minimized) act(() => useComposeStore.getState().setMinimized(1, true));
    await act(async () => {
      answer("<b>Late</b>");
      await fetching;
    });
    if (minimized) {
      // In the message itself, which can be saved and sent from its card without being opened again.
      await waitFor(() => expect(storedBody()).toContain("<b>Late</b>"));
      act(() => useComposeStore.getState().setMinimized(1, false));
    }
    await waitFor(() =>
      expect(editor().querySelector(".gmail_signature b")?.textContent).toBe("Late"),
    );
    expect(editor().querySelectorAll(".gmail_signature")).toHaveLength(1);
    // Filled in, not typed: the message is still untouched, so closing it asks nothing.
    expect(useComposeStore.getState().windows[0].version).toBe(0);
  },
);

test("a signature picked before Gmail's first fetch stays, and the menu checks what the message has", async () => {
  let answer: (html: string) => void = () => {};
  mockIPC((cmd) =>
    cmd === "gmail_signature" ? new Promise<string>((resolve) => (answer = resolve)) : undefined,
  );
  useSignatures.getState().addSignature("a1", "Work", "<p>Best, Work</p>");
  const fetching = useSignatures.getState().refreshGmail("a1");
  const panel = await openNew();
  const option = async (name: string) => {
    fireEvent.click(within(panel).getByRole("button", { name: "Change signature" }));
    return screen.findByRole("menuitemcheckbox", { name });
  };
  expect(await option("No signature")).toBeChecked();
  fireEvent.click(await option("Work"));
  // Minimizing puts the form away; the choice still stands after it.
  const id = useComposeStore.getState().windows[0].id;
  act(() => useComposeStore.getState().setMinimized(id, true));
  act(() => useComposeStore.getState().setMinimized(id, false));

  await act(async () => {
    answer("<b>Late</b>");
    await fetching;
  });
  const reopened = await within(panel).findByRole("textbox", { name: "Message" });
  expect(reopened.querySelector(".gmail_signature")).toHaveTextContent("Best, Work");
  expect(await option("Work")).toBeChecked();
  expect(await option("Gmail signature")).not.toBeChecked();
});

test("after a failed fetch, a reply from an alias gets the alias's signature once it arrives", async () => {
  let offline = true;
  let addresses!: (list: unknown[]) => void;
  const from = { name: null, address: "team@example.com" };
  mockIPC((cmd) => {
    if (cmd === "compose_template")
      return { ...useComposeStore.getState().windows[0].draft, from, quoteHtml: "<p>Quoted</p>" };
    if (cmd !== "gmail_signature" && cmd !== "send_as_addresses") return undefined;
    if (offline) throw { code: "network", message: "Offline" };
    if (cmd === "send_as_addresses") return new Promise((resolve) => (addresses = resolve));
    return "<b>Me</b>";
  });
  await useSignatures.getState().refreshGmail("a1");
  await useSendAs.getState().refresh("a1");
  offline = false;
  renderHost();
  act(() => void useComposeStore.getState().respond("a1", "m1", "reply"));
  const panel = await screen.findByRole("region", { name: "Reply" }, { timeout: 5000 });
  const signature = () =>
    within(panel).getByRole("textbox", { name: "Message" }).querySelector(".gmail_signature");
  await waitFor(() => expect(signature()).toHaveTextContent("Me"));
  addresses([
    { email: from.address, name: null, isPrimary: false, isDefault: false, signature: "Team" },
  ]);
  await waitFor(() => expect(signature()).toHaveTextContent("Team"));
});

test("the From picker offers each sendable address and swaps in its signature", async () => {
  useSignatures.setState({ gmail: { a1: { html: "<b>Me</b>", loading: false } } });
  useSendAs.setState({
    lists: {
      a1: [
        { email: "me@example.com", name: null, isPrimary: true, isDefault: true, signature: null },
        {
          email: "team@example.com",
          name: "Team",
          isPrimary: false,
          isDefault: false,
          signature: "<i>Team</i>",
        },
      ],
    },
  });
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd === "send_as_addresses")
      return useSendAs.getState().lists[(args as { accountId: string }).accountId];
    return undefined;
  });
  const panel = await openNew();
  const editor = within(panel).getByRole("textbox", { name: "Message" });
  expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Me");
  const from = within(panel).getByRole("button", { name: /me@example\.com/ });
  expect(from).toBeInTheDocument();

  act(() => useComposeStore.getState().setFrom(1, { name: "Team", address: "team@example.com" }));
  await waitFor(() => expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Team"));
  expect(within(panel).getByRole("button", { name: /team@example\.com/ })).toBeInTheDocument();
});

test("with one address and one account, From is plain text", async () => {
  useAccountStore.setState({
    accounts: [
      {
        id: "a1",
        email: "me@example.com",
        displayName: null,
        clientId: "c",
        synced: true,
        color: 1,
      },
    ],
  });
  const panel = await openNew();
  expect(within(panel).queryByRole("button", { name: /me@example\.com/ })).toBeNull();
  expect(within(panel).getByText("me@example.com")).toBeInTheDocument();
});

test("removing the chosen From account keeps the remaining sender selectable without switching silently", async () => {
  useSignatures.setState({
    gmail: {
      a1: { html: "<b>Me One</b>", loading: false },
      a2: { html: "<i>Me Two</i>", loading: false },
    },
  });
  const panel = await openNew();
  const editor = within(panel).getByRole("textbox", { name: "Message" });
  expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Me One");

  // Pick B (a2) from the From picker, edit and save a draft on B.
  fireEvent.click(within(panel).getByRole("button", { name: /me@example\.com/ }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "me@example.org" }));
  await waitFor(() => expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Me Two"));
  fireEvent.change(within(panel).getByRole("textbox", { name: "Subject" }), {
    target: { value: "Plans" },
  });
  expect(await useComposeStore.getState().save(1)).toBe(true);
  expect(useComposeStore.getState().windows[0]).toMatchObject({
    accountId: "a2",
    draft: { draftId: "d1" },
  });

  // Remove B so only A remains (with a single address).
  act(() =>
    useAccountStore.setState((s) => ({ accounts: s.accounts.filter((a) => a.id !== "a2") })),
  );

  // Sender does not switch silently, and the picker stays clickable.
  expect(useComposeStore.getState().windows[0]).toMatchObject({
    accountId: "a2",
    draft: { from: { address: "me@example.org" } },
  });
  expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Me Two");
  const fromButton = within(panel).getByRole("button", { name: /me@example\.org/ });

  // Open the picker and explicitly move the draft to the only remaining sender A.
  fireEvent.click(fromButton);
  const onlyChoice = await screen.findByRole("menuitemcheckbox", { name: "me@example.com" });
  expect(onlyChoice).toHaveAttribute("aria-checked", "false");
  fireEvent.click(onlyChoice);

  await waitFor(() => expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Me One"));
  expect(useComposeStore.getState().windows[0]).toMatchObject({
    accountId: "a1",
    draft: { from: { address: "me@example.com" }, draftId: null },
  });
  // Now on the sole remaining sender, From settles to plain text.
  expect(within(panel).queryByRole("button", { name: /me@example\.com/ })).toBeNull();
  expect(within(panel).getByText("me@example.com")).toBeInTheDocument();

  // Saving now lands in A cleanly.
  expect(await useComposeStore.getState().save(1)).toBe(true);
  expect(calls.filter((c) => c.cmd === "save_draft").slice(-1)[0]?.args).toMatchObject({
    accountId: "a1",
    message: { subject: "Plans", draftId: null },
  });
});

test("removing a chosen account whose address matches the remaining account still allows switching", async () => {
  renderHost();
  act(() => {
    useComposeStore
      .getState()
      .compose("a2", { from: { name: "Shared", address: "me@example.com" } });
    useAccountStore.setState((s) => ({ accounts: s.accounts.filter((a) => a.id !== "a2") }));
  });
  const panel = await screen.findByRole("region", { name: "New message" }, { timeout: 5000 });
  const fromButton = within(panel).getByRole("button", { name: /me@example\.com/ });
  fireEvent.click(fromButton);
  const choice = await screen.findByRole("menuitemcheckbox", { name: "me@example.com" });
  expect(choice).toHaveAttribute("aria-checked", "false");
  fireEvent.click(choice);
  expect(useComposeStore.getState().windows[0].accountId).toBe("a1");
});

test("replies and drafts on a removed account never offer another account in From", async () => {
  renderHost();
  act(() => {
    const id = useComposeStore
      .getState()
      .compose("a2", { from: { name: null, address: "me@example.org" }, draftId: "d2" });
    useComposeStore.setState((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, kind: "reply" as const } : w)),
    }));
    useAccountStore.setState((s) => ({ accounts: s.accounts.filter((a) => a.id !== "a2") }));
  });
  const panel = await screen.findByRole("region", { name: "Reply" }, { timeout: 5000 });
  expect(within(panel).queryByRole("button", { name: /me@example\.org/ })).toBeNull();
  expect(within(panel).getByText("me@example.org")).toBeInTheDocument();
  expect(useComposeStore.getState().windows[0].accountId).toBe("a2");
});

test("a draft on a removed send-as alias still lets the user pick the account's remaining address", async () => {
  useAccountStore.setState((s) => ({ accounts: s.accounts.filter((a) => a.id === "a1") }));
  useSendAs.setState({
    lists: {
      a1: [
        { email: "me@example.com", name: null, isPrimary: true, isDefault: true, signature: null },
      ],
    },
  });
  renderHost();
  act(() => {
    const id = useComposeStore.getState().compose("a1", {
      from: { name: "Old Alias", address: "old@example.com" },
      draftId: "d1",
    });
    useComposeStore.setState((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, kind: "draft" as const } : w)),
    }));
  });
  const panel = await screen.findByRole("region", { name: "Draft" }, { timeout: 5000 });
  const fromButton = within(panel).getByRole("button", { name: /old@example\.com/ });
  fireEvent.click(fromButton);
  const choice = await screen.findByRole("menuitemcheckbox", { name: "me@example.com" });
  expect(choice).toHaveAttribute("aria-checked", "false");
  fireEvent.click(choice);
  expect(useComposeStore.getState().windows[0]).toMatchObject({
    accountId: "a1",
    draft: { from: { address: "me@example.com" }, draftId: "d1" },
  });
  expect(calls.some((c) => c.cmd === "delete_draft")).toBe(false);
});

test("Send later is a palette command while a message is open", async () => {
  expect(registry.list().some((c) => c.id === "compose.sendLater")).toBe(false);
  const panel = await openNew();
  expect(within(panel).getByRole("button", { name: "Send options" })).toBeInTheDocument();
  const command = registry.list().find((c) => c.id === "compose.sendLater");
  expect(command?.title).toBe("Send later in Gmail");
  const sendLater = vi.spyOn(useComposeStore.getState(), "sendLater").mockResolvedValue();
  act(() => command!.run());
  expect(sendLater).toHaveBeenCalledWith(1);
  sendLater.mockRestore();
});

test("each panel's To, Cc and Bcc labels belong to its own fields", async () => {
  renderHost();
  act(() => void useComposeStore.getState().compose("a1"));
  act(() => void useComposeStore.getState().compose("a1"));
  // Opening the second tucked the first away; bring both up.
  act(() =>
    useComposeStore.setState((s) => ({
      windows: s.windows.map((w) => ({ ...w, minimized: false })),
    })),
  );
  await waitFor(() => expect(screen.getAllByRole("combobox", { name: "To" })).toHaveLength(2), {
    timeout: 5000,
  });
  const panels = screen.getAllByRole("region", { name: "New message" });
  expect(panels).toHaveLength(2);
  const inputs = panels.map((p) => within(p).getByRole("combobox", { name: "To" }));
  expect(inputs[0].id).not.toBe(inputs[1].id);
  panels.forEach((panel, i) => {
    const label = within(panel).getByText("To", { selector: "label" });
    expect(label).toHaveAttribute("for", inputs[i].id);
    fireEvent.click(within(panel).getByRole("button", { name: "Cc" }));
    expect(within(panel).getByRole("combobox", { name: "Cc" }).id).not.toBe(inputs[i].id);
  });
  const ids = screen.getAllByRole("combobox").map((el) => el.id);
  expect(new Set(ids).size).toBe(ids.length);
});

test("a failed autosave shows Not saved in the footer, in the place Draft saved takes", async () => {
  const panel = await openNew();
  const status = panel.querySelector(".compose__status")!;
  expect(status).toHaveTextContent("");
  mockIPC((cmd) => {
    if (cmd === "save_draft") throw { code: "offline", message: "No connection." };
    return undefined;
  });
  act(() => useComposeStore.getState().update(1, { subject: "Plans" }));
  await act(async () => void (await useComposeStore.getState().save(1, { quiet: true })));
  expect(panel.querySelector(".compose__status")).toBe(status);
  expect(status).toHaveTextContent("Not saved");
  expect(status).toHaveAttribute("title", "No connection.");
  expect(within(panel).queryByRole("alert")).toBeNull();

  mockIPC((cmd) =>
    cmd === "save_draft" ? { draftId: "d1", messageId: "m1", threadId: "t1" } : undefined,
  );
  await act(async () => void (await useComposeStore.getState().save(1, { quiet: true })));
  expect(status).toHaveTextContent("Draft saved");
});

test("a screenshot pasted into the message goes in the text at once; other pasted files are attached", async () => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:shot" }));
  let finishImage: (() => void) | null = null;
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd === "stage_pasted_attachment") {
      const a = args as { filename: string; mimeType: string; contentId?: string | null };
      const staged = { id: `s-${a.filename}`, filename: a.filename, mimeType: a.mimeType, size: 4 };
      if (!a.contentId) return { ...staged, contentId: null };
      // The image's file is still being staged while the test looks at the text.
      return new Promise((resolve) => {
        finishImage = () => resolve({ ...staged, contentId: a.contentId });
      });
    }
    return undefined;
  });
  const panel = await openNew();
  const body = await within(panel).findByRole("textbox", { name: "Message" });
  const png = new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" });
  const pdf = new File([new Uint8Array([37, 80, 68, 70])], "notes.pdf", {
    type: "application/pdf",
  });
  fireEvent.paste(body, {
    clipboardData: { files: [png, pdf], types: ["Files"], getData: () => "" },
  });

  // In the text before its file is staged, where the cursor was, shown from the pasted bytes.
  const win = () => useComposeStore.getState().windows[0];
  await waitFor(() => expect(win().draft.bodyHtml).toContain("cid:"));
  const cid = /src="cid:([0-9a-f]{32}@pheeme\.app)"/.exec(win().draft.bodyHtml)?.[1];
  expect(cid).toBeTruthy();
  const image = await waitFor(() => {
    const img = body.querySelector("img.compose-image");
    expect(img?.getAttribute("src")).toBe("blob:shot");
    return img;
  });
  expect(image).not.toBeNull();
  await waitFor(() => expect(finishImage).not.toBeNull());
  await act(async () => finishImage!());
  await waitFor(() => expect(win().attaching).toBe(0));
  expect(win().draft.attachments.map((a) => a.contentId)).toEqual([null, cid]);
  // Only the PDF is listed as a file; the image is in the text.
  expect(await within(panel).findByText("notes.pdf")).toBeTruthy();
  expect(within(panel).queryByText("image.png")).toBeNull();
  expect(calls.filter((c) => c.cmd === "stage_pasted_attachment").map((c) => c.args)).toEqual([
    { filename: "notes.pdf", mimeType: "application/pdf", data: "JVBERg==", contentId: null },
    { filename: "image.png", mimeType: "image/png", data: "iVBORw==", contentId: cid },
  ]);

  // Pasted into the subject, a screenshot is still attached as a file.
  fireEvent.paste(within(panel).getByLabelText("Subject"), {
    clipboardData: { files: [png], types: ["Files"], getData: () => "" },
  });
  expect(await within(panel).findByText("image.png")).toBeTruthy();

  fireEvent.paste(body, {
    clipboardData: {
      files: [png],
      types: ["text/plain", "Files"],
      getData: (t: string) => (t === "text/plain" ? "Q3 numbers" : ""),
    },
  });
  expect(await within(panel).findByText(/Q3 numbers/)).toBeTruthy();
  expect(win().attaching).toBe(0);
  expect(calls.filter((c) => c.cmd === "stage_pasted_attachment")).toHaveLength(3);
  vi.unstubAllGlobals();
});

test("a pasted image whose file couldn't be staged comes back out of the text", async () => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:shot" }));
  mockIPC((cmd) => {
    if (cmd === "stage_pasted_attachment")
      throw { code: "invalid_input", message: "Attachments can add up to 25 MB at most." };
    return undefined;
  });
  const panel = await openNew();
  const body = await within(panel).findByRole("textbox", { name: "Message" });
  const png = new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" });
  fireEvent.paste(body, { clipboardData: { files: [png], types: ["Files"], getData: () => "" } });
  const win = () => useComposeStore.getState().windows[0];
  // In the editor at once; the store hears of the text a moment later, by which time the image is gone.
  expect(body.querySelector("img.compose-image")).not.toBeNull();
  await waitFor(() => expect(body.querySelector("img.compose-image")).toBeNull());
  expect(win().draft.bodyHtml).not.toContain("cid:");
  expect(body.querySelector("img.compose-image")).toBeNull();
  expect(win().draft.attachments).toEqual([]);
  vi.unstubAllGlobals();
});

// The editor tells the store its text a moment after the last key; whatever reads the text asks first (`flushBody`).
async function typeInBody(panel: HTMLElement, text: string) {
  const body = await within(panel).findByRole("textbox", { name: "Message" });
  const editor = (body as unknown as { editor: { commands: { insertContent(t: string): void } } })
    .editor;
  act(() => editor.commands.insertContent(text));
}
const storedBody = () => useComposeStore.getState().windows[0].draft.bodyHtml;
const sentBody = (cmd: string) =>
  JSON.stringify(calls.filter((c) => c.cmd === cmd).map((c) => c.args));

test("typed text reaches the store after a pause, or at once when something asks for it", async () => {
  const panel = await openNew();
  await typeInBody(panel, "Lunch on Friday");
  expect(storedBody()).not.toContain("Lunch on Friday");
  act(() => flushBody(useComposeStore.getState().windows[0].id));
  expect(storedBody()).toContain("Lunch on Friday");

  await typeInBody(panel, " at noon");
  await waitFor(() => expect(storedBody()).toContain("at noon"));
});

test("closing right after typing sees the edit: the prompt offers to save it", async () => {
  const panel = await openNew();
  await typeInBody(panel, "Only in the body");
  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  const prompt = within(panel).getByRole("alertdialog", { name: "Save draft or discard?" });
  fireEvent.click(within(prompt).getByRole("button", { name: "Save draft" }));
  await waitFor(() => expect(calls.some((c) => c.cmd === "save_draft")).toBe(true));
  expect(sentBody("save_draft")).toContain("Only in the body");
});

test("sending right after typing sends what was typed", async () => {
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.change(to, { target: { value: "mira@example.com" } });
  fireEvent.keyDown(to, { key: "Enter" });
  await typeInBody(panel, "Sent without a pause");
  fireEvent.keyDown(to, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(calls.some((c) => c.cmd === "send_email")).toBe(true));
  expect(sentBody("send_email")).toContain("Sent without a pause");
});

test("saving everything (quitting) takes the text typed a moment ago", async () => {
  const panel = await openNew();
  await typeInBody(panel, "Typed before quitting");
  expect(await useComposeStore.getState().saveAll()).toBe(true);
  expect(sentBody("save_draft")).toContain("Typed before quitting");
});

test("minimizing the panel hands over the text typed in it", async () => {
  const panel = await openNew();
  await typeInBody(panel, "Typed then minimized");
  fireEvent.click(within(panel).getByRole("button", { name: "Minimize" }));
  await screen.findByRole("region", { name: "New message" });
  expect(storedBody()).toContain("Typed then minimized");
});

test("text typed while Save draft is out is saved too, not lost with the closed panel", async () => {
  let release!: () => void;
  let saves = 0;
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd !== "save_draft") return undefined;
    saves++;
    const answer = { draftId: "d1", messageId: "m1", threadId: "t1" };
    if (saves > 1) return answer;
    return new Promise((resolve) => (release = () => resolve(answer)));
  });
  const panel = await openNew();
  await typeInBody(panel, "First line");
  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  const prompt = within(panel).getByRole("alertdialog", { name: "Save draft or discard?" });
  fireEvent.click(within(prompt).getByRole("button", { name: "Save draft" }));
  await waitFor(() => expect(saves).toBe(1));
  // Typed while Gmail is saving, and the save comes back before the editor's pause is up.
  await typeInBody(panel, " and more typed during the save");
  await act(async () => release());
  await waitFor(() => expect(saves).toBe(2));
  expect(sentBody("save_draft")).toContain("and more typed during the save");
});

test("a message sent without touching the body still goes with its signature cleaned", async () => {
  useSignatures.setState({
    gmail: {
      a1: {
        html: '<div style="position:fixed;z-index:9999;color:red">Overlay</div><b>Me</b>',
        loading: false,
      },
    },
  });
  const panel = await openNew();
  const to = within(panel).getByRole("combobox", { name: "To" });
  fireEvent.change(to, { target: { value: "mira@example.com" } });
  fireEvent.keyDown(to, { key: "Enter" });
  fireEvent.keyDown(to, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(calls.some((c) => c.cmd === "send_email")).toBe(true));
  const body = sentBody("send_email");
  expect(body).toContain("Overlay");
  expect(body).toContain("color: red");
  expect(body).not.toMatch(/position|z-index/);
});

test("the signature menu switches between Gmail, custom signatures, and none on a new message", async () => {
  useSignatures.setState({ gmail: { a1: { html: "<b>Gmail Sig</b>", loading: false } } });
  useSignatures.getState().addSignature("a1", "Work", "<p>Best, Work</p>");
  useSignatures.getState().addSignature("a1", "Casual", "<p>Cheers!</p>");
  const panel = await openNew();
  const editor = within(panel).getByRole("textbox", { name: "Message" });
  expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Gmail Sig");

  fireEvent.click(within(panel).getByRole("button", { name: "Change signature" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Work" }));
  await waitFor(() =>
    expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Best, Work"),
  );

  fireEvent.click(within(panel).getByRole("button", { name: "Change signature" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Casual" }));
  await waitFor(() =>
    expect(editor.querySelector(".gmail_signature")?.textContent).toBe("Cheers!"),
  );

  fireEvent.click(within(panel).getByRole("button", { name: "Change signature" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "No signature" }));
  await waitFor(() => expect(editor.querySelector(".gmail_signature")).toBeNull());
  expect(editor.querySelectorAll("p")).toHaveLength(1); // no blank line left behind by each switch
});

test("a signature picked for one account doesn't stay when the message moves to another", async () => {
  for (const id of ["a1", "a2"]) useSignatures.getState().update(id, { newMessages: "none" });
  useSignatures.getState().addSignature("a1", "Work", "<p>Best, Work</p>");
  const panel = await openNew();
  const editor = within(panel).getByRole("textbox", { name: "Message" });
  fireEvent.click(within(panel).getByRole("button", { name: "Change signature" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Work" }));
  expect(editor.querySelector(".gmail_signature")).toHaveTextContent("Best, Work");
  const { id } = useComposeStore.getState().windows[0];
  act(() => useComposeStore.getState().setAccount(id, "a2"));
  await waitFor(() => expect(editor.querySelector(".gmail_signature")).toBeNull());

  // One whose Gmail signature isn't known yet gets it when it arrives.
  act(() => useComposeStore.getState().setAccount(id, "a1"));
  useSignatures.getState().update("a2", { newMessages: "gmail" });
  act(() => useComposeStore.getState().setAccount(id, "a2"));
  expect(editor.querySelector(".gmail_signature")).toBeNull();
  act(() => useSignatures.setState({ gmail: { a2: { html: "<b>Two</b>", loading: false } } }));
  await waitFor(() => expect(editor.querySelector(".gmail_signature")).toHaveTextContent("Two"));
});

/** A drag event as the webview sends one (jsdom has no `DragEvent` or `DataTransfer`). */
function dragEvent(type: string, data: { files?: File[]; items?: Record<string, string> }) {
  const items = data.items ?? {};
  const files = data.files ?? [];
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      types: [...(files.length ? ["Files"] : []), ...Object.keys(items)],
      files,
      getData: (t: string) => items[t] ?? "",
      dropEffect: "none",
    },
  });
  return event;
}

/** Answers the staging commands like Rust does. */
function mockStaging() {
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd === "stage_pasted_attachment" || cmd === "stage_url_attachment")
      return { id: "s1", filename: "f", mimeType: "x/y", size: 4, contentId: null };
    return undefined;
  });
}

test("a file dropped from outside the window is attached, even over the text", async () => {
  mockStaging();
  const panel = await openNew();
  const text = within(panel).getByRole("textbox", { name: "Message" });
  const file = new File(["%PDF"], "report.pdf", { type: "application/pdf" });
  // WebKit may send `dragenter` and no `dragover` before a quick drop.
  const enter = dragEvent("dragenter", { files: [file] });
  act(() => void text.dispatchEvent(enter));
  expect(enter.defaultPrevented).toBe(true);
  expect(panel.closest(".compose-dock__slot")).toHaveAttribute("data-drop-target");
  // Holding still sends nothing; the outline stays until the drag leaves.
  await new Promise((r) => setTimeout(r, 250));
  expect(panel.closest(".compose-dock__slot")).toHaveAttribute("data-drop-target");
  act(() => void text.dispatchEvent(dragEvent("drop", { files: [file] })));
  await waitFor(() =>
    expect(calls.filter((c) => c.cmd === "stage_pasted_attachment").map((c) => c.args)).toEqual([
      expect.objectContaining({ filename: "report.pdf", mimeType: "application/pdf" }),
    ]),
  );
  expect(panel.closest(".compose-dock__slot")).not.toHaveAttribute("data-drop-target");
});

test("an image dragged off a web page is downloaded by its address, not pasted into the text", async () => {
  mockStaging();
  const panel = await openNew();
  const text = within(panel).getByRole("textbox", { name: "Message" });
  const drop = dragEvent("drop", {
    items: {
      "text/uri-list": "https://example.com/cat.jpg",
      "text/html": '<img src="https://example.com/cat.jpg">',
    },
  });
  act(() => void text.dispatchEvent(drop));
  expect(drop.defaultPrevented).toBe(true);
  await waitFor(() =>
    expect(calls.filter((c) => c.cmd === "stage_url_attachment").map((c) => c.args)).toEqual([
      { url: "https://example.com/cat.jpg" },
    ]),
  );
  expect(text.innerHTML).not.toContain("cat.jpg");
});

test("an image Chromium on Linux hands over as HTML only is downloaded too", async () => {
  mockStaging();
  const panel = await openNew();
  const drop = dragEvent("drop", {
    items: {
      "text/plain": "https://example.com/cat.jpg",
      "text/html": '<img src="https://example.com/cat.jpg">',
    },
  });
  // On the panel's frame: jsdom can't run ProseMirror's own drop handling.
  act(() => void panel.dispatchEvent(drop));
  expect(drop.defaultPrevented).toBe(true);
  await waitFor(() =>
    expect(calls.filter((c) => c.cmd === "stage_url_attachment").map((c) => c.args)).toEqual([
      { url: "https://example.com/cat.jpg" },
    ]),
  );
});

test("leaving the window takes the outline away", async () => {
  const panel = await openNew();
  const slot = panel.closest(".compose-dock__slot")!;
  const file = new File(["x"], "a.txt");
  act(() => void panel.dispatchEvent(dragEvent("dragenter", { files: [file] })));
  act(() => void document.body.dispatchEvent(dragEvent("dragenter", { files: [file] })));
  act(() => void panel.dispatchEvent(dragEvent("dragleave", { files: [file] })));
  expect(slot).not.toHaveAttribute("data-drop-target");
  act(() => void document.body.dispatchEvent(dragEvent("dragleave", { files: [file] })));
  act(() => void panel.dispatchEvent(dragEvent("dragenter", { files: [file] })));
  expect(slot).toHaveAttribute("data-drop-target");
  act(() => void panel.dispatchEvent(dragEvent("dragleave", { files: [file] })));
  expect(slot).not.toHaveAttribute("data-drop-target");
});

test("text dragged in, and drags that start in the window, are left alone", async () => {
  const panel = await openNew();
  // On the panel's frame: jsdom can't run ProseMirror's own drop handling.
  const words = dragEvent("drop", {
    items: { "text/plain": "hello", "text/html": "<b>hello</b>" },
  });
  act(() => void panel.dispatchEvent(words));
  expect(words.defaultPrevented).toBe(false);
  act(() => void panel.dispatchEvent(new Event("dragstart", { bubbles: true })));
  const moved = dragEvent("drop", { items: { "text/uri-list": "https://example.com/a.png" } });
  act(() => void panel.dispatchEvent(moved));
  expect(moved.defaultPrevented).toBe(false);
  expect(calls.some((c) => c.cmd === "stage_url_attachment")).toBe(false);
  // Moving an image replaces the element the drag began on, so no dragend comes: the drop ended it.
  const over = dragEvent("dragover", { files: [new File(["x"], "a.pdf")] });
  act(() => void panel.dispatchEvent(over));
  expect(over.defaultPrevented).toBe(true);
});
