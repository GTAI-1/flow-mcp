import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

export const FLOW_URL = "https://flow.google.com/";
// Flow's buttons are found by their English names ("Start generation", "Download"...), so Flow has to show in English
// whatever language the Google account uses. `hl=en` on the address does that: `hl=es` turned every label Spanish on
// an English account (2026-10-13), the choice holds through Flow's in-app navigation, and the browser's own language
// changes nothing. It only lasts until the next full page load, so every load adds it and ensureEnglish re-checks.
export const inEnglish = (url: string): string => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};
const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;
export const HOME_DIR = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
// Several Chrome profiles, one Google account each. The user picks which one Flow runs in (flow_profile); the
// choice is remembered across restarts. "default" is the original chrome-profile folder.
const ACTIVE_FILE = join(HOME_DIR, "active-profile");
const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
export const profileDir = (name: string): string =>
  join(HOME_DIR, name === "default" ? "chrome-profile" : `chrome-profile-${name}`);
export function activeProfile(): string {
  try {
    const name = readFileSync(ACTIVE_FILE, "utf8").trim();
    if (PROFILE_NAME.test(name)) return name;
  } catch {}
  return "default";
}
export function listProfiles(): string[] {
  if (!existsSync(HOME_DIR)) return ["default"];
  const names = readdirSync(HOME_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^chrome-profile(-|$)/.test(d.name))
    .map((d) => (d.name === "chrome-profile" ? "default" : d.name.slice("chrome-profile-".length)));
  return [...new Set(["default", ...names])].sort();
}
export const PROFILE_DIR = profileDir(activeProfile());
export const CDP_PORT = Number(process.env.FLOW_MCP_CDP_PORT ?? 9333);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;

const CHROME_PATHS = [
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  // Windows also installs Chrome here: 32-bit builds, and per-user installs made without admin rights.
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

let browser: Browser | null = null;

async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

// Real Chrome with a dedicated profile: Google sign-in works normally and the
// session persists, while the user's everyday profile is never touched.
export function chromeExecutable(): string {
  const chromePath = CHROME_PATHS.find((p) => existsSync(p));
  if (!chromePath) throw new Error("Google Chrome not found. Set FLOW_MCP_CHROME to the Chrome executable path.");
  return chromePath;
}

async function launchChrome(): Promise<void> {
  const chromePath = chromeExecutable();
  const dir = profileDir(activeProfile());
  mkdirSync(dir, { recursive: true });
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${dir}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      inEnglish(FLOW_URL),
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Chrome started but CDP port ${CDP_PORT} never came up.`);
}

export async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  if (!(await cdpUp())) await launchChrome();
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch (e) {
    // On a Mac, Chrome keeps running after its last window is closed, and a new CDP connection then fails with
    // "Browser context management is not supported" (seen 2026-12-07 when the Flow window had no tabs left).
    // Opening one tab through DevTools' own endpoint brings a window back; then connect again.
    if (!/context management is not supported/i.test(String(e))) throw e;
    await fetch(`${CDP_URL}/json/new?${inEnglish(FLOW_URL)}`, { method: "PUT" }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 2500));
    browser = await chromium.connectOverCDP(CDP_URL);
  }
  return browser;
}

export async function getFlowPage(): Promise<Page> {
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  // FLOW_MCP_TAB (part of an address) makes a test copy drive its own tab and never the shared Flow window.
  const only = process.env.FLOW_MCP_TAB;
  const existing = context.pages().find((p) => FLOW_HOSTS.test(p.url()) && (!only || p.url().includes(only)));
  if (only && !existing) throw new Error(`No Flow tab whose address contains "${only}" (FLOW_MCP_TAB).`);
  if (existing) {
    await ensureEnglish(existing);
    return existing;
  }
  const page = await context.newPage();
  await page.goto(inEnglish(FLOW_URL), { waitUntil: "domcontentloaded" });
  await ensureEnglish(page);
  return page;
}

// Reloads Flow in English when it is showing in another language (a page the user opened by hand, or Flow redirecting
// to an address without hl). Sign-in pages are left alone.
export async function ensureEnglish(page: Page): Promise<void> {
  if (!/^https:\/\/flow\.google\.com\//.test(page.url())) return;
  const lang = () => page.evaluate(() => document.documentElement.lang).catch(() => "");
  const now = await lang();
  if (!now || /^en\b/i.test(now)) return;
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.lang, null, { timeout: 15_000 }).catch(() => {});
  const after = await lang();
  if (after && !/^en\b/i.test(after)) {
    throw new Error(
      `Flow is showing in "${after}" and would not switch to English. flow-mcp finds Flow's buttons by their English names. ` +
        `Add ?hl=en to the end of Flow's address in the Flow Chrome window, or set your Google account's language to English (myaccount.google.com/language).`,
    );
  }
}

// Closes the Flow Chrome (the one on the CDP port, which flow-mcp itself launched) and starts it again on another
// profile. The new profile is empty until the user signs in to Google in that window themselves.
export async function switchProfile(name: string): Promise<{ profile: string; previous: string; new_profile: boolean }> {
  if (!PROFILE_NAME.test(name)) throw new Error("Profile name: letters, digits, - and _ only, up to 32 characters.");
  const previous = activeProfile();
  const isNew = !existsSync(profileDir(name));
  if (await cdpUp()) {
    try {
      const b = browser?.isConnected() ? browser : await chromium.connectOverCDP(CDP_URL);
      const s = await b.newBrowserCDPSession();
      await s.send("Browser.close").catch(() => undefined);
    } catch {}
    browser = null;
    for (let i = 0; i < 40 && (await cdpUp()); i++) await new Promise((r) => setTimeout(r, 250));
    if (await cdpUp()) throw new Error(`The Flow Chrome on port ${CDP_PORT} did not close. Close that window and try again.`);
  }
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(ACTIVE_FILE, name);
  await launchChrome();
  return { profile: name, previous, new_profile: isNew };
}
