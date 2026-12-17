// Files on their way into a message: turning what the user attached, pasted or dropped into staged files, and
// keeping track of each panel's staging still under way.
import { base64Of } from "../lib/base64";
import { stageAttachment, stagePastedAttachment, stageUrlAttachment } from "../lib/tauri";
import { MAX_ATTACHMENT_BYTES } from "./draft";

/**
 * A path the user picked, a file the window holds (pasted or dropped), or the web addresses a browser handed over for
 * a dragged image or link, tried in order until one downloads.
 */
export type AttachSource = string | File | { urls: string[] };

/** True for the web addresses of a dragged link or image, which can take a while to download. */
export const isDownload = (source: AttachSource) =>
  typeof source !== "string" && !(source instanceof Blob);

/** Stage one file (with `contentId`: an image pasted into the text). */
export async function stage(source: AttachSource, contentId: string | null = null) {
  if (typeof source === "string") return stageAttachment(source);
  if (!(source instanceof Blob)) return stageFirstUrl(source.urls);
  if (source.size > MAX_ATTACHMENT_BYTES) {
    throw { code: "invalid_input", message: "Attachments can add up to 25 MB at most." };
  }
  const ext = source.type.split("/")[1]?.split(/[+;]/)[0] || "bin";
  return stagePastedAttachment(
    source.name || `image.${ext}`,
    source.type,
    await base64Of(source),
    contentId,
  );
}

async function stageFirstUrl(urls: string[]) {
  let failure: unknown = {
    code: "invalid_input",
    message: "Pheeme couldn't attach that. Save it from your browser, then attach the file.",
  };
  for (const url of urls) {
    try {
      return await stageUrlAttachment(url);
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

/** Each panel's staging still under way. */
export class PendingStaging {
  private readonly pending = new Map<number, Promise<unknown>>();

  /** Add `staging` to what panel `id` waits for. */
  track(id: number, staging: Promise<unknown>) {
    const all = Promise.all([this.pending.get(id), staging]);
    this.pending.set(id, all);
    void all.finally(() => {
      if (this.pending.get(id) === all) this.pending.delete(id);
    });
  }

  /** Resolves once none is pending for panel `id`: one added while waiting has to land too. Never rejects. */
  async settled(id: number) {
    for (let p = this.pending.get(id); p; p = this.pending.get(id)) await p.catch(() => {});
  }

  has(id: number) {
    return this.pending.has(id);
  }

  clear() {
    this.pending.clear();
  }
}
