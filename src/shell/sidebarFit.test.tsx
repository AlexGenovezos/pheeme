import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { beforeEach, expect, test } from "vitest";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import { useSidebarFit } from "./sidebarFit";

beforeEach(() => {
  localStorage.clear();
  __resetUiStoreForTests();
});

/** A shell `width` px wide whose content needs 400 px beside the sidebar. */
function Shell({ width }: { width: number }) {
  const aside = useRef<HTMLElement>(null);
  const layout = useSidebarFit(aside, width, 400);
  return (
    <div data-layout={layout} data-testid="shell">
      <aside ref={aside}>
        <button type="button">Inbox</button>
      </aside>
      <button
        type="button"
        data-sidebar-toggle=""
        onClick={() => useUiStore.getState().toggleSidebar()}
      >
        Show sidebar
      </button>
      <button type="button">Archive</button>
    </div>
  );
}

const layout = () => screen.getByTestId("shell").dataset.layout;

test("with room the sidebar sits beside the content; without, it hides", () => {
  const { rerender } = render(<Shell width={1000} />);
  expect(layout()).toBe("expanded");
  rerender(<Shell width={500} />);
  expect(layout()).toBe("collapsed");
});

test("opened over the content it takes focus; Escape closes it and gives focus back", () => {
  render(<Shell width={500} />);
  const opener = screen.getByRole("button", { name: "Show sidebar" });
  opener.focus();
  act(() => opener.click());
  expect(layout()).toBe("overlay");
  expect(screen.getByRole("button", { name: "Inbox" })).toHaveFocus();

  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(layout()).toBe("collapsed");
  expect(opener).toHaveFocus();
});

test("tabbing out of it, or pressing outside it, closes it", () => {
  render(<Shell width={500} />);
  act(() => screen.getByRole("button", { name: "Show sidebar" }).click());
  const inbox = screen.getByRole("button", { name: "Inbox" });
  const archive = screen.getByRole("button", { name: "Archive" });
  fireEvent.focusOut(inbox, { relatedTarget: archive });
  expect(layout()).toBe("collapsed");

  act(() => screen.getByRole("button", { name: "Show sidebar" }).click());
  expect(layout()).toBe("overlay");
  fireEvent.pointerDown(archive);
  expect(layout()).toBe("collapsed");
});

test("focus already moved into it (Manage labels) stays there", () => {
  function Labels() {
    const ref = useRef<HTMLButtonElement>(null);
    useEffect(() => ref.current?.focus(), []);
    return (
      <button type="button" ref={ref}>
        Alerts
      </button>
    );
  }
  function Revealed() {
    const aside = useRef<HTMLElement>(null);
    useSidebarFit(aside, 500, 400);
    return (
      <aside ref={aside}>
        <button type="button">Hide sidebar</button>
        <Labels />
      </aside>
    );
  }
  useUiStore.setState({ sidebarSqueezed: true, sidebarPeek: true });
  render(<Revealed />);
  expect(screen.getByRole("button", { name: "Alerts" })).toHaveFocus();
});

test("a popover opened from it keeps it open, and takes Escape first", () => {
  render(
    <>
      <Shell width={500} />
      <div className="popover-surface">
        <button type="button">Red</button>
      </div>
    </>,
  );
  act(() => screen.getByRole("button", { name: "Show sidebar" }).click());
  const red = screen.getByRole("button", { name: "Red" });
  act(() => red.focus());
  fireEvent.pointerDown(red);
  fireEvent.keyDown(red, { key: "Escape" });
  expect(layout()).toBe("overlay");
});
