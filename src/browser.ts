import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";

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

export const VALID_BROWSERS = ["camoucat"] as const;
export type BrowserKind = (typeof VALID_BROWSERS)[number];
export type HostOs = "windows" | "macos" | "linux";

export const HOME_DIR = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
export const CONFIG_FILE = process.env.FLOW_MCP_CONFIG ?? join(HOME_DIR, "config.json");
export const PROFILE_DIR = join(HOME_DIR, "camoucat-profile");
export const BROWSER_LABEL = "Camoucat";

export function hostOs(platform: NodeJS.Platform = process.platform): HostOs {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return "linux";
}

export function parseBrowserKind(raw: unknown, source = "FLOW_MCP_BROWSER"): BrowserKind {
  if (raw === undefined || raw === null) return "camoucat";
  if (typeof raw !== "string") {
    throw new Error(`Invalid ${source}: expected one of ${VALID_BROWSERS.join(", ")}.`);
  }
  const v = raw.trim().toLowerCase();
  if (!v) return "camoucat";
  if ((VALID_BROWSERS as readonly string[]).includes(v)) return v as BrowserKind;
  throw new Error(`Invalid ${source}="${raw}". Allowed values: ${VALID_BROWSERS.join(", ")}.`);
}

export function loadBrowserConfig(envRaw: string | null | undefined = process.env.FLOW_MCP_BROWSER, configPath = CONFIG_FILE): BrowserKind {
  if (typeof envRaw === "string" && envRaw.trim() !== "") {
    return parseBrowserKind(envRaw, "FLOW_MCP_BROWSER");
  }
  if (!existsSync(configPath)) return "camoucat";
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid ${configPath}: expected a JSON object.`);
  }
  const browserField = (parsed as Record<string, unknown>).browser;
  return parseBrowserKind(browserField, `${configPath} "browser"`);
}

// Validate active config eagerly at module load so bad configuration fails fast.
export const BROWSER_KIND: BrowserKind = loadBrowserConfig();

export function getCamoucatLaunchOptions(
  profileDir: string | undefined,
  opts: { headless: boolean; executablePath?: string; platform?: NodeJS.Platform } = { headless: false },
) {
  const base = {
    headless: opts.headless,
    acceptDownloads: true,
    // Match host OS so Ctrl/Meta shortcuts (SELECT_KEY, ControlOrMeta+a) align with the keyboard.
    os: hostOs(opts.platform),
    enable_cache: true,
    executable_path: opts.executablePath ?? (process.env.FLOW_MCP_CAMOUCAT_PATH || undefined),
    firefox_user_prefs: {
      // Prevent background/occluded windows from throttling Flow generation polling.
      "widget.windows.window_occlusion_tracking.enabled": false,
    },
  };
  if (profileDir) {
    return { ...base, persistent_context: true as const, user_data_dir: profileDir };
  }
  return base;
}

async function importCamoucat(): Promise<typeof import("camoucat").Camoucat> {
  // Cold starts on Windows can exceed Camoucat's default 30 s host GPU probe timeout.
  process.env.CAMOUCAT_GPU_PROBE_TIMEOUT_S ??= "90";
  try {
    const mod = await import("camoucat");
    return mod.Camoucat;
  } catch (err) {
    throw new Error(
      `Camoucat package is not available (${err instanceof Error ? err.message : String(err)}). Run \`npm install camoucat && npx camoucat fetch\`.`,
    );
  }
}

let context: BrowserContext | null = null;
let launching: Promise<BrowserContext> | null = null;

// Dedicated Camoucat persistent context: Firefox/Juggler lives inside this Node process and locks
// its profile directory while open, so the owner server (server.ts) is the single process that owns it.
export async function getBrowserContext(profileDir = PROFILE_DIR): Promise<BrowserContext> {
  if (context) return context;
  if (launching) return launching;
  launching = (async () => {
    mkdirSync(profileDir, { recursive: true });
    const Camoucat = await importCamoucat();
    const ctx = await Camoucat({
      ...getCamoucatLaunchOptions(profileDir, { headless: false }),
      persistent_context: true,
      user_data_dir: profileDir,
    });
    ctx.once("close", () => {
      if (context === ctx) context = null;
    });
    context = ctx;
    return ctx;
  })().finally(() => {
    launching = null;
  });
  return launching;
}

// Separate headless Camoucat instance with no persistent profile, used for drawing captions and end cards.
export async function launchHeadlessBrowser(): Promise<Browser> {
  const Camoucat = await importCamoucat();
  return Camoucat(getCamoucatLaunchOptions(undefined, { headless: true }));
}

export async function closeBrowser(): Promise<void> {
  const ctx = context;
  context = null;
  if (!ctx) return;
  await ctx.close().catch(() => {});
}

export async function getFlowPage(contextOverride?: BrowserContext): Promise<Page> {
  const ctx = contextOverride ?? (await getBrowserContext());
  // FLOW_MCP_TAB (part of an address) makes a test copy drive its own tab and never the shared Flow window.
  const only = process.env.FLOW_MCP_TAB;
  const pages = ctx.pages();
  const existing = pages.find((p) => FLOW_HOSTS.test(p.url()) && (!only || p.url().includes(only)));
  if (only && !existing) throw new Error(`No Flow tab whose address contains "${only}" (FLOW_MCP_TAB).`);
  if (existing) {
    await ensureEnglish(existing);
    return existing;
  }
  // Persistent Camoucat contexts start with a single about:blank tab; reuse it instead of leaving a spare tab open.
  const blank = pages.find((p) => p.url() === "about:blank");
  const page = blank ?? (await ctx.newPage());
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
        `Add ?hl=en to the end of Flow's address in the Flow ${BROWSER_LABEL} window, or set your Google account's language to English (myaccount.google.com/language).`,
    );
  }
}
