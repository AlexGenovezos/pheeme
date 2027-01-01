/**
 * A text file's words: UTF-16 when its byte order mark says so, else UTF-8, else Windows-1252 (what a plain
 * "CSV" from Excel or an older text editor is, on a Western PC). `cut`: the bytes stop mid-file, so maybe
 * mid-character, which doesn't make them anything but UTF-8.
 */
export function decodeText(data: ArrayBuffer, cut = false): string {
  const [first, second] = new Uint8Array(data);
  if (first === 0xff && second === 0xfe) return new TextDecoder("utf-16le").decode(data);
  if (first === 0xfe && second === 0xff) return new TextDecoder("utf-16be").decode(data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: cut });
  } catch {
    return new TextDecoder("windows-1252").decode(data);
  }
}
