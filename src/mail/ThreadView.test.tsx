import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { __resetComposeStoreForTests, useComposeStore } from "../compose/composeStore";
import { dismissToast, ToastProvider, useToastStore } from "../components/ui/Toast";
import { registry } from "../keyboard/registry";
import { useGlobalShortcuts } from "../keyboard/useCommands";
import type { AttachmentInfo, LabelInfo, MessageDetail, ThreadDetail } from "../lib/tauri";
import { initReadingSize, useReadingSettings } from "../settings/readingSettings";
import { useAccountStore } from "../store/accountStore";
import { __resetLabelStoreForTests, useLabelStore } from "../store/labelStore";
import { __resetMailStoreForTests, useMailStore } from "../store/mailStore";
import { __resetThreadStoreForTests, useThreadStore } from "../store/threadStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import { openAndMarkRead } from "./actions";
import { threadKey } from "./mailboxes";
import { ViewPane } from "../shell/ViewPane";
import { ThreadView } from "./ThreadView";
import { revealMessage, useRevealStore } from "./reveal";

const KEY = threadKey("a1", "t1");

const message = (n: number, over: Partial<MessageDetail> = {}): MessageDetail => ({
  id: `m${n}`,
  threadId: "t1",
  fromName: `Sender ${n}`,
  fromAddress: `s${n}@example.com`,
  to: [{ name: null, address: "me@example.com" }],
  cc: [],
  subject: "Quarterly plan",
  snippet: `Snippet ${n}`,
  date: 1_700_000_000_000 + n * 60_000,
  bodyHtml: null,
  hasRemoteContent: false,
  declaresDarkMode: false,
  bodyAvailable: true,
  bodyText: `Body ${n}`,
  unread: false,
  starred: false,
  labelIds: ["INBOX"],
  hasAttachment: false,
  attachments: [],
  unsubscribe: "none",
  ...over,
});

const detail = (messages: MessageDetail[]): ThreadDetail => ({
  thread: {
    id: "t1",
    accountId: "a1",
    subject: "Quarterly plan",
    snippet: null,
    fromName: null,
    fromAddress: null,
    date: 1,
    unread: false,
    starred: false,
    hasAttachment: false,
    messageCount: messages.length,
    labelIds: [],
    systemLabelIds: [],
  },
  messages,
  bodyError: null,
});

const label = (id: string, name: string, type: string): LabelInfo => ({
  id,
  accountId: "a1",
  name,
  type,
  messagesTotal: 0,
  messagesUnread: 0,
  threadsTotal: 0,
  threadsUnread: 0,
  colorBackground: null,
  colorText: null,
  messageListVisibility: "show",
  labelListVisibility: "labelShow",
});

const open = (d: ThreadDetail) => {
  useThreadStore.setState({ details: new Map([[KEY, d]]) });
  useUiStore.setState({ openThread: KEY });
};

const renderView = () =>
  render(
    <ToastProvider>
      <ThreadView />
    </ToastProvider>,
  );

const card = (n: number) => screen.getByRole("article", { name: `Message from Sender ${n}` });

beforeEach(() => {
  localStorage.clear();
  initReadingSize();
  registry.clear();
  __resetUiStoreForTests();
  __resetThreadStoreForTests();
  __resetLabelStoreForTests();
  __resetMailStoreForTests();
  useAccountStore.setState({
    accounts: [
      {
        id: "a1",
        email: "Me@Example.com",
        displayName: null,
        clientId: "c",
        synced: true,
        color: 1,
      },
    ],
  });
  useToastStore.getState().toasts.forEach((t) => dismissToast(t.id));
  __resetComposeStoreForTests();
  mockIPC(() => undefined);
});

test("last and unread messages start expanded, others collapsed", () => {
  open(
    detail([message(1), message(2, { unread: true }), message(3, { unread: false }), message(4)]),
  );
  renderView();

  expect(within(card(1)).getByRole("button", { expanded: false })).toBeInTheDocument();
  expect(within(card(3)).getByRole("button", { expanded: false })).toBeInTheDocument();
  expect(screen.queryByText("Body 1")).not.toBeInTheDocument();
  expect(screen.getByText("Body 2")).toBeInTheDocument();
  expect(screen.getByText("Body 4")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Quarterly plan" })).toBeInTheDocument();
});

test("expanded cards show the sender, a 'to me' line and the full date", () => {
  open(
    detail([
      message(1, {
        to: [
          { name: "Me", address: "me@example.com" },
          { name: "Bo Li", address: "bo@x.test" },
        ],
        cc: [{ name: null, address: "cc@x.test" }],
      }),
    ]),
  );
  renderView();

  expect(screen.getByText("s1@example.com")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "View contact Bo Li" }).closest(".message-card__to"),
  ).toHaveTextContent("to me, Bo Li · cc cc@x.test");
});

