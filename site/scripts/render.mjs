// Rasterize an SVG (or HTML page) to PNG with Playwright's Chromium, or $CHROME.
// Usage: node scripts/render.mjs <in.svg|in.html> <out.png> <width> [height]
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const [input, output, w, h = w] = process.argv.slice(2);
if (!input || !output || !w) {
  console.error("usage: render.mjs <in> <out.png> <width> [height]");
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const page = await browser.newPage({ viewport: { width: +w, height: +h } });
if (input.endsWith(".svg")) {
  // Inlined, because a page made with setContent can't load file:// images.
  const src = `data:image/svg+xml;base64,${readFileSync(input, "base64")}`;
  await page.setContent(
    `<!doctype html><html><body style="margin:0">` +
      `<img src="${src}" style="display:block;width:${w}px;height:${h}px;object-fit:contain"></body></html>`,
  );
} else {
  await page.goto(pathToFileURL(input).href);
}
await page.screenshot({ path: output, omitBackground: true });
await browser.close();
console.log(`${output} ${w}x${h}`);
