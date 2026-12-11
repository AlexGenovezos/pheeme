/**
 * What a drag from outside the window (Finder, Explorer, a web browser) hands over. A file from disk, or an image a
 * browser offers as one, comes as a `File`; an image or link dragged off a web page often comes only as its address,
 * which Rust downloads (`stage_url_attachment`).
 */
export type Dropped = { files: File[]; urls: string[] };

/** Whether a drag carries something to attach. `types` is all a drag shows before it's dropped. */
export function carriesAttachment(data: DataTransfer | null): boolean {
  const types = [...(data?.types ?? [])];
  return types.includes("Files") || types.includes("text/uri-list");
}

const isWeb = (url: string) => /^https?:\/\//i.test(url);

/** An image a page holds inline (`data:image/png;base64,…`), as a file. */
export function dataUrlFile(url: string): File | null {
  const m = /^data:(image\/[\w.+-]+)(;[^,]*)?;base64,(.*)$/is.exec(url.trim());
  if (!m) return null;
  try {
    const bytes = Uint8Array.from(atob(m[3]), (c) => c.charCodeAt(0));
    const mime = m[1].toLowerCase();
    const ext = mime.split("/")[1].split("+")[0];
    return new File([bytes], `image.${ext}`, { type: mime });
  } catch {
    return null;
  }
}

/**
 * The addresses of the images in a dragged piece of a page that is nothing but images (an image, or a linked one);
 * none for a piece with text, which goes into the message as text. Chromium on Linux hands a dragged image over
 * this way only, as HTML and plain text.
 */
function imageSources(html: string): string[] {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (doc.body.textContent?.trim()) return [];
  return [...doc.images].map((img) => img.getAttribute("src")?.trim() ?? "").filter(Boolean);
}

/** What a drop carries: its files, else the addresses to download (the link, then the dragged images). */
export function droppedSources(data: DataTransfer | null): Dropped {
  if (!data) return { files: [], urls: [] };
  const files = [...data.files];
  if (files.length > 0) return { files, urls: [] };
  const listed = data
    .getData("text/uri-list")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const candidates = [...listed, ...imageSources(data.getData("text/html"))];
  // An image the page holds inline is already here: nothing to download.
  for (const url of candidates) {
    const file = dataUrlFile(url);
    if (file) return { files: [file], urls: [] };
  }
  return { files: [], urls: [...new Set(candidates.filter(isWeb))] };
}