test("clicking a collapsed card expands it, and the chevron collapses it", () => {
  open(detail([message(1), message(2)]));
  renderView();

  fireEvent.click(within(card(1)).getByRole("button"));
  expect(screen.getByText("Body 1")).toBeInTheDocument();

  fireEvent.click(within(card(1)).getByRole("button", { name: "Collapse message" }));
  expect(screen.queryByText("Body 1")).not.toBeInTheDocument();
});

test("clicking an expanded card's header collapses it, but not its text or a drag", () => {
  open(detail([message(1), message(2)]));
  renderView();
  const header = () => within(card(1)).getByRole("banner");

  fireEvent.click(within(card(1)).getByRole("button"));
  fireEvent.click(within(card(1)).getByText("Sender 1"));
  expect(screen.getByText("Body 1")).toBeInTheDocument();

  fireEvent.mouseDown(header(), { clientX: 10, clientY: 10 });
  fireEvent.click(header(), { clientX: 80, clientY: 10 });
  expect(screen.getByText("Body 1")).toBeInTheDocument();

  fireEvent.mouseDown(header(), { clientX: 80, clientY: 10 });
  fireEvent.click(header(), { clientX: 80, clientY: 10 });
  expect(screen.queryByText("Body 1")).not.toBeInTheDocument();
});

test("a collapsed HTML message only mounts its images when expanded", () => {
  open(
    detail([
      message(1, {
        bodyHtml: '<img src="https://example.com/photo.png">',
        hasRemoteContent: true,
      }),
      message(2),
    ]),
  );
  renderView();
  expect(screen.queryByTitle("Message body")).toBeNull();

  fireEvent.click(within(card(1)).getByRole("button"));
  const doc = (screen.getByTitle("Message body") as HTMLIFrameElement).contentDocument!;
  expect(
    doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content"),
  ).toContain("img-src data: pheeme-att: http://pheeme-att.localhost https: http:");
  expect(screen.queryByRole("button", { name: "Load images" })).toBeNull();
});

test("a refresh that marks messages read doesn't fold the open cards, but a new message opens", () => {
  // The unread message is not the last, so only its unread flag opens it.
  open(detail([message(1), message(2, { unread: true }), message(3)]));
  renderView();
  expect(screen.getByText("Body 2")).toBeInTheDocument();

  act(() => open(detail([message(1), message(2, { unread: false }), message(3)])));
  expect(screen.getByText("Body 2")).toBeInTheDocument();

  act(() => open(detail([message(1), message(2), message(3), message(4, { unread: true })])));
  expect(screen.getByText("Body 2")).toBeInTheDocument();
  expect(screen.getByText("Body 3")).toBeInTheDocument();
  expect(screen.getByText("Body 4")).toBeInTheDocument();
  expect(screen.queryByText("Body 1")).not.toBeInTheDocument();
});

describe("bringing a message into view (a clicked notification)", () => {
  const pane = () => screen.getByRole("region", { name: "Open conversation" });
  beforeEach(() => {
    revealMessage(null);
    // jsdom lays nothing out: put each message's card 400px further down the pane.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const id = this.getAttribute("data-message-id");
      const top = id ? Number(id.slice(1)) * 400 - (pane().scrollTop ?? 0) : 0;
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top } as DOMRect;
    });
    return () => vi.restoreAllMocks();
  });

  test("unfolds a folded message and scrolls to it in the conversation already open", () => {
    open(detail([message(1), message(2), message(3)]));
    renderView();
    expect(screen.queryByText("Body 2")).not.toBeInTheDocument();
    act(() => revealMessage({ key: KEY, messageId: "m2" }));
    expect(screen.getByText("Body 2")).toBeInTheDocument();
    expect(pane().scrollTop).toBe(800);
    expect(useRevealStore.getState().reveal).toBeNull();
  });

  test("waits for the conversation's refresh to bring the new message", () => {
    open(detail([message(1), message(2)]));
    renderView();
    act(() => revealMessage({ key: KEY, messageId: "m3" }));
    expect(pane().scrollTop).toBe(0);
    act(() => open(detail([message(1), message(2), message(3, { unread: true })])));
    expect(pane().scrollTop).toBe(1200);
    expect(useRevealStore.getState().reveal).toBeNull();
  });

  test("is dropped when another conversation opens first", () => {
    open(detail([message(1), message(2)]));
    renderView();
    act(() => revealMessage({ key: threadKey("a1", "other"), messageId: "m1" }));
    expect(useRevealStore.getState().reveal).toBeNull();
    expect(pane().scrollTop).toBe(0);
  });
});

