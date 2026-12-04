// Reading a theme file (a Pheeme theme, a VS Code colour theme or a T3 Code theme). Its parsers (JSONC and the
// converters for the other two formats) load only when a theme file is imported or the themes folder has
// files in it, not at launch.
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { type ImportedTheme, isT3Theme, parseT3Theme } from "../styles/themes/t3";
import { parseThemeFile } from "../styles/themes/themeFile";
import { isVsCodeTheme, parseVsCodeTheme } from "../styles/themes/vscode";

/**
 * Read a theme file: a Pheeme theme file, a VS Code color theme or a T3 Code theme
 * (which can hold both a light and a dark half, so a file can give two themes).
 * VS Code themes are JSON with comments and trailing commas, so both are allowed.
 * Throws an Error whose message can be shown as is.
 */
export function parseThemeText(text: string, fileName?: string): ImportedTheme[] {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const [first] = errors;
    throw new Error(
      `${fileName ?? "That file"} isn't valid JSON (${printParseErrorCode(first.error)} at character ${first.offset}).`,
    );
  }
  if (isT3Theme(value)) return parseT3Theme(value, fileName);
  const file = isVsCodeTheme(value) ? parseVsCodeTheme(value, fileName) : parseThemeFile(value);
  return [{ file, slot: file.kind }];
}
