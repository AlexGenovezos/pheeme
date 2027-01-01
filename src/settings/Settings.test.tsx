import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMainWindowAction } from "../calendar/mailActions";
import { useTemplatesStore } from "../calendar/templatesStore";
import { KEYBINDINGS_KEY } from "../keyboard/bindings";
import { registry } from "../keyboard/registry";
import { useGlobalShortcuts } from "../keyboard/useCommands";
import { useAccountStore } from "../store/accountStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import { useToastStore } from "../components/ui/Toast";
import { useThemeStore } from "../theme/theme";
import { SEQUENCE_WAIT_MS } from "./KeyboardSettings";
import { Settings } from "./Settings";
import { ThemeEditorHost } from "../theme/editor/ThemeEditor";
import { useSettingsStore } from "./settingsStore";
import { initReadingSize, READING_SIZE_KEY } from "./readingSettings";
import { DEFAULT_PREFS, SPEED_READER_KEY, useSpeedReaderSettings } from "../speedread/settings";

const archive = vi.fn();
const star = vi.fn();

function Harness() {
  useGlobalShortcuts();
  return (
    <>
      <button type="button">behind</button>
      <Settings />
    </>
  );
}

const dialog = () => screen.getByRole("dialog", { name: /Settings/ });
const open = (page?: string) => act(() => useSettingsStore.getState().openSettings(page));

beforeEach(() => {
  localStorage.clear();
  initReadingSize();
  registry.clear();
  __resetUiStoreForTests();
  useSettingsStore.setState({ open: false, page: "appearance" });
  useAccountStore.setState({
    accounts: [
      {
        id: "a1",
        email: "me@example.com",
        displayName: "Me",
        clientId: "c",
        synced: true,
        color: 1,
      },
    ],
    syncErrors: {},
    reconnecting: null,
  });
  archive.mockReset();
  star.mockReset();
  registry.register({
    id: "conversation.archive",
    title: "Archive",
    group: "Conversation",
    shortcut: "e",
    run: archive,
  });
  registry.register({
    id: "conversation.star",
    title: "Star or unstar",
    group: "Conversation",
    shortcut: "s",
    run: star,
  });
  registry.register({
    id: "go.inbox",
    title: "Go to Inbox",
    group: "Navigation",
    shortcut: "g i",
    run: () => {},
  });
});

afterEach(() => vi.useRealTimers());

