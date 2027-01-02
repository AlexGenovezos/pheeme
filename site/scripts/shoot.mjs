// Dev helper: screenshot a page at several scroll positions with Playwright's Chromium, or $CHROME.
// Usage: node scripts/shoot.mjs <url> <outPrefix> <width> <height> <scrollY,...> [waitMs]
import { chromium } from "playwright";

const [url, out, w, h, ys, wait = "1200"] = process.argv.slice(2);
if (!ys) throw new Error("Usage: node scripts/shoot.mjs <url> <outPrefix> <width> <height> <scrollY,...> [waitMs]");
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const page = await browser.newPage({ viewport: { width: +w, height: +h }, isMobile: +w < 600 });
await page.goto(url);
await page.waitForTimeout(+wait);
for (const y of ys.split(",")) {
  await page.evaluate(`window.scrollTo(0, ${y.endsWith("%") ? `(document.documentElement.scrollHeight - innerHeight) * ${parseFloat(y) / 100}` : y})`);
  await page.waitForTimeout(+(process.env.SETTLE || 700));
  const path = `${out}-${y.replace("%", "pct")}.png`;
  await page.screenshot({ path });
  console.log(path);
}
await browser.close();
