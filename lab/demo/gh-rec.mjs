// Records a public GitHub page as video: node gh-rec.mjs <url> <seconds>; video goes to /out.
import { chromium } from "playwright";
const [url, seconds] = process.argv.slice(2);
const browser = await chromium.launch();
const viewport = { width: 1280, height: 860 };
const context = await browser.newContext({ viewport, recordVideo: { dir: "/out", size: viewport } });
const page = await context.newPage();
await page.goto(url, { waitUntil: "networkidle", timeout: 60000 }).catch(() => {});
await page.screenshot({ path: `/out/${new Date().toISOString()}-page.png` });
const steps = Number(seconds) * 2;
for (let i = 0; i < steps; i += 1) {
  if (i > 4) await page.mouse.wheel(0, 120);
  await page.waitForTimeout(500);
}
await context.close();
await browser.close();
