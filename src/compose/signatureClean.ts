// Sanitizing signature HTML, for the compose editor and Settings › Signatures, the two places it is drawn.
// Kept apart from `signatures.ts` (which the app loads at launch) so DOMPurify comes with them, and is
// set up on first use.
import DOMPurify from "dompurify";
import { SIGNATURE_OPEN } from "./signatures";

// The signature is the one piece of HTML the app document renders as it is (the editor's `SignatureNode`), so
// beyond scripts it loses whatever could reach outside its own box: stylesheets, form controls, and styles
// that take an element out of the flow or stack it over the app.
const ESCAPING_STYLES = ["position", "z-index"];

let purifier: ReturnType<typeof DOMPurify> | null = null;
function signaturePurifier() {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  purifier.addHook("afterSanitizeAttributes", (node) => {
    const style = (node as Partial<HTMLElement>).style;
    if (!style || !node.hasAttribute("style")) return;
    if (!ESCAPING_STYLES.some((name) => style.getPropertyValue(name) !== "")) return;
    for (const name of ESCAPING_STYLES) style.removeProperty(name);
    if (!node.getAttribute("style")?.trim()) node.removeAttribute("style");
  });
  return purifier;
}

/** Signature HTML made safe to show in the editor and to send. */
export const cleanSignature = (html: string) =>
  signaturePurifier().sanitize(html, {
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: [
      "style",
      "form",
      "input",
      "button",
      "select",
      "textarea",
      "option",
      "dialog",
      "audio",
      "video",
      "source",
    ],
  });

/** Whether two signatures are the same once cleaned: a message's own copy may have been through the editor or Gmail. */
export const sameSignature = (a: string, b: string) => cleanSignature(a) === cleanSignature(b);

/** Whether `inner` is the inside of one signature block: its divs balance, none closes early, no comments. */
function closesOwnBlock(inner: string): boolean {
  if (inner.includes("<!--")) return false;
  let depth = 0;
  for (const tag of inner.matchAll(/<(\/?)div\b/gi)) {
    depth += tag[1] ? -1 : 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/**
 * A message body exactly as `bodyWithSignature` makes it (a line to type on, then the signature) with its
 * signature cleaned the way the editor draws it. A body that never went through the editor (a reply sent
 * unedited) gets it here as it is saved or sent. Any other body, one the editor wrote (already clean) or a
 * draft another client saved, is returned untouched: only the signature's own text is replaced, never re-parsed.
 */
export function cleanBodySignature(html: string): string {
  const start = `<p></p>${SIGNATURE_OPEN}`;
  if (!html.startsWith(start) || !html.endsWith("</div>")) return html;
  const inner = html.slice(start.length, -"</div>".length);
  return closesOwnBlock(inner) ? `${start}${cleanSignature(inner)}</div>` : html;
}
