import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { Page } from "playwright-core";
import { getBrowser } from "./chrome.js";
import { downloadsNow, extensionOf, unpackTakes, useOwnDownloadDir, waitForDownloadedFile } from "./flow.js";
import type { Job, MusicFormat } from "./queue.js";

export const FLOW_MUSIC_URL = "https://www.flowmusic.app/";
const FLOW_MUSIC_HOSTS = /^https:\/\/(www\.)?flowmusic\.app/;
const GENERATE_TIMEOUT_MS = 5 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60_000;

const pause = (page: Page, ms: number) => page.waitForTimeout(ms);

export interface MusicState {
  url: string;
  signedIn: boolean;
  username?: string;
  tier?: string;
  credits_remaining?: number;
  model?: string;
  hint?: string;
}

export interface MusicSongSummary {
  id: string;
  title: string;
  url: string;
  creator?: string;
  sound?: string;
  duration?: string;
}

export interface MusicSongDetail extends MusicSongSummary {
  lyrics?: string;
  audio_url?: string;
  created?: string;
}

/**
 * Returns the open Google Flow Music tab in the dedicated Flow Chrome profile,
 * or opens a new tab at flowmusic.app when none is open yet.
 */
export async function getMusicPage(): Promise<Page> {
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  const existing = context.pages().find((p) => FLOW_MUSIC_HOSTS.test(p.url()));
  if (existing) return existing;
  const page = await context.newPage();
  await page.goto(FLOW_MUSIC_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  return page;
}

async function dismissMusicMenus(page: Page): Promise<void> {
  for (let i = 0; i < 2; i++) {
    if (await page.locator("[role=menu]").count()) {
      await page.keyboard.press("Escape").catch(() => {});
      await pause(page, 250);
    }
  }
}

function parseSettingsMenu(text: string): { username?: string; tier?: string; credits?: number } {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const creditsLine = lines.find((l) => /\bcredits?$/i.test(l));
  const credits = creditsLine ? Number(creditsLine.replace(/[^\d]/g, "")) : undefined;
  const username = lines[0] && !/credits?|theme|account/i.test(lines[0]) ? lines[0] : undefined;
  const tier = lines[1] && /^(member|free|pro|ultra|plus)$/i.test(lines[1]) ? lines[1] : undefined;
  return {
    username,
    tier,
    credits: credits !== undefined && !Number.isNaN(credits) ? credits : undefined,
  };
}

async function readMusicCreditsAndUser(page: Page): Promise<{ username?: string; tier?: string; credits?: number }> {
  await dismissMusicMenus(page);
  const trigger = page.getByRole("button", { name: "Settings menu" }).first();
  if (!(await trigger.isVisible().catch(() => false))) return {};
  await trigger.click({ timeout: 5000 });
  const menu = page.locator("[role=menu]").first();
  try {
    await menu.waitFor({ state: "visible", timeout: 5000 });
    return parseSettingsMenu(await menu.innerText());
  } finally {
    await dismissMusicMenus(page);
  }
}

async function readActiveChatModel(page: Page): Promise<string | undefined> {
  const chatSettings = page.getByRole("button", { name: "Chat settings" }).first();
  if (!(await chatSettings.isVisible().catch(() => false))) return undefined;
  await chatSettings.click({ timeout: 5000 }).catch(() => {});
  const menu = page.locator("[role=menu]").first();
  try {
    await menu.waitFor({ state: "visible", timeout: 4000 });
    const text = await menu.innerText();
    const m = text.match(/Instrument\s+Frontier music models\s+([^\n]+)/i);
    const val = m?.[1]?.trim();
    return val && !/^select$/i.test(val) ? val : undefined;
  } catch {
    return undefined;
  } finally {
    await dismissMusicMenus(page);
  }
}

/**
 * Checks the Google Flow Music session in Chrome (sign-in state, user, tier, credits, model).
 */
export async function getMusicState(detailed = false): Promise<MusicState> {
  const page = await getMusicPage();
  // Wait briefly for initial hydration if the page just opened.
  await page.locator('button[aria-label="Settings menu"], button:has-text("Log in"), button:has-text("Sign in")').first().waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
  const url = page.url();
  const settingsBtn = page.getByRole("button", { name: "Settings menu" }).first();
  const hasAccount = await settingsBtn.isVisible().catch(() => false);
  const signedIn = hasAccount && !/\/(login|signin)|accounts\.google\.com/i.test(url);
  const state: MusicState = { url, signedIn };
  if (!signedIn) {
    state.hint = "Not signed in to Google Flow Music. Open https://www.flowmusic.app/ in the Flow Chrome window and sign in with your Google account.";
    return state;
  }
  if (detailed) {
    const info = await readMusicCreditsAndUser(page).catch((): { username?: string; tier?: string; credits?: number } => ({}));
    state.username = info.username;
    state.tier = info.tier;
    state.credits_remaining = info.credits;
    state.model = await readActiveChatModel(page).catch(() => undefined);
  }
  return state;
}

export type MusicSource = "my-songs" | "favorites" | "profile" | "featured" | "session";

async function collectVisibleSongs(page: Page, limit: number): Promise<MusicSongSummary[]> {
  const raw = await page.evaluate(() => {
    const seen = new Map<string, { id: string; title: string; url: string; creator?: string; sound?: string; duration?: string }>();
    for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href*="/song/"]')) {
      const href = a.getAttribute("href") ?? "";
      const id = href.match(/\/song\/([0-9a-f-]{36})/i)?.[1];
      if (!id) continue;
      const titleFromLink = (a.innerText || "").replace(/\s+/g, " ").trim();
      const card = a.closest("article, li, [data-testid], div.group") ?? a.parentElement?.parentElement;
      const playBtn = card?.querySelector<HTMLButtonElement>('button[aria-label^="Play "]');
      const moreBtn = card?.querySelector<HTMLButtonElement>('button[aria-label^="More options for "]');
      const titleFromAria =
        moreBtn?.getAttribute("aria-label")?.replace(/^More options for\s+/i, "").trim() ||
        playBtn?.getAttribute("aria-label")?.replace(/^Play\s+/i, "").trim();
      const title = titleFromLink || titleFromAria || "";
      if (!title && seen.has(id)) continue;
      const existing = seen.get(id);
      if (existing) {
        if (!existing.title && title) existing.title = title;
        continue;
      }
      const lines = (card instanceof HTMLElement ? card.innerText : "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && l !== title);
      const duration = lines.find((l) => /^\d+:\d{2}$/.test(l));
      seen.set(id, {
        id,
        title: title || id,
        url: `https://www.flowmusic.app/song/${id}`,
        sound: lines.find((l) => l.length > 25 && !/^\d+(\.\d+)?[kKmM]?$/.test(l)),
        creator: lines.find((l) => l.length > 0 && l.length <= 40 && !/^\d+(\.\d+)?[kKmM]?$/.test(l) && !/^\d+:\d{2}$/.test(l) && !l.includes(",")),
        duration,
      });
    }
    return [...seen.values()];
  });
  return raw.slice(0, limit);
}

