import { create } from "zustand";
import { listThemeFolder, type ThemeFolderFile } from "../lib/tauri";
import type { ThemeFile } from "../styles/themes/themeFile";
import { useThemeStore } from "./theme";

/**
 * The themes folder (`{app data}/themes`), T3 Code's `~/.t3/userdata/themes` for
 * Pheeme: drop Pheeme, VS Code or T3 Code theme files in and they can be chosen
 * in Settings › Appearance. Read at launch and whenever the window regains focus (at most every few seconds),
 * so a file copied in shows up without a restart.
 */
interface ThemeFolderState {
  /** Where the folder is, once read (null before that). */
  path: string | null;
  /** Files that didn't load, with why. */
  failures: string[];
}

export const useThemeFolderStore = create<ThemeFolderState>(() => ({ path: null, failures: [] }));

/**
 * Every theme in the folder's files (a T3 Code file with both halves gives two), and what failed. The
 * parsers load with the first file; an empty folder, the usual case, loads nothing.
 */
export async function parseFolderFiles(files: ThemeFolderFile[]): Promise<{
  themes: ThemeFile[];
  failures: string[];
}> {
  if (files.length === 0) return { themes: [], failures: [] };
  const { parseThemeText } = await import("./parseThemeText");
  const themes = new Map<string, ThemeFile>();
  const failures: string[] = [];
  for (const { name, text } of files) {
    try {
      for (const { file } of parseThemeText(text, name)) themes.set(file.id, file);
    } catch (err) {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { themes: [...themes.values()], failures };
}

const sameThemes = (a: ThemeFile[], b: ThemeFile[]) => JSON.stringify(a) === JSON.stringify(b);

/** What the folder held at the last read: the same files again need no parsing. */
let lastRead: { path: string; fingerprint: string } | null = null;
let reading: Promise<void> | null = null;
let lastReadAt = -Infinity;
/** A window focus within this long of the last read doesn't read the folder again. */
const FOCUS_COOLDOWN_MS = 3000;

const fingerprintOf = (files: ThemeFolderFile[]) =>
  JSON.stringify(files.map(({ name, text }) => [name, text]));

export function loadThemeFolder(): Promise<void> {
  // One read at a time: a second ask (focus during the launch read) rides on the first.
  reading ??= readThemeFolder().finally(() => {
    reading = null;
    lastReadAt = Date.now();
  });
  return reading;
}

async function readThemeFolder() {
  try {
    const { path, files } = await listThemeFolder();
    const fingerprint = fingerprintOf(files);
    if (lastRead?.path === path && lastRead.fingerprint === fingerprint) return;
    const { themes, failures } = await parseFolderFiles(files);
    lastRead = { path, fingerprint };
    useThemeFolderStore.setState({ path, failures });
    // Unchanged on most focus events: skip repainting the app for nothing.
    if (!sameThemes(themes, useThemeStore.getState().folderThemes))
      useThemeStore.getState().setFolderThemes(themes);
  } catch (err) {
    console.warn("Couldn't read the themes folder", err);
  }
}

/** Read the folder now and again when the window regains focus (not more than every few seconds). Returns a cleanup function. */
export function watchThemeFolder(): () => void {
  void loadThemeFolder();
  const onFocus = () => {
    if (Date.now() - lastReadAt < FOCUS_COOLDOWN_MS) return;
    void loadThemeFolder();
  };
  window.addEventListener("focus", onFocus);
  return () => window.removeEventListener("focus", onFocus);
}
