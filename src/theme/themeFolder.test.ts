import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { loadThemeFolder, parseFolderFiles, watchThemeFolder } from "./themeFolder";
import { useThemeStore } from "./theme";

const harbour = JSON.stringify({
  version: 1,
  name: "Harbour",
  kind: "dark",
  colors: { "app-bg": "#10161c" },
});

let files: Array<{ name: string; text: string }>;
let reads: number;

beforeEach(() => {
  files = [];
  reads = 0;
  useThemeStore.setState({ folderThemes: [] });
  mockIPC((cmd) => {
    if (cmd !== "list_theme_folder") return undefined;
    reads++;
    return { path: "/themes", files };
  });
});
afterEach(() => {
  clearMocks();
  vi.useRealTimers();
});

test("an empty folder parses nothing and loads no theme parsers", async () => {
  await expect(parseFolderFiles([])).resolves.toEqual({ themes: [], failures: [] });
  await loadThemeFolder();
  expect(reads).toBe(1);
  expect(useThemeStore.getState().folderThemes).toEqual([]);
});

test("the same files read again aren't parsed or repainted again", async () => {
  files = [{ name: "harbour.json", text: harbour }];
  await loadThemeFolder();
  const themes = useThemeStore.getState().folderThemes;
  expect(themes.map((t) => t.id)).toEqual(["harbour"]);
  await loadThemeFolder();
  expect(useThemeStore.getState().folderThemes).toBe(themes);
  // A changed file is picked up.
  files = [{ name: "harbour.json", text: harbour.replace("#10161c", "#101820") }];
  await loadThemeFolder();
  expect(useThemeStore.getState().folderThemes).not.toBe(themes);
});

test("reads that overlap share one folder read", async () => {
  await Promise.all([loadThemeFolder(), loadThemeFolder(), loadThemeFolder()]);
  expect(reads).toBe(1);
});

test("window focus reads the folder again only after a few seconds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Well after any earlier read in this file.
  const start = Date.now() + 1_000_000;
  vi.setSystemTime(start);
  const stop = watchThemeFolder();
  await vi.waitFor(() => expect(reads).toBe(1));
  await loadThemeFolder(); // the launch read, finished
  expect(reads).toBe(1);
  // Straight after the launch read, and shortly after: no read.
  window.dispatchEvent(new Event("focus"));
  vi.setSystemTime(start + 1_000);
  window.dispatchEvent(new Event("focus"));
  await Promise.resolve();
  expect(reads).toBe(1);
  // Later: one.
  vi.setSystemTime(start + 10_000);
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(reads).toBe(2));
  stop();
});