test("a sync event while the detail loads doesn't let mark-read overtake it", async () => {
  // The backend's body fetch emits messages_updated before get_thread returns, so the first request is superseded
  // by a refresh. The superseded answer is dropped; the refresh answers as the cache is when it answers, so a
  // mark-read sent in between would bring every message back read.
  let read = false;
  let requests = 0;
  let refreshAsked!: () => void;
  const refreshing = new Promise<void>((resolve) => (refreshAsked = resolve));
  let readSent!: () => void;
  const readArrived = new Promise<void>((resolve) => (readSent = resolve));
  mockIPC(
    async (cmd) => {
      if (cmd === "modify_threads") {
        read = true;
        readSent();
      }
      if (cmd !== "get_thread") return undefined;
      const n = ++requests;
      if (n === 1) {
        // Real IPC answers later; the mock would otherwise deliver the event inside the call itself.
        await new Promise((resolve) => setTimeout(resolve, 0));
        await emit("sync:messages_updated", {
          accountId: "a1",
          added: [],
          removed: [],
          modified: ["t1"],
        });
        await refreshing;
      } else {
        refreshAsked();
        await Promise.race([readArrived, new Promise((resolve) => setTimeout(resolve, 50))]);
      }
      return detail([message(1), message(2, { unread: !read }), message(3)]);
    },
    { shouldMockEvents: true },
  );
  useMailStore.setState({ threads: [{ ...detail([]).thread, unread: true }] });
  const stop = await useThreadStore.getState().subscribe();
  renderView();

  act(() => openAndMarkRead(KEY));
  await waitFor(() => expect(read).toBe(true));
  expect(requests).toBe(2);
  // The cards were decided from the refresh's answer, given before the read was sent.
  await waitFor(() => expect(screen.getByText("Body 3")).toBeInTheDocument());
  expect(screen.getByText("Body 2")).toBeInTheDocument();
  expect(screen.queryByText("Body 1")).not.toBeInTheDocument();
  stop();
});

test("opening an unread conversation keeps its unread messages expanded although opening marks them read", async () => {
  // The cache as the backend sees it: marking the thread read clears every message's unread flag at once.
  let read = false;
  const order: string[] = [];
  mockIPC(
    (cmd) => {
      order.push(cmd);
      if (cmd === "get_thread")
        return detail([message(1), message(2, { unread: !read }), message(3)]);
      if (cmd === "modify_threads") read = true;
      return undefined;
    },
    { shouldMockEvents: true },
  );
  useMailStore.setState({ threads: [{ ...detail([]).thread, unread: true }] });
  const stop = await useThreadStore.getState().subscribe();
  renderView();

  act(() => openAndMarkRead(KEY));
  // The list answers at once.
  expect(useMailStore.getState().threads[0].unread).toBe(false);
  expect(await screen.findByText("Body 2")).toBeInTheDocument();
  await waitFor(() => expect(read).toBe(true));
  expect(order.indexOf("get_thread")).toBeLessThan(order.indexOf("modify_threads"));

  // The change lands in the cache and the open thread refreshes with every message read.
  await act(() =>
    emit("sync:messages_updated", { accountId: "a1", added: [], removed: [], modified: ["t1"] }),
  );
  await waitFor(() =>
    expect(useThreadStore.getState().details.get(KEY)?.messages[1].unread).toBe(false),
  );
  expect(screen.getByText("Body 2")).toBeInTheDocument();
  expect(screen.getByText("Body 3")).toBeInTheDocument();
  expect(screen.queryByText("Body 1")).not.toBeInTheDocument();
  stop();
});

test("shows only user-label chips", () => {
  useLabelStore.setState({
    labels: {
      a1: [
        label("INBOX", "Inbox", "system"),
        label("Label_1", "Receipts", "user"),
        label("Label_2", "Travel", "user"),
      ],
    },
  });
  open(detail([message(1, { labelIds: ["INBOX", "UNREAD", "Label_1"] })]));
  renderView();

  const chips = within(screen.getByRole("list", { name: "Labels" }));
  expect(chips.getByText("Receipts")).toBeInTheDocument();
  expect(chips.getByText("Inbox")).toBeInTheDocument();
  expect(chips.queryByText("Unread")).not.toBeInTheDocument();
  expect(chips.queryByText("Travel")).not.toBeInTheDocument();
});