/**
 * Lists songs from Flow Music (`my-songs`, `favorites`, `profile`, `featured`, or current `session`).
 */
export async function listMusicSongs(source: MusicSource = "my-songs", limit = 30): Promise<MusicSongSummary[]> {
  const state = await getMusicState(source === "profile");
  if (!state.signedIn) throw new Error(state.hint);
  const page = await getMusicPage();
  await dismissMusicMenus(page);

  if (source === "session") {
    if (!/\/session/i.test(page.url())) {
      return [];
    }
    const toggle = page.getByRole("button", { name: "Toggle session songs" }).first();
    if (await toggle.isVisible().catch(() => false)) {
      const before = await collectVisibleSongs(page, limit);
      if (before.length) return before;
      await toggle.click().catch(() => {});
      await pause(page, 600);
    }
    return collectVisibleSongs(page, limit);
  }

  const targetUrl =
    source === "my-songs"
      ? `${FLOW_MUSIC_URL}library/my-songs`
      : source === "favorites"
        ? `${FLOW_MUSIC_URL}library/favorites`
        : source === "profile"
          ? `${FLOW_MUSIC_URL}${state.username || ""}`
          : FLOW_MUSIC_URL;

  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await page.locator('a[href*="/song/"]').or(page.getByText(/No songs yet/i)).first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
  await pause(page, 600);
  return collectVisibleSongs(page, limit);
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function resolveSongUrl(page: Page, song: string): Promise<{ id: string; url: string; title?: string }> {
  const trimmed = song.trim();
  const idMatch = trimmed.match(UUID_RE);
  if (idMatch) {
    const id = idMatch[0];
    return { id, url: `${FLOW_MUSIC_URL}song/${id}` };
  }
  const needle = trimmed.toLowerCase();
  for (const src of ["session", "my-songs", "favorites", "featured"] as MusicSource[]) {
    const songs = await listMusicSongs(src, 60).catch(() => []);
    const exact = songs.find((s) => s.title.toLowerCase() === needle);
    if (exact) return { id: exact.id, url: exact.url, title: exact.title };
    const prefix = songs.find((s) => s.title.toLowerCase().startsWith(needle));
    if (prefix) return { id: prefix.id, url: prefix.url, title: prefix.title };
    const sub = songs.find((s) => s.title.toLowerCase().includes(needle));
    if (sub) return { id: sub.id, url: sub.url, title: sub.title };
  }
  throw new Error(`No song matching "${song}" was found in your session, My Songs, Favorites, or Featured.`);
}

async function readSongMeta(page: Page): Promise<{ title?: string; creator?: string; sound?: string; lyrics?: string }> {
  return page.evaluate(() => {
    const main = document.querySelector("main") ?? document.body;
    const text = main.innerText;
    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const soundIdx = lines.findIndex((l) => /^SOUND$/i.test(l));
    const lyricsIdx = lines.findIndex((l) => /^Lyrics$/i.test(l));
    const sound = soundIdx >= 0 ? lines[soundIdx + 1] : undefined;
    const lyrics = lyricsIdx >= 0 ? lines.slice(lyricsIdx + 1).join("\n") : undefined;

    const reserved = /^\/(song|library|session|projects|turntable|settings|pricing|null|login|signin)(\/|$)/i;
    const creatorLink = [...main.querySelectorAll<HTMLAnchorElement>('a[href^="/"]')].find(
      (a) => /^\/[^/]+$/.test(a.getAttribute("href") ?? "") && !reserved.test(a.getAttribute("href") ?? "") && a.innerText.trim(),
    );
    const headerLines = lines.slice(0, soundIdx >= 0 ? soundIdx : 8);
    const creator =
      creatorLink?.innerText.trim() ||
      headerLines.find((l) => !/^(Publish|Unpublish|Follow|Following|SOUND|Lyrics|\d+(\.\d+)?[kKmM]?|.*ago)$/i.test(l));

    let title: string | undefined;
    const docTitle = document.title.trim();
    if (creator && docTitle.toLowerCase().endsWith(` by ${creator.toLowerCase()}`)) {
      title = docTitle.slice(0, docTitle.length - ` by ${creator}`.length).trim();
    } else if (/^.+ by .+$/.test(docTitle) && !/google flow music/i.test(docTitle)) {
      title = docTitle.replace(/\s+by\s+[^]+$/, "").trim();
    }
    if (!title) {
      const h1 = main.querySelector("h1, h2")?.textContent?.trim();
      title =
        h1 ||
        headerLines.find((l) => l !== creator && !/^(Publish|Unpublish|Follow|Following|SOUND|Lyrics|\d+(\.\d+)?[kKmM]?|.*ago)$/i.test(l)) ||
        undefined;
    }
    return { title, creator, sound, lyrics };
  });
}

/**
 * Fetches full details (title, creator, sound prompt, lyrics) for a Flow Music song.
 */
export async function getMusicSong(song: string): Promise<MusicSongDetail> {
  const state = await getMusicState();
  if (!state.signedIn) throw new Error(state.hint);
  const page = await getMusicPage();
  const resolved = await resolveSongUrl(page, song);

  let audioUrl: string | undefined;
  const onResp = (r: { url: () => string }) => {
    const u = r.url();
    if (/storage\.googleapis\.com\/.*\.(m4a|mp3|wav|mp4)/i.test(u)) audioUrl = u;
  };
  page.on("response", onResp);
  try {
    if (page.url() !== resolved.url) {
      await page.goto(resolved.url, { waitUntil: "domcontentloaded" });
    }
    await page.locator('main button[aria-haspopup="menu"]:has(svg.lucide-ellipsis)').first().waitFor({ state: "visible", timeout: 15_000 });
    await pause(page, 1200);
    const meta = await readSongMeta(page);
    return {
      id: resolved.id,
      url: resolved.url,
      title: meta.title || resolved.title || resolved.id,
      creator: meta.creator,
      sound: meta.sound,
      lyrics: meta.lyrics || undefined,
      audio_url: audioUrl,
    };
  } finally {
    page.off("response", onResp);
  }
}

const FORMAT_MENU_LABEL: Record<MusicFormat, string> = {
  mp3: "MP3",
  wav: "WAV",
  m4a: "M4A",
  video: "Download video",
  stems: "Get stems",
};

const FORMAT_EXT: Record<MusicFormat, string> = {
  mp3: ".mp3",
  wav: ".wav",
  m4a: ".m4a",
  video: ".mp4",
  stems: ".zip",
};

async function openDownloadFormat(page: Page, format: MusicFormat): Promise<void> {
  const dlItem = page.getByRole("menuitem", { name: "Download", exact: true }).first();
  await dlItem.waitFor({ state: "visible", timeout: 8000 });
  const dlBox = await dlItem.boundingBox();
  if (!dlBox) throw new Error("Flow Music's Download menu item has no bounding box.");
  await page.mouse.move(dlBox.x + dlBox.width / 2, dlBox.y + dlBox.height / 2);

  const label = FORMAT_MENU_LABEL[format];
  const target = page.getByRole("menuitem", { name: label, exact: true }).first();
  await target.waitFor({ state: "visible", timeout: 6000 });
  const box = await target.boundingBox();
  if (!box) throw new Error(`Flow Music's "${label}" download option is not visible.`);
  // Move horizontally into the submenu first so Radix never collapses it along a diagonal shortcut.
  await page.mouse.move(box.x + 10, dlBox.y + dlBox.height / 2, { steps: 5 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

/**
 * Downloads a Flow Music track (MP3, WAV, M4A, music video, or stems) to `targetStem` (without extension).
 */
export async function downloadMusicSong(song: string, targetStem: string, format: MusicFormat = "mp3"): Promise<{ files: string[]; id: string; title: string; url: string; format: MusicFormat }> {
  const state = await getMusicState();
  if (!state.signedIn) throw new Error(state.hint);
  const page = await getMusicPage();
  const resolved = await resolveSongUrl(page, song);

  if (page.url() !== resolved.url) {
    await page.goto(resolved.url, { waitUntil: "domcontentloaded" });
  }
  const menuBtn = page.locator('main button[aria-haspopup="menu"]:has(svg.lucide-ellipsis)').first();
  await menuBtn.waitFor({ state: "visible", timeout: 15_000 });
  await pause(page, 600);
  const meta = await readSongMeta(page);
  const title = resolved.title || meta.title || resolved.id;

  await useOwnDownloadDir(page);
  const before = downloadsNow();
  await dismissMusicMenus(page);

  // Flow Music serves MP3/WAV/M4A via fetch('/__api/download/...') as well as browser downloads for video/stems.
  // Race both so whichever delivers bytes first wins cleanly, and abort the losing download-dir poller immediately.
  const abort = new AbortController();
  const apiRespPromise = page
    .waitForResponse(
      (r) => r.url().includes("/__api/download/") && r.url().includes(resolved.id) && r.status() === 200,
      { timeout: DOWNLOAD_TIMEOUT_MS },
    )
    .then(async (resp) => {
      const buf = await resp.body();
      if (!buf.length) throw new Error("Empty download response from Flow Music.");
      return { kind: "response" as const, buf, contentType: resp.headers()["content-type"] ?? "" };
    });

  await menuBtn.click({ timeout: 8000 });
  await openDownloadFormat(page, format);

  const fileDownloadPromise = waitForDownloadedFile(page, before, DOWNLOAD_TIMEOUT_MS, abort.signal).then((path) => ({
    kind: "file" as const,
    path,
  }));

  // Prevent unhandled rejection on whichever branch loses the race.
  apiRespPromise.catch(() => {});
  fileDownloadPromise.catch(() => {});

  let winner:
    | { kind: "response"; buf: Buffer; contentType: string }
    | { kind: "file"; path: string };
  try {
    winner = await Promise.any([apiRespPromise, fileDownloadPromise]);
  } finally {
    abort.abort();
  }

  if (winner.kind === "response") {
    const ext =
      winner.contentType.includes("zip")
        ? ".zip"
        : winner.contentType.includes("wav")
          ? ".wav"
          : winner.contentType.includes("mp4") || winner.contentType.includes("m4a")
            ? format === "video"
              ? ".mp4"
              : ".m4a"
            : winner.contentType.includes("mpeg")
              ? ".mp3"
              : FORMAT_EXT[format];
    const dest = `${targetStem}${ext}`;
    writeFileSync(dest, winner.buf);
    if (ext === ".zip") {
      return { files: unpackMusicZip(dest, targetStem), id: resolved.id, title, url: resolved.url, format };
    }
    return { files: [dest], id: resolved.id, title, url: resolved.url, format };
  }

  const detected = extensionOf(winner.path);
  const ext = detected === ".bin" ? FORMAT_EXT[format] : detected;
  const dest = `${targetStem}${ext}`;
  renameSync(winner.path, dest);
  if (ext === ".zip") {
    return { files: unpackMusicZip(dest, targetStem), id: resolved.id, title, url: resolved.url, format };
  }
  return { files: [dest], id: resolved.id, title, url: resolved.url, format };
}

function unpackMusicZip(zip: string, targetStem: string): string[] {
  if (extname(zip).toLowerCase() !== ".zip") return [zip];
  const files = unpackTakes(zip, targetStem);
  return files;
}

async function setSwitch(page: Page, ariaLabel: string, on: boolean): Promise<void> {
  const sw = page.getByRole("switch", { name: ariaLabel, exact: true }).first();
  await sw.waitFor({ state: "visible", timeout: 8000 });
  const checked = (await sw.getAttribute("aria-checked")) === "true";
  if (checked !== on) {
    await sw.click();
    await pause(page, 300);
  }
}

async function pickComposeModel(page: Page, model: string): Promise<void> {
  const modelBtn = page.locator('div:has(> label:text-is("Model")) button').first();
  await modelBtn.waitFor({ state: "visible", timeout: 6000 });
  if ((await modelBtn.innerText()).toLowerCase().includes(model.toLowerCase())) return;
  await modelBtn.click();
  const items = page.getByRole("menuitem");
  await items.first().waitFor({ state: "visible", timeout: 5000 });
  const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const idx = names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
  if (idx < 0) {
    await dismissMusicMenus(page);
    throw new Error(`Flow Music model "${model}" not found. Available: ${names.join("; ")}`);
  }
  await items.nth(idx).click();
  await pause(page, 400);
}

async function pickChatModel(page: Page, model: string): Promise<void> {
  await page.getByRole("button", { name: "Chat settings" }).first().click();
  const instr = page.locator("[role=menuitem]").filter({ hasText: /^Instrument/i }).first();
  await instr.waitFor({ state: "visible", timeout: 5000 });
  await instr.click();
  const items = page.getByRole("menuitem");
  await items.first().waitFor({ state: "visible", timeout: 5000 });
  const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const idx = names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
  if (idx < 0) {
    await dismissMusicMenus(page);
    throw new Error(`Flow Music model "${model}" not found. Available: ${names.join("; ")}`);
  }
  await items.nth(idx).click();
  await pause(page, 300);
  await dismissMusicMenus(page);
}

async function sessionSongIds(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const ids: string[] = [];
    for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href*="/song/"]')) {
      const id = a.getAttribute("href")?.match(/\/song\/([0-9a-f-]{36})/i)?.[1];
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  });
}

async function waitForGeneratedSongs(page: Page, beforeIds: string[], job: Job): Promise<string[]> {
  const before = new Set(beforeIds);
  const deadline = Date.now() + GENERATE_TIMEOUT_MS;
  let lastCount = 0;
  let stablePolls = 0;

  while (Date.now() < deadline) {
    await pause(page, 2500);
    const status = await page.evaluate((knownIds) => {
      const seen = new Set(knownIds);
      const fresh: { id: string; ready: boolean }[] = [];
      for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href*="/song/"]')) {
        const id = a.getAttribute("href")?.match(/\/song\/([0-9a-f-]{36})/i)?.[1];
        if (!id || seen.has(id) || fresh.some((x) => x.id === id)) continue;
        const card = a.closest("article, li, [data-testid], div.group") ?? a.parentElement?.parentElement;
        const cardText = card instanceof HTMLElement ? card.innerText : "";
        const hasPlay = Boolean(card?.querySelector('button[aria-label^="Play "]'));
        const hasMore = Boolean(card?.querySelector('button[aria-label^="More options for "]'));
        const busy = /generating|creating|loading|\d+%/i.test(cardText) && !hasPlay;
        fresh.push({ id, ready: !busy && (hasPlay || hasMore) });
      }
      const bodyBusy = /generating|composing|producing|thinking/i.test(document.body.innerText);
      const errorMatch = document.body.innerText.match(/(?:failed to generate|generation failed|insufficient credits|error generating)[^\n]*/i)?.[0];
      return { fresh, bodyBusy, errorMatch };
    }, [...before]);

    if (status.errorMatch && !status.fresh.length) {
      throw new Error(`Flow Music reported an error: ${status.errorMatch}`);
    }

    const ready = status.fresh.filter((s) => s.ready).map((s) => s.id);
    if (status.fresh.length) {
      job.progress = `${ready.length}/${status.fresh.length} track(s) ready`;
    } else if (status.bodyBusy) {
      job.progress = "Flow Music is composing";
    }

    if (ready.length && ready.length === status.fresh.length && !status.bodyBusy) {
      if (ready.length === lastCount) stablePolls++;
      else {
        lastCount = ready.length;
        stablePolls = 0;
      }
      // Wait one extra poll in case Flow Music renders the second variation a second after the first.
      if (stablePolls >= 1 || ready.length >= 2) {
        return ready;
      }
    }
  }
  throw new Error(`Timed out after ${Math.round(GENERATE_TIMEOUT_MS / 1000)}s waiting for Flow Music to finish composing.`);
}

