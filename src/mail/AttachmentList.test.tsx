import { mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, test } from "vitest";
import { ToastProvider, useToastStore } from "../components/ui/Toast";
import { AttachmentList } from "./AttachmentList";

beforeEach(() => useToastStore.setState({ toasts: [] }));

const files = [
  {
    id: "att1",
    filename: "plan.pdf",
    mimeType: "application/pdf",
    size: 163230,
    isInline: false,
    contentId: null,
  },
];

function renderFiles() {
  return render(
    <ToastProvider>
      <AttachmentList accountId="a1" threadId="t1" messageId="m1" attachments={files} />
    </ToastProvider>,
  );
}

test("a slow download stays visibly in progress until the file is saved", async () => {
  let finish!: (path: string) => void;
  const pending = new Promise<string>((resolve) => {
    finish = resolve;
  });
  let downloads = 0;
  mockIPC((cmd) => {
    if (cmd === "save_attachment") {
      downloads++;
      return pending;
    }
  });
  renderFiles();
  fireEvent.click(screen.getByRole("button", { name: "Download plan.pdf" }));
  expect(screen.getByText("Downloading…")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Downloading plan.pdf" })).toBeDisabled();
  expect(screen.queryByText("Saved to Downloads")).toBeNull();
  expect(downloads).toBe(1);

  await act(async () => finish("/Users/me/Downloads/plan.pdf"));
  expect(screen.queryByText("Downloading…")).toBeNull();
  expect(screen.getByText("Saved to Downloads")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Download plan.pdf" })).toBeEnabled();
});

test("a failed download explains the failure and can be retried", async () => {
  let fail!: (error: unknown) => void;
  const pending = new Promise<string>((_, reject) => {
    fail = reject;
  });
  let downloads = 0;
  mockIPC((cmd) => {
    if (cmd === "save_attachment") {
      downloads++;
      return downloads === 1 ? pending : "/Users/me/Downloads/plan.pdf";
    }
  });
  renderFiles();
  fireEvent.click(screen.getByRole("button", { name: "Download plan.pdf" }));
  await act(async () => fail({ code: "network", message: "Gmail is unavailable." }));
  expect(screen.queryByText("Downloading…")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Gmail is unavailable.");
  fireEvent.click(screen.getByRole("button", { name: "Download plan.pdf" }));
  expect(await screen.findByText("Saved to Downloads")).toBeInTheDocument();
  expect(downloads).toBe(2);
});

test("clicking a file opens the preview on it, with the message's other files to flip through", async () => {
  const { usePreviewStore } = await import("./preview/previewStore");
  usePreviewStore.setState({ session: null });
  render(
    <AttachmentList
      accountId="a1"
      threadId="t1"
      messageId="m1"
      attachments={[
        ...files,
        { ...files[0], id: "logo", filename: "logo.png", isInline: true },
        { ...files[0], id: "att2", filename: "budget.xlsx" },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Preview budget.xlsx" }));
  const session = usePreviewStore.getState().session;
  expect(session?.index).toBe(1);
  expect(session?.files.map((f) => f.filename)).toEqual(["plan.pdf", "budget.xlsx"]);
  expect(session).toMatchObject({ accountId: "a1", messageId: "m1" });
});

test("clicking a calendar file reads its events and opens Add to calendar, not the preview", async () => {
  const { usePreviewStore } = await import("./preview/previewStore");
  const { useAddFromFileStore } = await import("../calendar/calendarFile");
  const { useCalendarStore } = await import("../calendar/calendarStore");
  usePreviewStore.setState({ session: null });
  useAddFromFileStore.setState({ open: null, reading: null });
  useCalendarStore.setState({ accounts: [] });
  const calls: [string, unknown][] = [];
  const file = { events: [] as unknown[] };
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "calendar_file") return file;
  });
  render(
    <AttachmentList
      accountId="a1"
      threadId="t1"
      messageId="m1"
      attachments={[
        { ...files[0], id: "ics1", filename: "hornets.ics", mimeType: "application/octet-stream" },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add hornets.ics to calendar" }));
  await act(async () => {});
  expect(calls).toContainEqual([
    "calendar_file",
    { accountId: "a1", messageId: "m1", attachmentId: "ics1" },
  ]);
  expect(usePreviewStore.getState().session).toBeNull();
  expect(useAddFromFileStore.getState().open).toEqual({
    source: { accountId: "a1", threadId: "t1", messageId: "m1", attachmentId: "ics1" },
    file,
  });
});

function press(button: HTMLElement, moveTo: number) {
  fireEvent.pointerDown(button, { button: 0, buttons: 1, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerMove(button, { buttons: 1, clientX: 10 + moveTo, clientY: 10, pointerId: 1 });
}

test("pressing a file and moving drags a copy of it out, without opening the preview", async () => {
  const { usePreviewStore } = await import("./preview/previewStore");
  usePreviewStore.setState({ session: null });
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "prepare_attachment_drag") return "/cache/dragged/x/plan.pdf";
  });
  renderFiles();
  const file = screen.getByRole("button", { name: "Preview plan.pdf" });
  press(file, 2);
  expect(calls).toEqual([]);
  await act(async () => {
    press(file, 20);
  });
  expect(calls).toEqual([
    ["prepare_attachment_drag", { accountId: "a1", messageId: "m1", attachmentId: "att1" }],
    ["start_attachment_drag", { path: "/cache/dragged/x/plan.pdf" }],
  ]);
  expect(usePreviewStore.getState().session).toBeNull();
  // The system's drag keeps the button's release from the page (WebKitGTK then sees the next
  // click without its press), so that next click still opens the preview.
  fireEvent.pointerUp(file, { button: 0, pointerId: 1 });
  fireEvent.click(file);
  expect(usePreviewStore.getState().session).not.toBeNull();
});

test("a drag let go while the file is still downloading is dropped", async () => {
  const { usePreviewStore } = await import("./preview/previewStore");
  usePreviewStore.setState({ session: null });
  let ready!: (path: string) => void;
  const calls: string[] = [];
  mockIPC((cmd) => {
    calls.push(cmd);
    if (cmd === "prepare_attachment_drag") return new Promise<string>((r) => (ready = r));
  });
  renderFiles();
  const file = screen.getByRole("button", { name: "Preview plan.pdf" });
  press(file, 20);
  expect(await screen.findByText("Downloading…")).toBeInTheDocument();
  fireEvent.pointerUp(file, { button: 0, pointerId: 1 });
  fireEvent.click(file);
  expect(usePreviewStore.getState().session).toBeNull();
  await act(async () => ready("/cache/dragged/x/plan.pdf"));
  expect(calls).toEqual(["prepare_attachment_drag"]);
  expect(screen.queryByText("Downloading…")).toBeNull();
});

test("a press the system cancels while the file downloads doesn't drag it", async () => {
  let ready!: (path: string) => void;
  const calls: string[] = [];
  mockIPC((cmd) => {
    calls.push(cmd);
    if (cmd === "prepare_attachment_drag") return new Promise<string>((r) => (ready = r));
  });
  renderFiles();
  const file = screen.getByRole("button", { name: "Preview plan.pdf" });
  press(file, 20);
  fireEvent.pointerCancel(file, { pointerId: 1 });
  await act(async () => ready("/cache/dragged/x/plan.pdf"));
  expect(calls).toEqual(["prepare_attachment_drag"]);
});