test("inbox chip archives", async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return undefined;
  });
  useLabelStore.setState({ labels: { a1: [label("INBOX", "Inbox", "system")] } });
  open(detail([message(1, { labelIds: ["INBOX"] })]));
  useMailStore.setState({ threads: [detail([]).thread] });
  renderView();

  fireEvent.click(screen.getByRole("button", { name: "Remove label Inbox" }));
  await waitFor(() =>
    expect(calls).toContainEqual({
      cmd: "modify_threads",
      args: { accountId: "a1", threadIds: ["t1"], add: [], remove: ["INBOX"] },
    }),
  );
});

test("chips act on the open conversation even when its row isn't in the list", async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return undefined;
  });
  useLabelStore.setState({
    labels: { a1: [label("INBOX", "Inbox", "system"), label("Label_1", "Receipts", "user")] },
  });
  // The open conversation is a mixed-thread one: only one message has Receipts.
  open(detail([message(1, { labelIds: ["INBOX", "Label_1"] }), message(2)]));
  useMailStore.setState({ threads: [] }); // e.g. the search changed after it was opened
  renderView();

  fireEvent.click(screen.getByRole("button", { name: "Remove label Inbox" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove label Receipts" }));
  await waitFor(() => {
    expect(calls).toContainEqual({
      cmd: "modify_threads",
      args: { accountId: "a1", threadIds: ["t1"], add: [], remove: ["INBOX"] },
    });
    expect(calls).toContainEqual({
      cmd: "modify_threads",
      args: { accountId: "a1", threadIds: ["t1"], add: [], remove: ["Label_1"] },
    });
  });
  expect(useUiStore.getState().openThread).toBe(KEY);
});

test('not_found shows "This conversation isn\'t available any more."', async () => {
  mockIPC((cmd) => {
    if (cmd === "get_thread")
      throw { code: "not_found", message: "That conversation isn't on this device." };
    return undefined;
  });
  useUiStore.setState({ openThread: KEY });
  renderView();

  expect(
    await screen.findByText("This conversation isn't available any more."),
  ).toBeInTheDocument();
});

test("a quick open shows no loading state at all", async () => {
  vi.useFakeTimers();
  try {
    mockIPC((cmd) =>
      cmd === "get_thread"
        ? new Promise((resolve) => setTimeout(() => resolve(detail([message(1)])), 250))
        : undefined,
    );
    useUiStore.setState({ openThread: KEY });
    const { container } = renderView();
    await act(() => vi.advanceTimersByTimeAsync(249));
    expect(container.querySelector(".view-pane__scroll")).toBeEmptyDOMElement();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Body 1")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.queryByRole("status")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("reports how long the open conversation took to show", async () => {
  const shown: unknown[] = [];
  mockIPC((cmd, args) => {
    if (cmd === "log_thread_shown") shown.push((args as { timing: unknown }).timing);
    return cmd === "get_thread" ? detail([message(1)]) : undefined;
  });
  useUiStore.setState({ openThread: KEY });
  renderView();
  expect(await screen.findByText("Body 1")).toBeInTheDocument();
  await waitFor(() =>
    expect(shown).toEqual([
      expect.objectContaining({ outcome: "shown", fromMemory: false, images: 0 }),
    ]),
  );
});

test("a cached conversation still missing a body isn't reported as shown from memory", async () => {
  const shown: Array<{ fromMemory: boolean; dataMs: number }> = [];
  mockIPC((cmd, args) => {
    if (cmd === "log_thread_shown") shown.push((args as { timing: (typeof shown)[0] }).timing);
    return cmd === "get_thread"
      ? new Promise((resolve) => setTimeout(() => resolve(detail([message(1)])), 200))
      : undefined;
  });
  open(detail([message(1, { bodyText: null, bodyAvailable: false })]));
  renderView();
  expect(await screen.findByText("Body 1")).toBeInTheDocument();
  await waitFor(() => expect(shown).toHaveLength(1));
  expect(shown[0]!.fromMemory).toBe(false);
  // Data counts once the body is in, not when the cached headers showed.
  expect(shown[0]!.dataMs).toBeGreaterThanOrEqual(150);
});

test("a slow open says what it is waiting on", async () => {
  vi.useFakeTimers();
  try {
    mockIPC((cmd) => (cmd === "get_thread" ? new Promise(() => {}) : undefined));
    useUiStore.setState({ openThread: KEY });
    renderView();
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(screen.getByRole("status")).toHaveTextContent("Downloading this message from Gmail…");
    act(() =>
      useThreadStore.setState({
        loading: {
          [KEY]: {
            accountId: "a1",
            threadId: "t1",
            stage: "queued",
            attempt: null,
            retryInMs: null,
            reason: null,
            syncBusy: true,
          },
        },
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Pheeme is still downloading your mailbox for the first time. This message is next in line.",
    );
  } finally {
    vi.useRealTimers();
  }
});

test("opened offline: cached headers show, the body says why, and Try again fetches it", async () => {
  const offline = detail([message(1, { bodyText: null, bodyAvailable: false })]);
  offline.bodyError = { code: "offline", message: "You're offline. Pheeme will try again." };
  const answers = [offline, detail([message(1)])];
  const requests: unknown[] = [];
  mockIPC((cmd, args) => {
    if (cmd !== "get_thread") return undefined;
    requests.push(args);
    return answers.shift();
  });
  useUiStore.setState({ openThread: KEY });
  renderView();

  expect(await screen.findByText("You're offline. Pheeme will try again.")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Quarterly plan" })).toBeInTheDocument();
  expect(screen.getByText("Sender 1")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Body 1")).toBeInTheDocument();
  expect(requests).toEqual([
    { accountId: "a1", threadId: "t1", opened: true, preload: false },
    { accountId: "a1", threadId: "t1", opened: true, preload: false },
  ]);
});

test("plain text renders escaped with link buttons; HTML bodies render in the sandboxed frame", () => {
  open(detail([message(1, { bodyText: "See <b>this</b> https://example.com now" })]));
  const { container, unmount } = renderView();
  expect(container.querySelector(".message-card__text b")).toBeNull();
  expect(screen.getByRole("button", { name: "https://example.com" })).toBeInTheDocument();
  unmount();

  act(() => open(detail([message(1, { bodyHtml: "<p>hi</p>", bodyText: "plain alt" })])));
  renderView();
  expect(screen.queryByText("plain alt")).toBeNull();
  const frame = screen.getByTitle("Message body") as HTMLIFrameElement;
  expect(frame.contentDocument!.body.innerHTML).toBe("<p>hi</p>");
});

test("attachments list hides inline images and downloads with a toast", async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "save_attachment") return "/home/me/Downloads/plan.pdf";
    return undefined;
  });
  const file = (
    id: string,
    filename: string,
    over: Partial<AttachmentInfo> = {},
  ): AttachmentInfo => ({
    id,
    filename,
    mimeType: "application/pdf",
    size: 2_411_724,
    isInline: false,
    contentId: null,
    ...over,
  });
  open(
    detail([
      message(1, {
        attachments: [
          file("att1", "plan.pdf"),
          file("att2", "logo.png", { isInline: true, contentId: "logo" }),
        ],
      }),
    ]),
  );
  renderView();

  const list = within(screen.getByRole("list", { name: "Attachments" }));
  expect(list.getByText("plan.pdf")).toBeInTheDocument();
  expect(list.getByText("2.3 MB")).toBeInTheDocument();
  expect(list.queryByText("logo.png")).not.toBeInTheDocument();

  fireEvent.click(list.getByRole("button", { name: "Download plan.pdf" }));
  expect(await screen.findByText("Saved to Downloads")).toBeInTheDocument();
  expect(calls.find((c) => c.cmd === "save_attachment")?.args).toEqual({
    accountId: "a1",
    messageId: "m1",
    attachmentId: "att1",
  });

  fireEvent.click(screen.getByRole("button", { name: "Show in folder" }));
  await waitFor(() =>
    expect(calls.find((c) => c.cmd === "reveal_download")?.args).toEqual({
      path: "/home/me/Downloads/plan.pdf",
    }),
  );
});

test("Reply all answers the latest message that isn't a draft", async () => {
  const calls: Array<{ cmd: string; args: unknown }> = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return cmd === "compose_template"
      ? {
          to: [],
          cc: [],
          bcc: [],
          subject: "Re: Quarterly plan",
          bodyHtml: "",
          attachments: [],
          references: [],
        }
      : undefined;
  });
  open(detail([message(1), message(2), message(3, { labelIds: ["DRAFT"] })]));
  // Reply, Reply all and Forward sit in the reading pane's toolbar, in reach however far the email scrolls.
  render(
    <ToastProvider>
      <ViewPane />
    </ToastProvider>,
  );
  expect(document.querySelector(".toolbar--view")).toContainElement(
    screen.getByRole("button", { name: "Reply all" }),
  );
  expect(document.querySelector(".view-pane__scroll")).not.toContainElement(
    screen.getByRole("button", { name: "Reply" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Reply all" }));
  await waitFor(() =>
    expect(calls.filter((c) => c.cmd === "compose_template").map((c) => c.args)).toEqual([
      { accountId: "a1", messageId: "m2", mode: "replyAll" },
    ]),
  );
  await vi.waitFor(() =>
    expect(useComposeStore.getState().windows).toMatchObject([
      { kind: "replyAll", loading: false, draft: { subject: "Re: Quarterly plan" } },
    ]),
  );
});

test("each message forwards itself, so the original of a bounce can be forwarded", async () => {
  const calls: Array<{ cmd: string; args: unknown }> = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return cmd === "compose_template"
      ? {
          to: [],
          cc: [],
          bcc: [],
          subject: "Fwd: Quarterly plan",
          bodyHtml: "",
          attachments: [],
          references: [],
        }
      : undefined;
  });
  // The original, then Mail Delivery Subsystem's bounce, which the toolbar's Forward would take.
  open(detail([message(1, { unread: true }), message(2)]));
  renderView();

  fireEvent.click(within(card(1)).getByRole("button", { name: "Forward this message" }));
  await waitFor(() =>
    expect(calls.filter((c) => c.cmd === "compose_template").map((c) => c.args)).toEqual([
      { accountId: "a1", messageId: "m1", mode: "forward" },
    ]),
  );
  // Clicking a button in the header doesn't fold the card.
  expect(screen.getByText("Body 1")).toBeInTheDocument();
  expect(
    within(card(2)).getByRole("button", { name: "Reply to this message" }),
  ).toBeInTheDocument();
});

test("a conversation of one message leaves Reply and Forward to the toolbar", () => {
  open(detail([message(1), message(2, { labelIds: ["DRAFT"] })]));
  renderView();
  expect(screen.queryByRole("button", { name: "Forward this message" })).not.toBeInTheDocument();
});

test("a draft in the conversation says so and opens in compose", async () => {
  const calls: string[] = [];
  mockIPC((cmd) => {
    calls.push(cmd);
    return cmd === "open_draft"
      ? {
          to: [],
          cc: [],
          bcc: [],
          subject: "",
          bodyHtml: "<p>x</p>",
          attachments: [],
          references: [],
          draftId: "d1",
        }
      : undefined;
  });
  open(detail([message(1), message(2, { labelIds: ["DRAFT"] })]));
  renderView();
  const draft = screen.getByRole("article", { name: "Message from Draft" });
  fireEvent.click(within(draft).getByRole("button", { name: "Edit draft" }));
  await vi.waitFor(() =>
    expect(useComposeStore.getState().windows).toMatchObject([
      { kind: "draft", loading: false, draft: { draftId: "d1" } },
    ]),
  );
  expect(calls).toContain("open_draft");
});

test("a draft in the conversation sends as it is from its Send button", async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "open_draft")
      return {
        to: [{ name: null, address: "mira@example.com" }],
        cc: [],
        bcc: [],
        subject: "Plans",
        bodyHtml: "<p>x</p>",
        attachments: [],
        references: [],
        draftId: "d1",
      };
    if (cmd === "send_email") return { opId: "op1", sendAt: Date.now() + 5000 };
    return undefined;
  });
  open(detail([message(1), message(2, { labelIds: ["DRAFT"] })]));
  renderView();
  const draft = screen.getByRole("article", { name: "Message from Draft" });
  fireEvent.click(within(draft).getByRole("button", { name: "Send" }));
  await vi.waitFor(() =>
    expect(calls.find((c) => c.cmd === "send_email")?.args).toMatchObject({
      message: { draftId: "d1", subject: "Plans" },
    }),
  );
  expect(useComposeStore.getState().windows).toEqual([]);
  // Queued: both buttons wait (same words, same width) until Undo or Gmail gives it back.
  expect(within(draft).getByRole("button", { name: "Send" })).toBeDisabled();
  expect(within(draft).getByRole("button", { name: "Edit draft" })).toBeDisabled();
});