/**
 * Generates music on Google Flow Music (Compose mode or Producer Chat mode) and downloads the result.
 */
export async function runMusicGeneration(job: Job): Promise<string[]> {
  const m = job.params.music;
  if (!m) throw new Error("Missing music parameters on job.");
  const state = await getMusicState(true);
  if (!state.signedIn) throw new Error(state.hint);
  const creditsBefore = state.credits_remaining;
  const page = await getMusicPage();

  const useChat = m.mode === "chat" || Boolean(m.audio_reference);
  let beforeIds: string[] = [];

  if (!useChat) {
    // Open a clean Compose session from home so no prior session songs collide.
    await page.goto(FLOW_MUSIC_URL, { waitUntil: "domcontentloaded" });
    const composeBtn = page.getByRole("button", { name: "Compose" }).first();
    await composeBtn.waitFor({ state: "visible", timeout: 15_000 });
    await composeBtn.click();
    await page.locator('textarea[aria-label="Sound description"]').waitFor({ state: "visible", timeout: 12_000 });
    await pause(page, 500);
    beforeIds = await sessionSongIds(page);

    if (m.instrumental !== undefined) {
      await setSwitch(page, "Toggle instrumental mode", m.instrumental);
    } else if (m.lyrics) {
      await setSwitch(page, "Toggle instrumental mode", false);
    }
    if (m.lyrics && !m.instrumental) {
      const lyricsBox = page.locator('textarea[aria-label="Lyrics"]');
      await lyricsBox.fill(m.lyrics);
    }

    const soundBox = page.locator('textarea[aria-label="Sound description"]');
    await soundBox.fill(m.sound || job.params.prompt);

    const needsAdvanced = Boolean(m.bpm !== undefined || m.length !== undefined || m.seed !== undefined || m.model);
    if (needsAdvanced) {
      await setSwitch(page, "Toggle advanced sound mode", true);
      await pause(page, 300);
      if (m.bpm !== undefined) {
        await page.locator('div:has(> label:text-is("BPM")) input').first().fill(String(m.bpm));
      }
      if (m.length !== undefined) {
        const secs = Math.max(5, Math.round(m.length));
        const formatted = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
        const lenInput = page.locator('div:has(> label:text-is("Length")) input').first();
        await lenInput.fill(formatted);
        await lenInput.blur();
      }
      if (m.seed !== undefined) {
        await page.locator('div:has(> label:text-is("Seed")) input').first().fill(String(m.seed));
      }
      if (m.model) {
        await pickComposeModel(page, m.model);
      }
    }

    if (m.title || m.cover_image) {
      const expand = page.getByRole("button", { name: "Expand Details section" }).first();
      if (await expand.isVisible().catch(() => false)) {
        await expand.click();
        await pause(page, 300);
      }
      if (m.title) {
        await page.locator('textarea[maxlength="100"]').first().fill(m.title);
      }
      if (m.cover_image) {
        if (!existsSync(m.cover_image)) throw new Error(`Cover image not found: ${m.cover_image}`);
        await page.locator('input[type="file"][accept="image/*"]').last().setInputFiles(m.cover_image);
        await pause(page, 1000);
      }
    }

    const generateBtn = page.getByRole("button", { name: "Generate", exact: true }).first();
    if (!(await generateBtn.isEnabled())) {
      throw new Error("Flow Music's Generate button stayed disabled; check your sound description or lyrics.");
    }
    await generateBtn.click();
  } else {
    // Producer Chat mode (supports audio reference + conversational instructions).
    await page.goto(`${FLOW_MUSIC_URL}session`, { waitUntil: "domcontentloaded" });
    const chatBox = page.locator('textarea[aria-label="Chat message"]').first();
    await chatBox.waitFor({ state: "visible", timeout: 15_000 });
    await pause(page, 500);
    beforeIds = await sessionSongIds(page);

    if (m.model) {
      await pickChatModel(page, m.model);
    }
    if (m.audio_reference) {
      if (!existsSync(m.audio_reference)) throw new Error(`Audio reference not found: ${m.audio_reference}`);
      await page.locator('input[aria-label="Upload audio file"]').first().setInputFiles(m.audio_reference);
      await pause(page, 1500);
    }
    if (m.cover_image) {
      if (!existsSync(m.cover_image)) throw new Error(`Cover image not found: ${m.cover_image}`);
      await page.locator('input[aria-label="Upload image file"]').first().setInputFiles(m.cover_image);
      await pause(page, 1000);
    }

    const parts = [m.sound || job.params.prompt];
    if (m.instrumental) parts.push("Make it purely instrumental (no vocals).");
    if (m.lyrics) parts.push(`Use these exact lyrics:\n${m.lyrics}`);
    if (m.title) parts.push(`Title the track "${m.title}".`);
    if (m.bpm !== undefined) parts.push(`Tempo: ${m.bpm} BPM.`);
    if (m.length !== undefined) parts.push(`Target length: ${m.length} seconds.`);

    await chatBox.fill(parts.join("\n\n"));
    const sendBtn = page.getByRole("button", { name: "Send message" }).first();
    await sendBtn.waitFor({ state: "visible", timeout: 5000 });
    await sendBtn.click();
  }

  job.progress = "Flow Music is composing";
  const newIds = await waitForGeneratedSongs(page, beforeIds, job);
  job.progress = `downloading ${newIds.length} track(s)`;

  mkdirSync(job.params.output_dir, { recursive: true });
  const files: string[] = [];
  const titles: string[] = [];
  const format = m.download_format ?? "mp3";
  for (const [i, id] of newIds.entries()) {
    const stem = join(job.params.output_dir, i ? `${job.params.file_stem}-v${i + 1}` : job.params.file_stem);
    const dl = await downloadMusicSong(id, stem, format);
    files.push(...dl.files);
    titles.push(`${dl.title} (${id})`);
  }

  const after = await readMusicCreditsAndUser(page).catch((): { username?: string; tier?: string; credits?: number } => ({}));
  if (creditsBefore !== undefined && after.credits !== undefined) {
    job.credits = creditsBefore - after.credits;
  }
  job.progress = undefined;
  job.note = [`tracks: ${titles.join(", ")}`, `format: ${format}`].join(" · ");
  return files;
}
