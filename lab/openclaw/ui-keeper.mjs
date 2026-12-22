// Keeps one Control UI tab connected so exec approval cards have a client,
// and lets a lab script act in that tab (labelled as scripted in any video):
//   /app/inbox/message.txt -> typed into the chat box and sent
//   /app/inbox/decision.txt ("allow" or "deny") -> clicks that button on the card
// Screenshots go to /out (ui.png, and one timestamped file per action).
// The gateway secret comes from GATEWAY_SECRET and is never logged.
import { chromium } from "playwright";
import { existsSync, readFileSync, rmSync } from "node:fs";

const stamp = () => new Date().toISOString();
const browser = await chromium.launch();
// RECORD_DIR set: record the tab as video (for the demo); /app/inbox/stop.txt ends it.
const viewport = { width: 1280, height: 860 };
const context = await browser.newContext({
  viewport,
  ...(process.env.RECORD_DIR ? { recordVideo: { dir: process.env.RECORD_DIR, size: viewport } } : {}),
});
const page = await context.newPage();
for (let attempt = 0; ; attempt += 1) {
  try {
    await page.goto(process.env.UI_URL ?? "http://127.0.0.1:18789/");
    break;
  } catch (error) {
    if (attempt > 60) throw error;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
await page.waitForTimeout(4000);
const secret = page.locator('input[type="password"]').first();
if ((await secret.count()) > 0) {
  await secret.fill(process.env.GATEWAY_SECRET ?? "");
  await secret.press("Enter");
  console.log(stamp(), "submitted gateway secret");
}
const shot = async (name) => page.screenshot({ path: `/out/${name}` });
for (let i = 0; ; i += 1) {
  try {
    if (existsSync("/app/inbox/message.txt")) {
      const text = readFileSync("/app/inbox/message.txt", "utf8").trim();
      rmSync("/app/inbox/message.txt");
      const box = page.getByPlaceholder(/Message/i).first();
      await box.click();
      await box.fill(text);
      await box.press("Enter");
      console.log(stamp(), "sent chat message:", text.slice(0, 200));
      await shot(`${stamp()}-sent.png`);
    }
    if (existsSync("/app/inbox/decision.txt")) {
      const decision = readFileSync("/app/inbox/decision.txt", "utf8").trim();
      rmSync("/app/inbox/decision.txt");
      await shot(`${stamp()}-card.png`);
      const name = decision === "allow" ? /allow once/i : /^deny$/i;
      const button = page.getByRole("button", { name }).first();
      await button.click({ timeout: 10000 });
      console.log(stamp(), "clicked", decision);
      await page.waitForTimeout(1500);
      await shot(`${stamp()}-${decision}.png`);
    }
  } catch (error) {
    console.log(stamp(), "action failed:", String(error).slice(0, 300));
  }
  if (existsSync("/app/inbox/stop.txt")) {
    rmSync("/app/inbox/stop.txt");
    console.log(stamp(), "stopping; video saved under", process.env.RECORD_DIR ?? "(not recording)");
    await context.close();
    await browser.close();
    process.exit(0);
  }
  await shot("ui.png");
  if (i % 60 === 0) console.log(stamp(), "alive", page.url().split("#")[0]);
  await page.waitForTimeout(2000);
}
