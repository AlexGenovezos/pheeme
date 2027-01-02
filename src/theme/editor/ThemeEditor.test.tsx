import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useToastStore } from "../../components/ui/Toast";
import { useSettingsStore } from "../../settings/settingsStore";
import { darkTheme, lightTheme } from "../../styles/themes";
import { themeColorToHex } from "../../styles/themes/color";
import { initTheme, useThemeStore } from "../theme";
import { fixContrast, openThemeEditor, saveThemeEditor, useThemeEditorStore } from "./editorStore";
import { hexToHsv, hsvToHex } from "./ColorPicker";
import { highlightUsage, tokensAt } from "./inspector";
import { ThemeEditorHost } from "./ThemeEditor";

const root = document.documentElement;
const rootColor = (token: string) => themeColorToHex(root.style.getPropertyValue(token));
const panel = () => screen.getByRole("dialog", { name: /theme/i });
const hexInput = (label: string) =>
  within(panel()).getByRole("textbox", { name: `${label} hex value` });

let stop = () => {};
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useThemeStore.setState({
    mode: "system",
    choices: { light: "pheeme-light", dark: "pheeme-dark" },
    customThemes: [],
    folderThemes: [],
  });
  useThemeEditorStore.setState({ open: false });
  useSettingsStore.setState({ open: false, page: "appearance" });
  stop = initTheme();
});
afterEach(() => {
  stop();
  vi.unstubAllGlobals();
});