describe("keyboard focus", () => {
  function Shortcuts() {
    useGlobalShortcuts();
    return <button>List</button>;
  }
  const renderWithShortcuts = () =>
    render(
      <ToastProvider>
        <Shortcuts />
        <ThreadView />
      </ToastProvider>,
    );
  const pane = () => screen.getByRole("region", { name: "Open conversation" });

  test("Right moves focus from elsewhere into the open conversation", () => {
    open(detail([message(1)]));
    renderWithShortcuts();
    const list = screen.getByRole("button", { name: "List" });
    list.focus();
    fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(pane()).toHaveFocus();
  });

  test("Right does nothing with no conversation open", () => {
    renderWithShortcuts();
    const list = screen.getByRole("button", { name: "List" });
    list.focus();
    fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(list).toHaveFocus();
  });

  test("arrow, page and Home/End keys scroll the focused conversation", () => {
    open(detail([message(1)]));
    renderWithShortcuts();
    const view = pane();
    const scrollBy = vi.fn();
    const scrollTo = vi.fn();
    Object.assign(view, { scrollBy, scrollTo });
    Object.defineProperty(view, "clientHeight", { value: 500 });
    Object.defineProperty(view, "scrollHeight", { value: 3000 });
    view.focus();

    const press = (key: string, extra: object = {}) => {
      const event = fireEvent.keyDown(view, { key, ...extra });
      return event; // false when the default was prevented
    };
    // Arrows glide by animating scrollTop themselves (keyScroll.test.ts), held or not.
    expect(press("ArrowDown")).toBe(false);
    fireEvent.keyUp(view, { key: "ArrowDown" });
    expect(press("ArrowUp", { repeat: true })).toBe(false);
    fireEvent.keyUp(view, { key: "ArrowUp" });
    expect(scrollBy).not.toHaveBeenCalled();
    press("PageDown");
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 450, behavior: "smooth" });
    press(" ", { shiftKey: true });
    expect(scrollBy).toHaveBeenLastCalledWith({ top: -450, behavior: "smooth" });
    press("End");
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 3000, behavior: "smooth" });
    press("Home");
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: "smooth" });

    // Modified arrows and keys typed in a child are left alone.
    scrollBy.mockClear();
    expect(press("ArrowDown", { metaKey: true })).toBe(true);
    fireEvent.keyDown(within(card(1)).getAllByRole("button")[0], { key: "ArrowDown" });
    expect(scrollBy).not.toHaveBeenCalled();
    expect(view).toHaveFocus();
  });
});

