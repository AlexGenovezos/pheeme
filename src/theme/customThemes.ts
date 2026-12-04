import { parseThemeFile, type ThemeFile } from "../styles/themes/themeFile";

/** Installed custom themes, as an array of theme files (themeFile.ts). */
export const CUSTOM_THEMES_KEY = "pheeme.custom-themes";
/** The themes folder's themes as last read, so they show at launch before the folder is read again. */
export const FOLDER_THEMES_KEY = "pheeme.folder-themes";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** The installed themes. A stored theme that no longer validates is skipped, not fatal. */
export function readCustomThemes(
  storage: StorageLike | undefined,
  key = CUSTOM_THEMES_KEY,
): ThemeFile[] {
  let raw: string | null | undefined;
  try {
    raw = storage?.getItem(key);
  } catch {
    return [];
  }
  if (!raw) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    console.warn("Custom themes are unreadable; using the built-in themes");
    return [];
  }
  if (!Array.isArray(stored)) return [];
  const themes: ThemeFile[] = [];
  for (const entry of stored) {
    try {
      const file = parseThemeFile(entry);
      if (!themes.some((t) => t.id === file.id)) themes.push(file);
    } catch (err) {
      console.warn("Skipping a stored custom theme", err);
    }
  }
  return themes;
}

/** Save the installed themes. Throws when storage refuses (full, or disabled). */
export function writeCustomThemes(
  themes: ThemeFile[],
  storage: StorageLike | undefined,
  key = CUSTOM_THEMES_KEY,
) {
  if (!storage) throw new Error("Pheeme can't save themes here: storage is turned off.");
  try {
    storage.setItem(key, JSON.stringify(themes));
  } catch {
    throw new Error("Pheeme couldn't save the theme: storage is full or turned off.");
  }
}