describe("the theme editor", () => {
  test("simple mode builds the theme from a background and an accent, live, and Save keeps it", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({ fromSettings: true }));
    expect(hexInput("Background")).toHaveValue(
      themeColorToHex(lightTheme.tokens["--color-app-bg"]),
    );

    fireEvent.change(hexInput("Background"), { target: { value: "#121314" } });
    fireEvent.change(hexInput("Accent"), { target: { value: "#2b91af" } });
    // Shown while editing, before anything is saved.
    expect(rootColor("--color-app-bg")).toBe("#121314");
    expect(useThemeStore.getState().customThemes).toEqual([]);

    fireEvent.change(within(panel()).getByRole("textbox", { name: "Name" }), {
      target: { value: "Night" },
    });
    fireEvent.click(within(panel()).getByRole("button", { name: "Save theme" }));

    expect(screen.queryByRole("dialog", { name: /theme/i })).toBeNull();
    const [saved] = useThemeStore.getState().customThemes;
    expect(saved).toMatchObject({
      id: "night",
      name: "Night",
      kind: "dark",
      seeds: { background: "#121314" },
    });
    // Made in Light mode, so it's chosen for Light mode, dark as it is.
    expect(useThemeStore.getState().choices.light).toBe("night");
    expect(rootColor("--color-app-bg")).toBe("#121314");
    expect(useSettingsStore.getState().open).toBe(true);
  });

  test("closing with changes asks first, and discarding puts the chosen theme back", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({}));
    fireEvent.change(hexInput("Background"), { target: { value: "#121314" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Cancel" }));
    expect(within(panel()).getByText("Discard your changes?")).toBeTruthy();
    fireEvent.click(within(panel()).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("dialog", { name: /theme/i })).toBeNull();
    expect(root.style.getPropertyValue("--color-app-bg")).toBe(lightTheme.tokens["--color-app-bg"]);
    expect(useThemeStore.getState().customThemes).toEqual([]);
  });

  test("every-color mode sets one color, and the colors derived from it follow", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({ id: "pheeme-dark", slot: "dark" }));
    expect(useThemeEditorStore.getState().draft.name).toBe("Pheeme Dark copy");
    fireEvent.click(within(panel()).getByRole("switch", { name: "Edit every color" }));
    fireEvent.change(within(panel()).getByRole("textbox", { name: "Filter colors" }), {
      target: { value: "accent" },
    });
    expect(within(panel()).queryByText("App background")).toBeNull();
    fireEvent.change(hexInput("Accent"), { target: { value: "#e0457b" } });
    expect(rootColor("--color-accent")).toBe("#e0457b");
    expect(root.style.getPropertyValue("--color-accent-hover")).not.toBe(
      darkTheme.tokens["--color-accent-hover"],
    );
  });

  test("a custom theme is edited in place", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({}));
    fireEvent.change(hexInput("Background"), { target: { value: "#fdf6e3" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Save theme" }));
    const [{ id }] = useThemeStore.getState().customThemes;

    act(() => openThemeEditor({ id, slot: "light" }));
    fireEvent.change(hexInput("Background"), { target: { value: "#fbf1d8" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Save" }));
    expect(useThemeStore.getState().customThemes).toHaveLength(1);
    expect(useThemeStore.getState().customThemes[0].id).toBe(id);
    expect(rootColor("--color-app-bg")).toBe("#fbf1d8");
  });

  test("a color set by hand stays set after saving and reopening", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({}));
    fireEvent.click(within(panel()).getByRole("switch", { name: "Edit every color" }));
    fireEvent.change(hexInput("Accent hover"), { target: { value: "#123456" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Save theme" }));
    const [{ id }] = useThemeStore.getState().customThemes;

    act(() => openThemeEditor({ id, slot: "light" }));
    fireEvent.change(hexInput("Accent"), { target: { value: "#e0457b" } });
    expect(rootColor("--color-accent-hover")).toBe("#123456");
  });

  test("simple mode rebuilds only from two real colors", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({}));
    const before = useThemeEditorStore.getState().draft;
    // A theme file's seeds are its own JSON, so one may not be a color.
    act(() => useThemeEditorStore.setState({ seeds: { background: "nope", accent: "#000000" } }));
    fireEvent.change(hexInput("Accent"), { target: { value: "#2b91af" } });
    expect(useThemeEditorStore.getState().draft).toBe(before);
    fireEvent.change(hexInput("Background"), { target: { value: "#121314" } });
    expect(rootColor("--color-app-bg")).toBe("#121314");
  });

  test("simple mode carries on from the colors set in every-color mode", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({}));
    const everyColor = within(panel()).getByRole("switch", { name: "Edit every color" });
    fireEvent.click(everyColor);
    fireEvent.change(hexInput("App background"), { target: { value: "#121314" } });
    fireEvent.click(everyColor);
    expect(hexInput("Background")).toHaveValue("#121314");
    fireEvent.change(hexInput("Accent"), { target: { value: "#2b91af" } });
    expect(rootColor("--color-app-bg")).toBe("#121314");
  });

  test("picking a color while minimized opens the panel to show it", () => {
    render(<ThemeEditorHost />);
    const el = document.createElement("div");
    el.style.backgroundColor = themeColorToHex(lightTheme.tokens["--color-sidebar-bg"]);
    document.body.append(el);
    act(() => openThemeEditor({}));
    fireEvent.click(within(panel()).getByRole("button", { name: "Minimize the theme editor" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Pick a color from the app" }));
    fireEvent.click(el);
    expect(hexInput("Sidebar background")).toBeInTheDocument();
    el.remove();
  });

  test("a copy of a theme with the longest name is still called a copy", () => {
    const name = "A theme name of exactly forty-eight characters!!";
    const file = { ...useThemeEditorStore.getState().draft, id: "long", name };
    useThemeStore.setState({ folderThemes: [file] });
    const copied = "A theme name of exactly forty-eight char copy";
    for (const expected of [copied, `${copied} 2`]) {
      act(() => openThemeEditor({ id: "long", slot: "dark" }));
      expect(useThemeEditorStore.getState().draft.name).toBe(expected);
      act(() => void saveThemeEditor());
    }
  });

  test("Save says the name the theme got, when its own was taken", () => {
    render(<ThemeEditorHost />);
    for (const name of ["My theme", "My theme 2"]) {
      act(() => openThemeEditor({}));
      fireEvent.change(within(panel()).getByRole("textbox", { name: "Name" }), {
        target: { value: "My theme" },
      });
      fireEvent.click(within(panel()).getByRole("button", { name: "Save theme" }));
      expect(useToastStore.getState().toasts.map((t) => t.title)).toContain(`Saved ${name}`);
    }
  });

  test("Fix works while the name is empty", () => {
    act(() => openThemeEditor({}));
    useThemeEditorStore.setState((s) => ({ draft: { ...s.draft, name: " " } }));
    expect(fixContrast).not.toThrow();
    expect(useThemeEditorStore.getState().draft.name).toBe(" ");
  });

  test("a save that storage refuses keeps the editor and its preview", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({}));
    fireEvent.change(hexInput("Background"), { target: { value: "#121314" } });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    fireEvent.click(within(panel()).getByRole("button", { name: "Save theme" }));
    vi.restoreAllMocks();
    expect(panel()).toBeInTheDocument();
    expect(useToastStore.getState().toasts.map((t) => t.description)).toContain(
      "Pheeme couldn't save the theme: storage is full or turned off.",
    );
    expect(useThemeStore.getState().customThemes).toEqual([]);
    expect(rootColor("--color-app-bg")).toBe("#121314");
  });

  test("the panel moves with a primary-button drag and stops when the pointer is lost", () => {
    render(<ThemeEditorHost />);
    act(() => openThemeEditor({}));
    const header = panel().querySelector("header")!;
    header.setPointerCapture = () => {};
    const left = () => panel().style.left;
    const start = left();
    const press = (button: number) =>
      fireEvent.pointerDown(header, { button, pointerId: 1, clientX: 900, clientY: 60 });
    const moveTo = (clientX: number) =>
      fireEvent.pointerMove(header, { pointerId: 1, clientX, clientY: 60 });

    press(2);
    moveTo(800);
    expect(left()).toBe(start);

    press(0);
    moveTo(800);
    const moved = left();
    expect(moved).not.toBe(start);
    fireEvent(header, new Event("pointercancel"));
    moveTo(700);
    expect(left()).toBe(moved);

    press(0);
    fireEvent(header, new Event("lostpointercapture"));
    moveTo(600);
    expect(left()).toBe(moved);
  });
});

describe("the color picker", () => {
  test.each(["#000000", "#ffffff", "#2b91af", "#e0457b", "#808080"])("%s survives HSV", (hex) => {
    expect(hsvToHex(hexToHsv(hex))).toBe(hex);
  });
});

describe("the inspector", () => {
  test("finds the theme colors an element paints", () => {
    const el = document.createElement("div");
    el.style.backgroundColor = themeColorToHex(darkTheme.tokens["--color-sidebar-bg"]);
    el.style.color = themeColorToHex(darkTheme.tokens["--color-sidebar-foreground"]);
    document.body.append(el);
    expect(tokensAt(el, darkTheme.tokens)).toEqual(
      expect.arrayContaining(["--color-sidebar-bg", "--color-sidebar-foreground"]),
    );
    el.remove();
  });

  test("outlines an element for a border on any side, whatever its text color", () => {
    const el = document.createElement("div");
    el.style.borderLeft = "1px solid #ab12cd";
    el.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
    document.body.append(el);
    const clear = highlightUsage("#ab12cd");
    expect(document.querySelectorAll(".theme-inspector-box--usage")).toHaveLength(1);
    clear();
    el.remove();
  });
});