test("nearby cached conversations keep their iframe documents through navigation and reversal", () => {
  const calls: string[] = [];
  mockIPC((cmd) => {
    calls.push(cmd);
    return undefined;
  });
  const ds = Array.from({ length: 6 }, (_, i) => {
    const d = detail([message(i, { bodyHtml: `<img src="https://example.com/${i}.png">` })]);
    return { ...d, thread: { ...d.thread, id: `t${i}` } };
  });
  useMailStore.setState({ threads: ds.map((d) => d.thread) });
  useThreadStore.setState({ details: new Map(ds.map((d) => [threadKey("a1", d.thread.id), d])) });
  const { container } = renderView();
  expect(container.querySelectorAll("iframe")).toHaveLength(2);
  expect(calls).toEqual([]);
  const frame = container.querySelector("iframe")!;
  const doc = frame.contentDocument;
  const root = doc!.documentElement;
  act(() => useUiStore.setState({ openThread: threadKey("a1", "t1") }));
  act(() => useUiStore.setState({ openThread: threadKey("a1", "t2") }));
  act(() => useUiStore.setState({ openThread: threadKey("a1", "t0") }));
  expect(container.querySelector("iframe")).toBe(frame);
  expect(frame.contentDocument).toBe(doc);
  expect(frame.contentDocument!.documentElement).toBe(root);
  expect(container.querySelectorAll("iframe").length).toBeLessThanOrEqual(5);
});