test("opens on the chosen page, and Escape or the close button closes it", () => {
  render(<Harness />);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  open("accounts");
  expect(within(dialog()).getByRole("heading", { name: /Accounts/ })).toBeInTheDocument();
  expect(within(dialog()).getByText("me@example.com")).toBeInTheDocument();

  fireEvent.keyDown(dialog(), { key: "Escape" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

  open();
  fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
  expect(useSettingsStore.getState().open).toBe(false);
});

test("Settings… in the macOS app menu, which names no page, opens where Settings was left", async () => {
  render(<Harness />);
  open("accounts");
  act(() => useSettingsStore.getState().close());

  await act(() => runMainWindowAction({ kind: "open-settings" }));
  expect(within(dialog()).getByRole("heading", { name: /Accounts/ })).toBeInTheDocument();
});

test("Settings… in the macOS app menu doesn't open Settings under a dialog", async () => {
  render(<Harness />);
  const resume = registry.suspend();
  await act(() => runMainWindowAction({ kind: "open-settings" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

  resume();
  await act(() => runMainWindowAction({ kind: "open-settings" }));
  expect(dialog()).toBeInTheDocument();
});

test("Report a Problem… in the macOS Help menu opens About, also from another Settings page", async () => {
  render(<Harness />);
  const report = () => runMainWindowAction({ kind: "open-settings", page: "about" });
  const resume = registry.suspend();
  await act(report);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

  resume();
  open("accounts");
  await act(report);
  expect(within(dialog()).getByRole("heading", { name: /About$/ })).toBeInTheDocument();
});

test("Escape in a panel outside Settings that owns its keys leaves Settings open", () => {
  render(
    <>
      <Harness />
      <div data-owns-keys="">
        <input aria-label="mod field" />
      </div>
    </>,
  );
  open();
  fireEvent.keyDown(screen.getByRole("textbox", { name: "mod field" }), { key: "Escape" });
  expect(useSettingsStore.getState().open).toBe(true);
  fireEvent.keyDown(dialog(), { key: "Escape" });
  expect(useSettingsStore.getState().open).toBe(false);
});

test("app shortcuts don't fire while the dialog is open", () => {
  render(<Harness />);
  open();
  fireEvent.keyDown(dialog(), { key: "e" });
  expect(archive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
  fireEvent.keyDown(window, { key: "e" });
  expect(archive).toHaveBeenCalledTimes(1);
});

test("Appearance sets the theme mode, the sidebar color and the sidebar", () => {
  render(<Harness />);
  open("appearance");
  const modes = () => within(dialog()).getByRole("radiogroup", { name: "Theme mode" });
  fireEvent.click(within(modes()).getByRole("radio", { name: "Dark" }));
  expect(useThemeStore.getState().mode).toBe("dark");
  expect(within(modes()).getByRole("radio", { name: "Dark" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  fireEvent.keyDown(within(modes()).getByRole("radio", { name: "Dark" }), { key: "ArrowLeft" });
  expect(useThemeStore.getState().mode).toBe("light");

  const sidebarColors = within(dialog()).getByRole("radiogroup", { name: "Sidebar color" });
  fireEvent.click(within(sidebarColors).getByRole("radio", { name: "Ink" }));
  expect(useThemeStore.getState().sidebarStyle).toBe("ink");

  fireEvent.click(within(dialog()).getByRole("switch", { name: "Show sidebar" }));
  expect(useUiStore.getState().sidebarCollapsed).toBe(true);
});

test("Appearance imports a VS Code theme, picks it, and removes it", async () => {
  useThemeStore.setState({
    mode: "light",
    resolved: "light",
    choices: { light: "pheeme-light", dark: "pheeme-dark" },
    customThemes: [],
  });
  render(<Harness />);
  open("appearance");
  const vsCode = new File(
    [
      `{ // VS Code themes allow comments
        "name": "Night Harbour", "type": "dark",
        "colors": { "editor.background": "#10161c", "button.background": "#3a7bd5", } }`,
    ],
    "night-harbour-color-theme.json",
    { type: "application/json" },
  );
  const broken = new File(["{ nope"], "broken.json", { type: "application/json" });
  await act(async () => {
    fireEvent.change(within(dialog()).getByTestId("theme-file-input"), {
      target: { files: [vsCode, broken] },
    });
  });

  await waitFor(() =>
    expect(useThemeStore.getState()).toMatchObject({ mode: "dark", resolved: "dark" }),
  );
  const darkSelect = within(dialog()).getByRole("combobox", { name: "Dark theme" });
  const pickDark = (name: string) => {
    fireEvent.click(darkSelect);
    fireEvent.click(screen.getByRole("option", { name }));
  };
  expect(darkSelect).toHaveTextContent("Night Harbour");
  fireEvent.click(darkSelect);
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
    "Pheeme Dark",
    "Pheeme Light",
    "Night Harbour",
  ]);
  expect(screen.getByRole("group", { name: "Your themes" })).toBeInTheDocument();
  fireEvent.keyDown(darkSelect, { key: "Escape" });
  const toasts = useToastStore.getState().toasts;
  expect(toasts.map((t) => t.title)).toEqual(
    expect.arrayContaining(["Installed Night Harbour", "Couldn't import the theme"]),
  );
  expect(toasts.find((t) => t.tone === "danger")?.description).toMatch(
    /broken\.json isn't valid JSON/,
  );

  pickDark("Pheeme Dark");
  expect(useThemeStore.getState().choices.dark).toBe("pheeme-dark");
  pickDark("Night Harbour");
  fireEvent.click(within(dialog()).getByRole("button", { name: "Remove Night Harbour" }));
  expect(useThemeStore.getState().customThemes).toEqual([]);
  expect(darkSelect).toHaveTextContent("Pheeme Dark");
});

test("Appearance opens the theme editor over the app, and Settings comes back when it closes", () => {
  useThemeStore.setState({
    mode: "dark",
    resolved: "dark",
    choices: { light: "pheeme-light", dark: "pheeme-dark" },
    customThemes: [],
    folderThemes: [],
  });
  render(
    <>
      <Harness />
      <ThemeEditorHost />
    </>,
  );
  open("appearance");
  fireEvent.click(within(dialog()).getByRole("button", { name: "Customize Pheeme Dark" }));
  expect(useSettingsStore.getState().open).toBe(false);
  const editor = screen.getByRole("dialog", { name: "Create theme" });
  expect(within(editor).getByRole("textbox", { name: "Name" })).toHaveValue("Pheeme Dark copy");
  fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog", { name: "Create theme" })).toBeNull();
  expect(useSettingsStore.getState()).toMatchObject({ open: true, page: "appearance" });
});

test("Reading changes and persists the reading size", () => {
  render(<Harness />);
  open("reading");
  const size = within(within(dialog()).getByRole("radiogroup", { name: "Reading text size" }));
  fireEvent.click(size.getByRole("radio", { name: "Large" }));
  expect(document.documentElement.dataset.readingSize).toBe("large");
  expect(localStorage.getItem(READING_SIZE_KEY)).toBe("large");
  expect(size.getByRole("radio", { name: "Large" })).toHaveAttribute("aria-checked", "true");
});

test("Reading sets up the speed reader", () => {
  useSpeedReaderSettings.setState({ ...DEFAULT_PREFS });
  render(<Harness />);
  open("reading");
  const speed = within(dialog()).getByRole("slider", { name: "Reading speed" });
  fireEvent.change(speed, { target: { value: "450" } });
  expect(useSpeedReaderSettings.getState().wpm).toBe(450);
  fireEvent.click(within(dialog()).getByRole("button", { name: "Faster" }));
  expect(useSpeedReaderSettings.getState().wpm).toBe(475);
  fireEvent.click(within(dialog()).getByRole("switch", { name: "Offer speed reading" }));
  expect(useSpeedReaderSettings.getState().offer).toBe(false);
  fireEvent.click(within(dialog()).getByRole("switch", { name: "Pause at punctuation" }));
  expect(useSpeedReaderSettings.getState().pauses).toBe(false);
  const words = within(within(dialog()).getByRole("radiogroup", { name: "Word size" }));
  fireEvent.click(words.getByRole("radio", { name: "Medium" }));
  expect(JSON.parse(localStorage.getItem(SPEED_READER_KEY)!)).toEqual({
    offer: false,
    wpm: 475,
    pauses: false,
    size: "medium",
  });
});

describe("search", () => {
  test("narrows pages and rows, and finds keyboard commands", () => {
    render(<Harness />);
    open();
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    const nav = within(screen.getByRole("navigation", { name: "Settings sections" }));

    fireEvent.change(search, { target: { value: "dark mode" } });
    expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual(["Appearance"]);
    expect(within(dialog()).getByText("Mode", { selector: ".settings-row__title" })).toBeVisible();
    expect(within(dialog()).queryByText("Show sidebar")).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "archive" } });
    expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual(["Keyboard shortcuts"]);
    expect(within(dialog()).getByRole("searchbox", { name: "Filter shortcuts" })).toHaveValue(
      "archive",
    );
    expect(within(dialog()).queryByText("Go to Inbox")).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "zzz" } });
    expect(within(dialog()).getByText(/No settings match/)).toBeInTheDocument();
    // Escape clears the search before it closes the dialog.
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(useSettingsStore.getState().open).toBe(true);
  });

  test("finds an event template by its name before anything else has read them", async () => {
    mockIPC((cmd) =>
      cmd === "event_templates"
        ? [
            {
              id: "t1",
              name: "Zumba",
              fields: { summary: "Zumba", guests: [], location: "", description: "" },
            },
          ]
        : undefined,
    );
    useTemplatesStore.setState({ templates: null });
    render(<Harness />);
    open();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), {
      target: { value: "zumba" },
    });
    expect(await screen.findByRole("button", { name: "Calendar" })).toBeInTheDocument();
    clearMocks();
  });

  test("finds event reminders under Notifications", () => {
    render(<Harness />);
    open();
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    const nav = within(screen.getByRole("navigation", { name: "Settings sections" }));
    fireEvent.change(search, { target: { value: "event reminders" } });
    expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual(["Notifications"]);
  });

  test("finds Send diagnostics under About", () => {
    render(<Harness />);
    open();
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    const nav = within(screen.getByRole("navigation", { name: "Settings sections" }));
    fireEvent.change(search, { target: { value: "diagnostics" } });
    expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual(["About"]);
    expect(
      within(dialog()).getByText("Send diagnostics", { selector: ".settings-row__title" }),
    ).toBeVisible();
  });

  test("a search that finds one part of a combined page shows only that part", () => {
    render(<Harness />);
    open();
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    const nav = within(screen.getByRole("navigation", { name: "Settings sections" }));
    fireEvent.change(search, { target: { value: "gmail api limit" } });
    expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual(["Accounts"]);
    expect(within(dialog()).getByRole("region", { name: "Sync" })).toBeVisible();
    expect(within(dialog()).queryByRole("region", { name: "Connected accounts" })).toBeNull();

    for (const value of ["signature", "signatures"]) {
      fireEvent.change(search, { target: { value } });
      expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual(["Compose"]);
      expect(within(dialog()).queryByRole("region", { name: "Sending" })).toBeNull();
    }

    fireEvent.change(search, { target: { value: "send diagnostics" } });
    expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual(["About"]);
    expect(within(dialog()).getByRole("region", { name: "Diagnostics" })).toBeVisible();
    expect(within(dialog()).queryByRole("region", { name: "Pheeme" })).toBeNull();
  });

  test("/ focuses the search", () => {
    render(<Harness />);
    open();
    fireEvent.keyDown(dialog(), { key: "/" });
    expect(screen.getByRole("searchbox", { name: "Search settings" })).toHaveFocus();
  });
});

