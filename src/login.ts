#!/usr/bin/env node
// One-time setup: opens the dedicated Camoucat profile on Flow so the user can sign in by hand.
import { createInterface } from "node:readline";
import { BROWSER_LABEL, PROFILE_DIR, closeBrowser, getFlowPage } from "./browser.js";
import { PORT } from "./server.js";

// Firefox/Camoucat locks user_data_dir while open, so warn clearly if the owner server is already running.
const owner = (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(1500) }).then(
  (r) => (r.ok ? r.json() : null),
  () => null,
)) as { name?: string } | null;
if (owner?.name === "flow-mcp") {
  console.error(`Flow Studio / flow-mcp is already running on port ${PORT}. Stop it first so ${BROWSER_LABEL} can open the profile for login.`);
  process.exit(1);
}

const page = await getFlowPage();
await page.bringToFront();
console.log(`${BROWSER_LABEL} is open on ${page.url()}`);
console.log(`Profile: ${PROFILE_DIR}`);
console.log("Sign in to Google in that window, then open or create a Flow project. The session is kept for next time.");
console.log(`When you are signed in, close the ${BROWSER_LABEL} window or press Enter here to save the session and exit.`);

const rl = createInterface({ input: process.stdin, output: process.stdout });
const closed = new Promise<void>((resolve) => {
  page.context().once("close", () => resolve());
});
const enter = new Promise<void>((resolve) => {
  rl.once("line", () => resolve());
});
const sigint = new Promise<void>((resolve) => {
  process.once("SIGINT", () => resolve());
  process.once("SIGTERM", () => resolve());
});
await Promise.race([closed, enter, sigint]);
rl.close();
await closeBrowser();
process.exit(0);
