import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createRegistry, type CommandRegistry } from "../keyboard/registry";
import { useGlobalShortcuts } from "../keyboard/useCommands";
import { CommandPalette } from "./CommandPalette";
import { filterCommands, fuzzyMatch } from "./match";
import { usePaletteStore } from "./paletteStore";

let reg: CommandRegistry;
const toggleTheme = vi.fn();
const toggleSidebar = vi.fn();
const goInbox = vi.fn();

function Harness() {
  useGlobalShortcuts(reg);
  return (
    <>
      <button type="button">elsewhere</button>
      <CommandPalette registry={reg} />
    </>
  );
}

beforeEach(() => {
  usePaletteStore.setState({ open: false });
  reg = createRegistry({ isMac: false });
  reg.register({
    id: "palette.toggle",
    title: "Show all commands",
    shortcut: "mod+k",
    global: true,
    hidden: true,
    run: () => usePaletteStore.getState().toggle(),
  });
  reg.register({
    id: "go.inbox",
    title: "Go to Inbox",
    group: "Navigation",
    shortcut: "g i",
    run: goInbox,
  });
  reg.register({
    id: "view.sidebar",
    title: "Toggle sidebar",
    group: "View",
    shortcut: "mod+b",
    run: toggleSidebar,
  });
  reg.register({
    id: "theme.toggle",
    title: "Toggle light and dark theme",
    group: "Appearance",
    shortcut: "mod+shift+l",
    keywords: ["dark mode"],
    run: toggleTheme,
  });
});

// The dialog is a lazy chunk: it shows once that has loaded.
const openWithKeyboard = async () => {
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  await screen.findByRole("dialog", { name: "Command palette" });
};
const options = () => within(screen.getByRole("listbox")).getAllByRole("option");

describe("CommandPalette", () => {
  test("a match after an emoji is marked on its own letters", async () => {
    reg.register({ id: "set.home", title: "Show set: 🏠 Home", run: () => {} });
    render(<Harness />);
    await openWithKeyboard();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "home" } });
    const marks = options()[0].querySelectorAll("mark");
    expect([...marks].map((m) => m.textContent).join("")).toBe("Home");
  });

  test("shortcuts stop the moment it is asked for, before its code has loaded", async () => {
    render(<Harness />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(toggleSidebar).not.toHaveBeenCalled();
    await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(toggleSidebar).toHaveBeenCalledOnce();
  });

  test("Ctrl+K opens it with focus in the search field; hidden commands are left out", async () => {
    render(<Harness />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await openWithKeyboard();
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
    expect(screen.getByRole("combobox")).toHaveFocus();
    expect(options().map((o) => o.textContent)).not.toContain("Show all commands");
    expect(options()).toHaveLength(3);
  });

  test("each command shows its shortcut", async () => {
    render(<Harness />);
    await openWithKeyboard();
    const inbox = options().find((o) => o.textContent?.startsWith("Go to Inbox"))!;
    expect(
      within(inbox)
        .getAllByText(/^[GI]$/)
        .map((k) => k.textContent),
    ).toEqual(["G", "I"]);
  });

  test("typing filters; keywords match too", async () => {
    render(<Harness />);
    await openWithKeyboard();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "sidebar" } });
    expect(options().map((o) => o.textContent)).toEqual([
      expect.stringContaining("Toggle sidebar"),
    ]);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "dark mode" } });
    expect(options()[0]).toHaveTextContent("Toggle light and dark theme");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "zzzz" } });
    expect(screen.getByText(/No commands match/)).toBeInTheDocument();
  });

  test("arrow keys move and Enter runs the active command, then closes", async () => {
    render(<Harness />);
    await openWithKeyboard();
    const input = screen.getByRole("combobox");
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(toggleSidebar).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("Enter that accepts an input method's text runs nothing", async () => {
    render(<Harness />);
    await openWithKeyboard();
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    // WebKit ends the composition first, then sends its Enter with this key code.
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(goInbox).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("clicking a command runs it", async () => {
    render(<Harness />);
    await openWithKeyboard();
    fireEvent.click(options()[0]);
    expect(goInbox).toHaveBeenCalledTimes(1);
  });

  test("Escape closes and returns focus; Ctrl+K toggles it closed from the input", async () => {
    render(<Harness />);
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    elsewhere.focus();
    await openWithKeyboard();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(elsewhere).toHaveFocus();

    await openWithKeyboard();
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(toggleSidebar).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "k", ctrlKey: true });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(toggleSidebar).toHaveBeenCalledOnce();
  });

  test("a time to convert answers first, and Enter copies the answer", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Harness />);
    await openWithKeyboard();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "3pm UTC in Tokyo" } });
    expect(options()[0]).toHaveTextContent("3:00 PM UTC is 12:00 AM in Tokyo (+1 day)");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(writeText).toHaveBeenCalledWith("3:00 PM UTC is 12:00 AM in Tokyo (+1 day)");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // "to Inbox" names no zone: just commands.
    await openWithKeyboard();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "go to inbox" } });
    expect(options()[0]).toHaveTextContent("Go to Inbox");
  });

  test("tracks commands registered while open", async () => {
    render(<Harness />);
    await openWithKeyboard();
    act(() => void reg.register({ id: "late", title: "Late arrival", run: vi.fn() }));
    expect(options().map((o) => o.textContent)).toContain("Late arrival");
  });
});

describe("matching", () => {
  test("substring beats subsequence, word starts beat mid-word", () => {
    expect(fuzzyMatch("theme", "Toggle theme")!.score).toBeGreaterThan(
      fuzzyMatch("tgth", "Toggle theme")!.score,
    );
    expect(fuzzyMatch("in", "Go to Inbox")!.indices).toEqual([6, 7]);
    expect(fuzzyMatch("xyz", "Go to Inbox")).toBeNull();
  });

  test("results are ranked", () => {
    const cmds = [
      { id: "a", title: "Find a box", run: vi.fn() },
      { id: "b", title: "Go to Inbox", run: vi.fn() },
    ];
    expect(filterCommands(cmds, "inbox").map((r) => r.command.id)).toEqual(["b", "a"]);
    expect(filterCommands(cmds, "").map((r) => r.command.id)).toEqual(["a", "b"]);
  });

  test("an empty query keeps each group together, so its heading shows once", () => {
    const cmds = [
      { id: "go", title: "Go to Inbox", group: "Navigation", run: vi.fn() },
      { id: "next", title: "Next conversation", group: "Conversation", run: vi.fn() },
      { id: "search", title: "Search mail", group: "Navigation", run: vi.fn() },
      { id: "find", title: "Find in conversation", group: "Conversation", run: vi.fn() },
    ];
    expect(filterCommands(cmds, "").map((r) => r.command.id)).toEqual([
      "go",
      "search",
      "next",
      "find",
    ]);
  });
});