test("evicting a mounted neighbour keeps the open conversation and its iframe", () => {
  const current = detail([message(1, { bodyHtml: "<p>The open conversation</p>" })]);
  const neighbour = detail([message(2, { bodyHtml: "<p>The nearby conversation</p>" })]);
  neighbour.thread.id = "t2";
  const neighbourKey = threadKey("a1", neighbour.thread.id);
  useUiStore.setState({ openThread: KEY });
  useMailStore.setState({ threads: [current.thread, neighbour.thread] });
  useThreadStore.setState({
    details: new Map([
      [KEY, current],
      [neighbourKey, neighbour],
    ]),
  });

  const { container } = renderView();
  const frame = container.querySelector('[data-visible="true"] iframe');
  expect(frame).not.toBeNull();
  const document = (frame as HTMLIFrameElement).contentDocument;
  expect(container.querySelectorAll("iframe")).toHaveLength(2);

  expect(() => act(() => useThreadStore.getState().evict("a1", ["t2"]))).not.toThrow();
  expect(container.querySelectorAll("iframe")).toHaveLength(1);
  expect(container.querySelector("iframe")).toBe(frame);
  expect((frame as HTMLIFrameElement).contentDocument).toBe(document);
});

test("an unrelated cached detail does not render the reading pane", () => {
  const current = detail([message(1)]);
  open(current);
  const onRender = vi.fn();
  render(
    <Profiler id="ThreadView" onRender={onRender}>
      <ThreadView />
    </Profiler>,
  );
  onRender.mockClear();

  const unrelated = detail([message(2)]);
  unrelated.thread.id = "unrelated";
  act(() =>
    useThreadStore.setState({
      details: new Map([
        [KEY, current],
        [threadKey("a1", unrelated.thread.id), unrelated],
      ]),
    }),
  );
  expect(onRender).not.toHaveBeenCalled();
});