describe("keyboard shortcuts", () => {
  const recorder = (title: string) =>
    within(dialog()).getByRole("button", {
      name: new RegExp(`^(Change shortcut|Add a shortcut|Recording a shortcut) for ${title}`),
    });

  test("records a new shortcut, which the app then answers to and remembers", () => {
    render(<Harness />);
    open("keyboard");
    fireEvent.click(recorder("Archive"));
    expect(recorder("Archive")).toHaveFocus();
    fireEvent.keyDown(recorder("Archive"), { key: "y", ctrlKey: true });
    expect(registry.get("conversation.archive")?.shortcut).toBe("mod+y");
    expect(JSON.parse(localStorage.getItem(KEYBINDINGS_KEY)!)).toEqual({
      "conversation.archive": "mod+y",
    });

    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    fireEvent.keyDown(window, { key: "e" });
    fireEvent.keyDown(window, { key: "y", ctrlKey: true });
    expect(archive).toHaveBeenCalledTimes(1);
  });

  test("a plain key waits for a second one, so sequences can be recorded", () => {
    vi.useFakeTimers();
    render(<Harness />);
    open("keyboard");
    fireEvent.click(recorder("Star or unstar"));
    fireEvent.keyDown(recorder("Star or unstar"), { key: "x" });
    fireEvent.keyDown(recorder("Star or unstar"), { key: "s" });
    expect(registry.get("conversation.star")?.shortcut).toBe("x s");

    fireEvent.click(recorder("Star or unstar"));
    fireEvent.keyDown(recorder("Star or unstar"), { key: "z" });
    expect(registry.get("conversation.star")?.shortcut).toBe("x s");
    act(() => vi.advanceTimersByTime(SEQUENCE_WAIT_MS));
    expect(registry.get("conversation.star")?.shortcut).toBe("z");
  });

  test("Escape cancels recording without closing the dialog", () => {
    render(<Harness />);
    open("keyboard");
    fireEvent.click(recorder("Archive"));
    fireEvent.keyDown(recorder("Archive"), { key: "Escape" });
    expect(useSettingsStore.getState().open).toBe(true);
    expect(registry.get("conversation.archive")?.shortcut).toBe("e");
    expect(recorder("Archive")).toHaveAccessibleName(/currently E/);
  });

  test("a clash asks before taking the keys from the other command", () => {
    render(<Harness />);
    open("keyboard");
    fireEvent.click(recorder("Star or unstar"));
    fireEvent.keyDown(recorder("Star or unstar"), { key: "g" });
    fireEvent.keyDown(recorder("Star or unstar"), { key: "i" });
    const alert = within(dialog()).getByRole("alert");
    expect(alert).toHaveTextContent("G then I is used by “Go to Inbox”");
    expect(registry.get("conversation.star")?.shortcut).toBe("s");

    fireEvent.click(within(alert).getByRole("button", { name: "Replace" }));
    expect(registry.get("conversation.star")?.shortcut).toBe("g i");
    expect(registry.get("go.inbox")?.shortcut).toBeUndefined();
    expect(within(dialog()).getByRole("button", { name: "Add a shortcut for Go to Inbox" }));
  });

  test("a clash follows the other command's shortcut while it asks", () => {
    render(<Harness />);
    open("keyboard");
    fireEvent.click(recorder("Star or unstar"));
    fireEvent.keyDown(recorder("Star or unstar"), { key: "g" });
    fireEvent.keyDown(recorder("Star or unstar"), { key: "i" });
    expect(within(dialog()).getByRole("alert")).toBeInTheDocument();
    act(() => registry.setOverrides({ "go.inbox": "y" }));
    expect(within(dialog()).queryByRole("alert")).toBeNull();
    expect(registry.get("go.inbox")?.shortcut).toBe("y");
  });

  test("resetting to a default another command took since asks first", () => {
    render(<Harness />);
    open("keyboard");
    // Star took "e" from Archive.
    act(() => registry.setOverrides({ "conversation.archive": null, "conversation.star": "e" }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Reset Archive to E" }));
    expect(within(dialog()).getByRole("alert")).toHaveTextContent("E is used by “Star or unstar”");
    expect(registry.get("conversation.archive")?.shortcut).toBeUndefined();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Replace" }));
    expect(registry.get("conversation.archive")?.shortcut).toBe("e");
    expect(registry.get("conversation.star")?.shortcut).toBeUndefined();
  });

  test("clicking a key on the keyboard map narrows the list to its command", () => {
    render(<Harness />);
    open("keyboard");
    fireEvent.click(within(dialog()).getByRole("button", { name: "E: Archive" }));
    expect(within(dialog()).getByText("Showing E")).toBeInTheDocument();
    expect(recorder("Archive")).toBeInTheDocument();
    expect(
      within(dialog()).queryByRole("button", { name: /shortcut for Star or unstar/ }),
    ).toBeNull();

    fireEvent.click(within(dialog()).getByRole("button", { name: "Show all" }));
    expect(recorder("Star or unstar")).toBeInTheDocument();
  });

  test("reset puts one shortcut back; Reset all puts them all back", () => {
    render(<Harness />);
    open("keyboard");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Remove shortcut for Archive" }));
    expect(registry.get("conversation.archive")?.shortcut).toBeUndefined();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Reset Archive to E" }));
    expect(registry.get("conversation.archive")?.shortcut).toBe("e");

    const resetAll = within(dialog()).getByRole("button", { name: "Reset all shortcuts" });
    expect(resetAll).toBeDisabled();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Remove shortcut for Archive" }));
    fireEvent.click(
      within(dialog()).getByRole("button", { name: "Remove shortcut for Star or unstar" }),
    );
    fireEvent.click(resetAll);
    expect(registry.overrides()).toEqual({});
  });
});

test("Accounts offers to sign in again only when Google signed the account out", () => {
  render(<Harness />);
  open("accounts");
  expect(within(dialog()).queryByRole("button", { name: "Sign in again" })).toBeNull();
  act(() =>
    useAccountStore.setState({
      syncErrors: { a1: { code: "signed_out", message: "Google signed Pheeme out" } },
    }),
  );
  fireEvent.click(within(dialog()).getByRole("button", { name: "Sign in again" }));
  expect(useAccountStore.getState().reconnecting).toBe("a1");
  expect(useSettingsStore.getState().open).toBe(false);
});

test("Accounts can remove an account after confirming", async () => {
  const remove = vi.fn().mockResolvedValue(undefined);
  useAccountStore.setState({ remove });
  render(<Harness />);
  open("accounts");
  fireEvent.click(within(dialog()).getByRole("button", { name: "Remove" }));
  expect(within(dialog()).getByText(/Nothing changes in Gmail/)).toBeInTheDocument();
  fireEvent.click(within(dialog()).getByRole("button", { name: "Remove" }));
  expect(remove).toHaveBeenCalledWith("a1");
});

test("Reading exposes the exact image-preloading privacy description", () => {
  render(<Harness />);
  open("reading");
  expect(screen.getByRole("switch", { name: "Preload images" })).toBeChecked();
  expect(
    screen.getByText(
      "Preloading images lets senders see that an email was opened, along with your IP address and approximate location, even for emails you skip. Turning it off keeps text preloading, and loads images only when you open an email.",
    ),
  ).toBeInTheDocument();
});
