import { mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  __resetUiStoreForTests,
  clampList,
  LAYOUT_KEY,
  PANE,
  readLayout,
  useUiStore,
} from "../store/uiStore";
import { useAccountStore } from "../store/accountStore";
import { DEFAULT_ACCOUNT_INDICATORS, useAccountIndicators } from "./accountIndicators";
import { AppShell } from "./AppShell";

// jsdom has no PointerEvent; a MouseEvent subclass carries clientX the same way.
beforeAll(() => {
  if (!("PointerEvent" in window)) {
    class PointerEventPolyfill extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    Object.assign(window, { PointerEvent: PointerEventPolyfill });
  }
});

beforeEach(() => {
  // jsdom's pointer capture throws for pointers it didn't see go down, which fireEvent's never are.
  vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(() => {});
  vi.spyOn(Element.prototype, "releasePointerCapture").mockImplementation(() => {});
  localStorage.clear();
  __resetUiStoreForTests();
  mockIPC(() => undefined, { shouldMockEvents: true });
});

const stored = () => JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null");
const shell = (container: HTMLElement) => container.querySelector<HTMLElement>(".shell")!;

describe("pane dividers", () => {
  test("dragging the list divider resizes the list and persists the width", () => {
    const { container } = render(<AppShell />);
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    fireEvent.pointerDown(divider, { button: 0, clientX: 600 });
    fireEvent.pointerMove(divider, { clientX: 640 });
    fireEvent.pointerUp(divider, { clientX: 640 });
    expect(useUiStore.getState().listWidth).toBe(PANE.listDefault + 40);
    expect(stored()).toMatchObject({ listWidth: PANE.listDefault + 40 });
    expect(shell(container).style.getPropertyValue("--shell-list-w")).toBe(
      `${PANE.listDefault + 40}px`,
    );
    expect(document.body.dataset.resizing).toBeUndefined();
  });

  test("the sidebar divider clamps to its range", () => {
    render(<AppShell />);
    const divider = screen.getByRole("separator", { name: "Resize sidebar" });
    fireEvent.pointerDown(divider, { button: 0, clientX: 220 });
    fireEvent.pointerMove(divider, { clientX: 1000 });
    fireEvent.pointerUp(divider);
    expect(stored()).toMatchObject({ sidebarWidth: PANE.sidebarMax });
    fireEvent.pointerDown(divider, { button: 0, clientX: 320 });
    fireEvent.pointerMove(divider, { clientX: 0 });
    fireEvent.pointerUp(divider);
    expect(stored()).toMatchObject({ sidebarWidth: PANE.sidebarMin });
  });

  test("keyboard: arrows resize, Enter resets", () => {
    render(<AppShell />);
    const divider = screen.getByRole("separator", { name: "Resize sidebar" });
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", String(PANE.sidebarDefault + 16));
    fireEvent.keyDown(divider, { key: "Enter" });
    expect(divider).toHaveAttribute("aria-valuenow", String(PANE.sidebarDefault));
  });

  test("after the window shrinks, dragging starts from the rendered list width", () => {
    // A 1000 px window with a 220 px sidebar leaves room for a 380 px list (view min 400).
    class FixedWidthObserver {
      constructor(private cb: ResizeObserverCallback) {}
      observe() {
        this.cb(
          [{ contentRect: { width: 1000 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      disconnect() {}
    }
    const original = window.ResizeObserver;
    window.ResizeObserver = FixedWidthObserver as unknown as typeof ResizeObserver;
    try {
      localStorage.setItem(
        LAYOUT_KEY,
        JSON.stringify({ sidebarWidth: 220, listWidth: 660, sidebarCollapsed: false }),
      );
      __resetUiStoreForTests();
      render(<AppShell />);
      const divider = screen.getByRole("separator", { name: "Resize conversation list" });
      expect(divider).toHaveAttribute("aria-valuenow", "380");
      fireEvent.pointerDown(divider, { button: 0, clientX: 600 });
      fireEvent.pointerMove(divider, { clientX: 560 });
      fireEvent.pointerUp(divider, { clientX: 560 });
      expect(useUiStore.getState().listWidth).toBe(340);
    } finally {
      window.ResizeObserver = original;
    }
  });

  test("a stored layout is restored on launch", () => {
    localStorage.setItem(
      LAYOUT_KEY,
      JSON.stringify({ sidebarWidth: 260, listWidth: 420, sidebarCollapsed: true }),
    );
    __resetUiStoreForTests();
    const { container } = render(<AppShell />);
    expect(shell(container).dataset.sidebar).toBe("collapsed");
    expect(shell(container).style.getPropertyValue("--shell-sidebar-w")).toBe("260px");
    expect(shell(container).style.getPropertyValue("--shell-list-w")).toBe("420px");
    expect(screen.queryByRole("separator", { name: "Resize sidebar" })).not.toBeInTheDocument();
  });
});

describe("layout storage", () => {
  test("corrupt or out-of-range values fall back safely", () => {
    localStorage.setItem(LAYOUT_KEY, "{not json");
    expect(readLayout()).toEqual({
      sidebarWidth: 220,
      listWidth: PANE.listDefault,
      sidebarCollapsed: false,
      listDensity: "comfortable",
      readingPane: true,
    });
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ sidebarWidth: 9999, listWidth: 10 }));
    expect(readLayout()).toMatchObject({ sidebarWidth: PANE.sidebarMax, listWidth: PANE.listMin });
  });

  test("the list never squeezes the reading pane below its minimum", () => {
    expect(clampList(2000, 1000)).toBe(1000 - PANE.viewMin);
    expect(clampList(100, 1000)).toBe(PANE.listMin);
  });

  test("collapsing the sidebar persists", () => {
    render(<AppShell />);
    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(stored()).toMatchObject({ sidebarCollapsed: true });
    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(stored()).toMatchObject({ sidebarCollapsed: false });
  });
});

describe("reading pane off", () => {
  // The conversation's detail isn't what these tests are about: it fails to load, and the pane says so.
  beforeEach(() =>
    mockIPC(
      (cmd) => {
        if (cmd === "get_thread") throw { code: "not_found", message: "Gone" };
      },
      { shouldMockEvents: true },
    ),
  );

  test("the list fills the main column until a conversation opens in its place", () => {
    useUiStore.getState().setReadingPane(false);
    expect(stored()).toMatchObject({ readingPane: false });
    const { container } = render(<AppShell />);
    expect(shell(container).dataset.readingPane).toBe("off");
    expect(screen.getByRole("region", { name: "Conversations" })).toBeInTheDocument();
    expect(screen.queryByRole("main", { name: "Reading pane" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("separator", { name: "Resize conversation list" }),
    ).not.toBeInTheDocument();

    act(() => useUiStore.setState({ openThread: "a1:t1" }));
    expect(screen.queryByRole("region", { name: "Conversations" })).not.toBeInTheDocument();
    expect(screen.getByRole("main", { name: "Reading pane" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(useUiStore.getState().openThread).toBeNull();
    expect(useUiStore.getState().cursor).toBe("a1:t1");
    expect(screen.getByRole("region", { name: "Conversations" })).toBeInTheDocument();
  });

  test("with the reading pane on there is no Back button", () => {
    useUiStore.setState({ openThread: "a1:t1" });
    const { container } = render(<AppShell />);
    expect(shell(container).dataset.readingPane).toBeUndefined();
    expect(screen.getByRole("region", { name: "Conversations" })).toBeInTheDocument();
    expect(screen.getByRole("main", { name: "Reading pane" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to list" })).not.toBeInTheDocument();
  });
});

describe("current account", () => {
  const accounts = ["a1", "a2"].map((id, i) => ({
    id,
    email: `${id}@test`,
    displayName: null,
    clientId: "c",
    synced: true,
    color: i + 1,
  }));
  beforeEach(() => {
    useAccountStore.setState({ accounts, loaded: true });
    useAccountIndicators.setState(DEFAULT_ACCOUNT_INDICATORS);
  });

  test("Account color across the window marks the shell in the open account's color", () => {
    const { container } = render(<AppShell />);
    act(() => useAccountIndicators.getState().set("windowColor", true));
    // All Inboxes is every account: no color.
    expect(shell(container)).not.toHaveAttribute("data-account-color");

    act(() => useUiStore.getState().setMailbox({ accountId: "a2", labelId: "STARRED" }));
    expect(shell(container)).toHaveAttribute("data-account-color");
    expect(shell(container).style.getPropertyValue("--shell-account-color")).toBe(
      "var(--color-account-2)",
    );

    act(() => useAccountIndicators.getState().set("windowColor", false));
    expect(shell(container)).not.toHaveAttribute("data-account-color");
  });
});

describe("divider drags", () => {
  test("a drag lays out once per frame and writes the layout once, when it ends", () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => frames.push(cb));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    render(<AppShell />);
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    fireEvent.pointerDown(divider, { button: 0, clientX: 600 });
    for (let x = 601; x <= 660; x++) fireEvent.pointerMove(divider, { clientX: x });
    // Sixty moves, one frame asked for, nothing laid out or saved yet.
    expect(raf).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().listWidth).toBe(PANE.listDefault);
    frames.shift()!(0);
    expect(useUiStore.getState().listWidth).toBe(PANE.listDefault + 60);
    expect(setItem).not.toHaveBeenCalled();

    fireEvent.pointerMove(divider, { clientX: 670 });
    fireEvent.pointerUp(divider, { clientX: 670 });
    expect(useUiStore.getState().listWidth).toBe(PANE.listDefault + 70);
    expect(setItem.mock.calls.filter(([key]) => key === LAYOUT_KEY)).toHaveLength(1);
    expect(stored()).toMatchObject({ listWidth: PANE.listDefault + 70 });
    // The frame still waiting is cancelled, and a drag that never moved saves nothing.
    raf.mockRestore();
    setItem.mockClear();
    fireEvent.pointerDown(divider, { button: 0, clientX: 600 });
    fireEvent.pointerUp(divider);
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  test("a divider that leaves mid-drag still ends it: the width is saved and the drag cursor lifted", () => {
    const { unmount } = render(<AppShell />);
    const divider = screen.getByRole("separator", { name: "Resize sidebar" });
    fireEvent.pointerDown(divider, { button: 0, clientX: 220 });
    fireEvent.pointerMove(divider, { clientX: 260 });
    expect(document.body.dataset.resizing).toBeDefined();
    unmount();
    expect(document.body.dataset.resizing).toBeUndefined();
    expect(stored()).toMatchObject({ sidebarWidth: PANE.sidebarDefault + 40 });
  });

  test("keys save at once", () => {
    render(<AppShell />);
    fireEvent.keyDown(screen.getByRole("separator", { name: "Resize sidebar" }), {
      key: "ArrowRight",
    });
    expect(stored()).toMatchObject({ sidebarWidth: PANE.sidebarDefault + 16 });
  });
});