test("Spam and Trash neighbours aren't rendered out of sight, so their remote images stay unloaded", () => {
  const ds = Array.from({ length: 3 }, (_, i) => {
    const d = detail([
      message(i, {
        bodyHtml: `<img src="https://example.com/${i}.png">`,
        labelIds: i === 0 ? ["SPAM"] : i === 1 ? ["TRASH"] : ["INBOX"],
      }),
    ]);
    return { ...d, thread: { ...d.thread, id: `t${i}` } };
  });
  useMailStore.setState({ threads: ds.map((d) => d.thread) });
  useThreadStore.setState({ details: new Map(ds.map((d) => [threadKey("a1", d.thread.id), d])) });
  const { container } = renderView();
  expect(container.querySelectorAll("iframe")).toHaveLength(0);
  // Opened, it shows like any conversation.
  act(() => useUiStore.setState({ openThread: threadKey("a1", "t0") }));
  expect(container.querySelectorAll("iframe")).toHaveLength(2);
});

test("opting out releases hidden frames, keeping current images and text cache", () => {
  const d = detail([
    message(1, { bodyHtml: '<img src="pheeme-att://localhost/a1/m1/logo?t=signed">' }),
  ]);
  const other = { ...d, thread: { ...d.thread, id: "t2" } };
  useMailStore.setState({ threads: [d.thread, other.thread] });
  useThreadStore.setState({
    details: new Map([
      [KEY, d],
      [threadKey("a1", "t2"), other],
    ]),
  });
  useUiStore.setState({ openThread: KEY });
  const load = vi.spyOn(useThreadStore.getState(), "load");
  const { container } = renderView();
  expect(load.mock.calls.map((args) => args[0])).toEqual([KEY]);
  const frame = container.querySelector("iframe")!;
  expect(container.querySelectorAll("iframe")).toHaveLength(2);
  act(() => useReadingSettings.getState().setPreloadImages(false));
  expect(container.querySelectorAll("iframe")).toHaveLength(1);
  expect(container.querySelector("iframe")).toBe(frame);
  expect(frame.contentDocument!.querySelector("img")!.src).toBe(
    "pheeme-att://localhost/a1/m1/logo?t=signed",
  );
  expect(useThreadStore.getState().details.size).toBe(2);
  load.mockRestore();
});

test("a refresh of the same list keeps the nearby documents", () => {
  const ds = Array.from({ length: 6 }, (_, i) => ({
    ...detail([message(i, { bodyHtml: `<img src="https://example.com/${i}.png">` })]),
    thread: { ...detail([]).thread, id: `t${i}` },
  }));
  const query = { accountIds: ["a1"], labelId: "INBOX", alsoLabelId: "CATEGORY_UPDATES" };
  useMailStore.setState({ threads: ds.map((d) => d.thread), query, loadedQuery: query });
  useThreadStore.setState({ details: new Map(ds.map((d) => [threadKey("a1", d.thread.id), d])) });
  useUiStore.setState({
    openThread: threadKey("a1", "t1"),
    mailbox: { accountId: "a1", labelId: "INBOX", category: "CATEGORY_UPDATES" },
  });
  const { container } = renderView();
  const frames = [...container.querySelectorAll("iframe")];
  const roots = frames.map((frame) => frame.contentDocument!.documentElement);
  expect(frames).toHaveLength(4);

  // Auto-read triggers a sync/list refresh: the neighbours keep their documents through it.
  act(() => useMailStore.setState({ loading: true, query: { ...query } }));
  expect([...container.querySelectorAll("iframe")]).toEqual(frames);
  act(() => useUiStore.setState({ openThread: threadKey("a1", "t2") }));
  act(() => useMailStore.setState({ loading: false }));
  expect(container.querySelectorAll("iframe")).toHaveLength(5);
  frames.forEach((frame, i) => expect(frame.contentDocument!.documentElement).toBe(roots[i]));
});
