import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
export const PROFILE_DIR = join(HOME_DIR, "chrome-profile");

// USER LINKS. One Chrome profile can be signed in to several Google accounts at once, and a Google address picks one
// with /u/<n>/ right after the host: https://flow.google.com/u/1/project/<id> is that project in the browser's second
// account (?authuser=<n> means the same). n is the account's place in Chrome's sign-in list, 0 being the default; an
// address without it opens account 0. A project belongs to one account, so an address built without the /u/<n>/ of
// the tab it came from (the old project-root match, "New project" going to the bare home page) landed on account 0 and
// lost the project. Every Flow address is now read with parseFlowLink and built with flowUrl, which keep the account.
export const FLOW_ORIGIN = "https://flow.google.com";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export interface FlowLink {
  /** The /u/<n>/ (or ?authuser=<n>) account index; undefined when the link names none, which Google reads as 0. */
  account?: number;
  projectId?: string;
  /** The path with any /u/<n> prefix and Flow's old labs.google/fx/tools/flow prefix removed, e.g. "/project/<id>". */
  path: string;
}

// Reads any form of Flow link: https://flow.google.com/u/1/project/<id>, the same without /u/1, ?authuser=1, the old
// https://labs.google/fx/tools/flow/project/<id> (with or without a language or /u/<n> segment), a link with no
// https://, or a bare project id.
export function parseFlowLink(link: string): FlowLink {
  const raw = link.trim();
  if (new RegExp(`^${UUID}$`, "i").test(raw)) return { projectId: raw.toLowerCase(), path: `/project/${raw.toLowerCase()}` };
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error(`"${link}" is not a Flow link. Expected something like https://flow.google.com/u/1/project/<id>.`);
  }
  if (!/^(flow\.google\.com|labs\.google)$/i.test(u.hostname)) {
    throw new Error(`"${link}" is not a Flow link (host ${u.hostname}). Expected https://flow.google.com/...`);
  }
  let path = u.pathname;
  let account: number | undefined;
  const take = (re: RegExp) => {
    const m = path.match(re);
    if (m) {
      if (m[1] !== undefined) account = Number(m[1]);
      path = path.slice(m[0].length) || "/";
      if (!path.startsWith("/")) path = `/${path}`;
    }
  };
  if (/^labs\.google$/i.test(u.hostname)) {
    take(/^\/fx(?:\/[a-z]{2}(?:-[a-z]{2})?)?(?=\/)/i);
    take(/^\/u\/(\d+)(?=\/|$)/);
    take(/^\/tools\/flow(?=\/|$)/);
  }
  take(/^\/u\/(\d+)(?=\/|$)/);
  const authuser = u.searchParams.get("authuser");
  if (account === undefined && authuser && /^\d+$/.test(authuser)) account = Number(authuser);
  const projectId = path.match(new RegExp(`^/project/(${UUID})`, "i"))?.[1]?.toLowerCase();
  return { account, projectId, path };
}

export const accountOf = (url: string): number | undefined => {
  try {
    return parseFlowLink(url).account;
  } catch {
    return undefined;
  }
};

// The account flow-mcp last saw Flow in, kept on disk so a Flow window opened after a restart comes up in the same
// account. The Flow tab itself is the truth: getFlowPage updates this from whatever address the tab is on.
const ACCOUNT_FILE = join(HOME_DIR, "account");
let account: number | undefined = (() => {
  try {
    const n = Number(readFileSync(ACCOUNT_FILE, "utf8").trim());
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
})();
export const currentAccount = (): number | undefined => account;
export function rememberAccount(n: number | undefined): void {
  if (n === account) return;
  account = n;
  try {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(ACCOUNT_FILE, n === undefined ? "" : String(n));
  } catch {
    // only a convenience for the next start
  }
}

// A Flow address in the given account (default: the current one), e.g. flowUrl("/project/<id>", 1).
export function flowUrl(path = "/", n: number | undefined = account): string {
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${FLOW_ORIGIN}${n !== undefined ? `/u/${n}` : ""}${p}`;
}

// The project grid's address for any address inside a project (an edit, a collection, a character), keeping the
// host, any /u/<n>/ and any older path prefix exactly as the tab has them.
export function projectRoot(url: string): string | undefined {
  return url.match(new RegExp(`^https://[^?#]*?/project/${UUID}`, "i"))?.[0];
}

export interface GoogleAccount {
  /** The n of /u/<n>/; null for an account Chrome remembers but is signed out of. */
  index: number | null;
  email: string;
  name: string;
  signed_in: boolean;
}

// The Google accounts in the Flow Chrome profile, in Chrome's order. ListAccounts is what Google's own account switcher
// reads; it answers a POST with the browser's cookies (a GET gets a 400). The context's own request client carries
// those cookies, so no tab opens. Each row: [2] name, [3] email, [7] the /u/<n> index (null when signed out),
// [9] 1 while the session is live. (Read 2026-12-17.)
export async function listAccounts(): Promise<GoogleAccount[]> {
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  const res = await context.request.post("https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&json=standard", { timeout: 15_000 });
  if (!res.ok()) throw new Error(`Google's account list answered ${res.status()}.`);
  const data = JSON.parse(await res.text()) as [string, unknown[][]];
  return (data[1] ?? []).map((r) => {
    const index = typeof r[7] === "number" ? (r[7] as number) : null;
    return { index, email: String(r[3] ?? ""), name: String(r[2] ?? ""), signed_in: index !== null && r[9] === 1 };
  });
}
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
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      inEnglish(flowUrl("/")),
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
    await fetch(`${CDP_URL}/json/new?${inEnglish(flowUrl("/"))}`, { method: "PUT" }).catch(() => undefined);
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
  // With several Flow tabs open, the one showing a project wins (in the current account first), so a home-page tab
  // left behind does not hide the project the user is working in.
  const flowTabs = context.pages().filter((p) => FLOW_HOSTS.test(p.url()) && (!only || p.url().includes(only)));
  const inProject = (p: Page) => projectRoot(p.url()) !== undefined;
  const sameAccount = (p: Page) => (accountOf(p.url()) ?? 0) === (account ?? 0);
  const existing =
    flowTabs.find((p) => inProject(p) && sameAccount(p)) ?? flowTabs.find(inProject) ?? flowTabs.find(sameAccount) ?? flowTabs[0];
  if (only && !existing) throw new Error(`No Flow tab whose address contains "${only}" (FLOW_MCP_TAB).`);
  if (existing) {
    // The tab is the truth: a project the user opened by hand under /u/1/ makes account 1 the current one.
    rememberAccount(accountOf(existing.url()) ?? 0);
    await ensureEnglish(existing);
    return existing;
  }
  const page = await context.newPage();
  await page.goto(inEnglish(flowUrl("/")), { waitUntil: "domcontentloaded" });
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
