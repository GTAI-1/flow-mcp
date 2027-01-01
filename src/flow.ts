import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { CDPSession, Locator, Page } from "playwright-core";
import { HOME_DIR, getFlowPage, inEnglish } from "./chrome.js";
import type { Job } from "./queue.js";
import { extractZip } from "./platform.js";

export interface FlowState {
  url: string;
  signedIn: boolean;
  inProject: boolean;
  plan?: string;
  credits_remaining?: number;
  composer?: string;
  hint?: string;
}

const IMAGE_TIMEOUT_MS = 3 * 60_000;
const VIDEO_TIMEOUT_MS = 12 * 60_000;
const FAILURE_TEXT = /failed|couldn.t|unable/i;

const pause = (page: Page, ms: number) => page.waitForTimeout(ms);

// `detailed` opens the account panel to read the balance, so it must not run while a generation is driving the page.
export async function getFlowState(detailed = false): Promise<FlowState> {
  const page = await getFlowPage();
  const url = page.url();
  // Signed-out visitors are bounced to the marketing page or Google's sign-in.
  const signedIn = !/\/about|accounts\.google\.com/.test(url);
  const inProject = /\/project\//.test(url);
  const state: FlowState = { url, signedIn, inProject };
  if (!signedIn) state.hint = "Not signed in. Run `npm run login` and sign in to Google in the Flow Chrome window.";
  else if (!inProject) state.hint = "Signed in, but no project is open. Open or create a project in the Flow Chrome window.";
  else if (detailed) {
    state.plan = await page.getByRole("button", { name: "Account details" }).innerText().then((t) => t.trim().split("\n")[0], () => undefined);
    state.credits_remaining = await readCredits(page).catch(() => undefined);
    state.composer = await settingsTrigger(page).innerText().then((t) => t.replace(/\s+/g, " ").trim(), () => undefined);
  }
  return state;
}

// Menus close on Escape; the account panel does not and needs its own close button.
async function dismissOverlays(page: Page): Promise<void> {
  await leaveSideMenu(page);
  await closeWhatsNew(page);
  await page.keyboard.press("Escape");
  const closePanel = page.getByRole("button", { name: "Close account panel" });
  if (await closePanel.isVisible().catch(() => false)) await closePanel.click({ timeout: 5000 }).catch(() => {});
  await clearBackdrops(page);
}

// Flow's "What's new" popup (mapped 2026-12-06 after every image job of another app failed on 'Settings trigger').
// After an update Flow opens dialog "What's new" (`flow-change-log-modal`) over the project once: an iframe of slides
// whose `Next` controls are labels with role=button, and below it `View all changelogs` (closes it and leaves the
// project for /changelogs) and `Get started`. Escape and the blurred backdrop do nothing and `Get started` stays
// disabled until the last slide has been shown, so the page behind it cannot be used and every step waits out its
// timeout. This pages through the slides and presses Get started; if that never enables, View all changelogs closes
// it and the project is loaded again.
export async function closeWhatsNew(page: Page): Promise<boolean> {
  const modal = page.locator("flow-change-log-modal");
  if (!(await modal.count().catch(() => 0))) return false;
  if (process.env.FLOW_MCP_DEBUG) console.error("[flow-mcp] closing Flow's What's new popup");
  const start = modal.getByRole("button", { name: "Get started" });
  const slides = modal.frameLocator("iframe");
  for (let i = 0; i < 15 && !(await start.isEnabled().catch(() => false)); i++) {
    const next = slides.getByRole("button", { name: "Next" }).locator("visible=true").first();
    if (!(await next.count().catch(() => 0))) {
      await pause(page, 700);
      continue;
    }
    await next.click({ timeout: 3000 }).catch(() => {});
    await pause(page, 600);
  }
  if (await start.isEnabled().catch(() => false)) {
    await start.click({ timeout: 5000 }).catch(() => {});
  } else {
    const back = page.url();
    const all = modal.getByRole("button", { name: "View all changelogs" });
    if (await all.count()) {
      await all.click({ timeout: 5000 }).catch(() => {});
      await page.waitForURL(/\/changelogs/, { timeout: 10_000 }).catch(() => {});
      await page.goto(inEnglish(back), { waitUntil: "domcontentloaded" });
      await pause(page, 2500);
    }
  }
  await modal.waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
  if (await modal.count().catch(() => 0)) {
    throw new Error("Flow is showing its \"What's new\" popup and it would not close. Close it in the Flow window (page through it and press Get started), then try again.");
  }
  return true;
}

// Some of Flow's menus ignore Escape (the agent's model menu did, 2026-10-13), and the invisible backdrop behind an
// open menu ("cdk-overlay-backdrop settings-menu-backdrop") then swallows every click on the page: that is how an agent
// batch failed with "Could not switch Agent mode on". Clicking the backdrop is how such a menu closes, picking nothing.
async function clearBackdrops(page: Page): Promise<void> {
  const showing = page.locator(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
  for (let i = 0; i < 4 && (await showing.count().catch(() => 0)); i++) {
    await showing.last().click({ force: true, timeout: 4000 }).catch(() => {});
    await pause(page, 500);
  }
}

// The agent's switch was renamed "Agent" -> "Flow Agent" (seen 2026-11-21); either name, and nothing else, is it.
// Any case: some accounts were shown "Flow agent" (reported 2026-11-28).
export const AGENT_SWITCH = /^(Flow )?Agent$/i;
const agentToggle = (page: Page) => page.getByRole("button", { name: AGENT_SWITCH });

// AGENT-FIRST LAYOUT (Settings > General > "Use the new Flow Agent", early access for Ultra from 2026-12-15, mapped
// 2026-12-16). There is no Flow Agent switch: the prompt box ("Describe your goal, @ to add media, / for direct
// prompting") talks to the agent unless a direct command is picked by typing "/" (listbox "Commands": /image, /video,
// /animate = start and end frames). A picked command shows as a chip outside the editor (div.direct-command-chip, text
// "Image" + button "Remove command") and brings back the "Settings trigger" with the old popover, minus the
// Image|Video and Frames|Ingredients radios (the command chooses those).
async function isAgentFirst(page: Page): Promise<boolean> {
  if (await agentToggle(page).isVisible().catch(() => false)) return false;
  if (await page.getByRole("button", { name: "Remove command" }).isVisible().catch(() => false)) return true;
  return page.getByRole("textbox", { name: /for direct prompting/ }).isVisible().catch(() => false);
}

type DirectCommand = "image" | "video" | "animate";

// null = no command: the prompt goes to the agent.
async function useCommand(page: Page, command: DirectCommand | null): Promise<void> {
  const remove = page.getByRole("button", { name: "Remove command" });
  if (await remove.isVisible().catch(() => false)) {
    await remove.click({ timeout: 5000 });
    await pause(page, 500);
  }
  if (!command) return;
  await clearPrompt(page);
  await page.keyboard.type("/");
  const option = page.getByRole("listbox", { name: "Commands" }).getByRole("option", { name: new RegExp(`^/${command}\\b`) });
  await option.waitFor({ state: "visible", timeout: 5000 });
  await option.click();
  if (!(await remove.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false)))
    throw new Error(`Flow's /${command} command did not take: the prompt box is still talking to the agent.`);
  await pause(page, 600);
}

// The agent's own image model, set to the newest Nano Banana like single images. Best effort: a batch never fails over it.
// Since 2026-11-21 it is a radio group "Model" inside the "Image defaults" sub-panel (radios "🍌 Nano Banana 2.1" ...).
async function pickAgentImageModel(page: Page, scope: Locator = page.locator("flow-agent-panel")): Promise<void> {
  const group = scope.getByRole("radiogroup", { name: "Model" });
  const radios = group.getByRole("radio");
  if (!(await radios.first().isVisible().catch(() => false))) return;
  // The radios are bare <input>s named by their <label>: no aria-label, no text of their own, so reading attributes gave
  // empty names and the agent silently stayed on its old model (found 2026-12-08 when Nano Banana 3 arrived). The
  // accessibility snapshot carries the computed names, in the same order as the radios.
  const names = [...(await group.ariaSnapshot()).matchAll(/- radio "((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\s+/g, " ").trim());
  const index = names.length === (await radios.count()) ? newestNanoBanana(names) : -1;
  if (index < 0 || (await radios.nth(index).isChecked().catch(() => true))) return;
  // A click on the <input> itself times out (its label takes the pointer); the label's own text is what a person clicks.
  await group.getByText(names[index], { exact: true }).first().click({ timeout: 4000 }).catch(() => radios.nth(index).click({ timeout: 2000, force: true }).catch(() => {}));
  await pause(page, 400);
}

// The agent settings panel replaces the composer, hiding the Agent button. Back leaves it; since 2026-11-21 the defaults
// sit one level deeper ("Image defaults"), so it can take two Backs. Changes there save as they are made.
// Since 2026-11-24 an agent conversation stays open as a panel docked on the right (`flow-agent-panel`, header with
// "Open session history", "Agent settings", "Close"). While it shows, the page's own prompt box, Settings trigger and
// Flow Agent switch are gone, so every job that needs the plain composer closes it first. Closing it ends nothing.
async function closeAgentPanel(page: Page): Promise<void> {
  const close = page.locator("flow-agent-panel .agent-panel-header").getByRole("button", { name: "Close", exact: true });
  if (await close.isVisible().catch(() => false)) {
    await close.click({ timeout: 5000 }).catch(() => {});
    await pause(page, 1000);
  }
}

async function closeAgentSettings(page: Page): Promise<void> {
  // Agent-first layout: the defaults open in Flow's own Settings dialog (Close), the confirm and mode choices in a
  // popover, dialog "Agent settings" (Escape or a click on its backdrop).
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  if (await settings.isVisible().catch(() => false)) {
    await settings.getByRole("button", { name: "Close", exact: true }).click({ timeout: 5000 }).catch(() => {});
    await pause(page, 600);
  }
  if (await page.getByRole("dialog", { name: "Agent settings", exact: true }).isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await pause(page, 400);
    await clearBackdrops(page);
  }
  const back = page.locator("flow-agent-panel").getByRole("button", { name: "Back", exact: true });
  for (let i = 0; i < 3 && (await back.isVisible().catch(() => false)); i++) {
    await clearBackdrops(page);
    await back.click({ timeout: 5000 }).catch(() => {});
    await pause(page, 800);
  }
}

// The balance only shows inside the account panel. That panel also holds "Sign out": never touch anything else in it.
async function readCredits(page: Page): Promise<number | undefined> {
  await dismissOverlays(page);
  await scrollToTop(page);
  await page.getByRole("button", { name: "Account details" }).click({ timeout: 5000 });
  const link = page.getByRole("link", { name: /Google Flow credits/ });
  try {
    await link.waitFor({ state: "visible", timeout: 5000 });
    const n = Number((await link.innerText()).replace(/[^\d]/g, ""));
    return Number.isNaN(n) ? undefined : n;
  } finally {
    await dismissOverlays(page);
    await pause(page, 300);
  }
}

const settingsTrigger = (page: Page) => page.getByRole("button", { name: "Settings trigger" });

// Every finished tile carries its media id in data-media-id; some thumbnails also have it in the URL, but Flow
// serves signed /asb/ links with no uuid, so the attribute comes first and the URL is only a fallback.
// Video tiles at rest expose neither, and their signed thumbnail URL is re-signed over time - using it as a handle
// made old tiles look new. Titles are stable, so an id-less tile is identified by its title instead.
const TILE_ID_JS = `(tile) => {
  if (tile.querySelector("flow-collection-tile")) return undefined;
  const media = tile.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
  const id = media && (media.getAttribute("data-media-id") || media.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0]);
  if (id) return id;
  const title = tile.getAttribute("aria-label");
  return title ? "title:" + title : undefined;
}`;

export async function mediaIds(page: Page): Promise<string[]> {
  return page.evaluate(
    (js) => [...document.querySelectorAll("flow-grid-tile-container")].map(eval(js)).filter(Boolean) as string[],
    TILE_ID_JS,
  );
}

// The grid is virtualised and the top bar hides once it is scrolled, so every step starts from the top,
// where new tiles appear.
async function scrollToTop(page: Page): Promise<void> {
  await page.evaluate(() => document.querySelectorAll(".page-container").forEach((e) => (e.scrollTop = 0)));
  await pause(page, 400);
}

// Titles survive re-scans; the signed thumbnail URL used as a fallback handle does not (Flow re-signs it), so
// anything that has to find the same tile again should go through here.
const tileOf = (page: Page, asset: FlowAsset) =>
  asset.name
    ? page.locator(`flow-grid-tile-container[aria-label="${asset.name.replace(/"/g, '\\"')}"]`).first()
    : mediaTile(page, asset.id!);

const mediaTile = (page: Page, id: string) =>
  page
    .locator(
      id.startsWith("title:")
        ? `flow-grid-tile-container[aria-label="${id.slice(6).replace(/"/g, '\\"')}"]`
        : `flow-grid-tile-container:has([data-media-id="${id}"]), flow-grid-tile-container:has([src*="${id}"])`,
    )
    .first();

// A failed generation becomes a <flow-error-tile> ("Failed ... You have not been charged") with Flow's own Retry
// button. Old failures can sit anywhere in the grid, so only error tiles above the first already-known tile count.
export async function newErrorTiles(page: Page, known: Iterable<string>): Promise<number> {
  return page.evaluate(([ids, js]: [string[], string]) => {
    const seen = new Set(ids);
    let errors = 0;
    for (const tile of document.querySelectorAll("flow-grid-tile-container")) {
      const id = (eval(js) as (t: Element) => string | undefined)(tile);
      if (id && seen.has(id)) break;
      if (tile.querySelector("flow-error-tile")) errors++;
    }
    return errors;
  }, [[...known], TILE_ID_JS] as [string[], string]);
}

// Flow says WHY on the tile (".error-message-text"): a busy server, or a policy refusal such as "This prompt might
// violate our policies about generating prominent people". The second never succeeds on retry, so it must not be
// retried and the user must see Flow's own words, not a generic "failed".
async function errorReason(page: Page): Promise<string> {
  return page
    .locator("flow-grid-tile-container flow-error-tile")
    .first()
    .evaluate((el) => ((el.querySelector(".error-message-text") as HTMLElement | null)?.innerText || (el as HTMLElement).innerText).replace(/\s+/g, " ").trim())
    .catch(() => "");
}
const POLICY = /polic|violat|prominent|safety|not allowed|guideline/i;

// Flow's Retry replaces the failed tile with a fresh render of the same prompt and settings, free of charge.
// Tiles produced by Agent mode only offer Delete, so the button may not be there at all.
async function retryErrorTile(page: Page, tile: Locator): Promise<boolean> {
  await hoverTile(page, tile);
  const retry = tile.getByRole("button", { name: "Retry" });
  if (!(await retry.isVisible({ timeout: 2000 }).catch(() => false))) return false;
  await retry.click({ timeout: 10_000 });
  await pause(page, 1500);
  await scrollToTop(page);
  return true;
}

// Big batches put more new tiles in the grid than Flow renders at once, so this walks down from the top, pressing
// Retry on every failed tile it meets, until it reaches a tile that existed before the job (or the end of the grid).
// Agent-mode failures offer no Retry button; the walk then stops and reports what it counted.
export async function retryNewErrorTiles(
  page: Page,
  known: Iterable<string>,
  dryRun = false,
): Promise<{ errors: number; reachedKnown: boolean; retried: number }> {
  const ids = [...known];
  let errors = 0;
  let retried = 0;
  let reachedKnown = false;
  let retryable = true;
  for (let pass = 0; pass < 80; pass++) {
    await scrollToTop(page);
    let found = false;
    for (let step = 0; step < 60 && !found && !reachedKnown; step++) {
      const state = await page.evaluate(([known, js]: [string[], string]) => {
        const seen = new Set(known);
        for (const tile of document.querySelectorAll("flow-grid-tile-container")) {
          const id = (eval(js) as (t: Element) => string | undefined)(tile);
          const name = tile.getAttribute("aria-label");
          if ((id && seen.has(id)) || (name && seen.has(name))) return "known";
          if (tile.querySelector("flow-error-tile")) return "error";
        }
        return "none";
      }, [ids, TILE_ID_JS] as [string[], string]);
      if (state === "known") reachedKnown = true;
      else if (state === "error") {
        found = true;
        errors++;
        if (dryRun) break;
        retryable = await retryErrorTile(page, page.locator("flow-grid-tile-container:has(flow-error-tile)").first());
        if (!retryable) break;
        retried++;
      } else {
        const moved = await page.evaluate(() => {
          const el = document.querySelector(".page-container");
          if (!el) return false;
          const top = el.scrollTop;
          el.scrollTop = top + el.clientHeight * 0.8;
          return el.scrollTop > top;
        });
        if (!moved) reachedKnown = true;
        await pause(page, 400);
      }
    }
    // A successful Retry reshuffles the grid (the new render jumps to the top), so the walk starts again.
    if (!found || dryRun || !retryable) break;
  }
  await scrollToTop(page);
  return { errors, reachedKnown, retried };
}

type MediaKind = "image" | "video";

// New tiles that can be the result we are waiting for. Three things looked "new" here without being it (2026-10-09:
// 31 finished clips reported failed with "tile menu has no Download item. It offered: Delete"):
// - our OWN uploads (first/last frames, references - always named fm-<job>-...): an upload's tile shows up while it is
//   still processing and only gets its final id a moment later, after the "before" snapshot, so it read as new;
// - a tile of the wrong kind, such as the still that "Save frame" makes on the way to a continuation clip;
// - a tile still rendering ("NN%").
export interface GridTile {
  id?: string;
  kind: string;
  label: string;
  busy: boolean;
}

// Which tiles of the grid are new since `before` (the ids listed top to bottom at that moment). New tiles are put on
// top, so when the old list is found again further down, everything above it is new - also a video that carries a title
// already in the grid. Videos are known by title only, Flow repeats its titles, and an edited clip starts out with its
// source's own title: such a clip never counted as new and the job timed out after it was made and paid for (reported
// 2026-12-11). Two new videos can share one title too, so a title may come back twice.
export function pickFresh(tiles: GridTile[], before: string[], kind?: string): string[] {
  const known = tiles.filter((t) => t.id);
  const aligned = (k: number) => known.length - k >= Math.min(before.length, 3) && known.slice(k).every((t, i) => i >= before.length || t.id === before[i]);
  const extra = known.length - before.length;
  let added = 0;
  if (before.length && (!aligned(0) || (extra > 0 && aligned(extra)))) {
    for (let k = 1; k < known.length && !added; k++) if (aligned(k)) added = k;
  }
  const ours = known.filter((t, i) => (i < added || !before.includes(t.id!)) && !t.label.startsWith("fm-") && !t.busy && (!kind || t.kind === kind));
  return ours.map((t) => t.id!).filter((id, i, all) => id.startsWith("title:") || all.indexOf(id) === i);
}

export async function freshMedia(page: Page, before: string[], kind?: MediaKind): Promise<string[]> {
  const tiles = await page.evaluate(
    (js) => {
      const idOf = eval(js) as (t: Element) => string | undefined;
      return [...document.querySelectorAll("flow-grid-tile-container")].map((t) => ({
        id: idOf(t),
        kind: t.querySelector("flow-video-tile") ? "video" : t.querySelector("flow-image-tile") ? "image" : "other",
        label: t.getAttribute("aria-label") ?? "",
        // For the first seconds after Start generation, before any "NN%" shows, a new video tile is titled with the
        // prompt itself and has no thumbnail; then it takes a short title of Flow's own and counts up; finished, it
        // has its thumbnail (watched live 2026-10-16, a 4 s clip: prompt title at 9 s, "0%" at 12 s, 100% at 34 s,
        // thumbnail at 35 s). The old test - no "NN%" means done - took the tile in those first seconds and lost a
        // user's clip. A video without its thumbnail counts as busy.
        busy:
          /\d+%/.test((t as HTMLElement).innerText) ||
          (!!t.querySelector("flow-video-tile") && !t.querySelector('img[alt="Generated video thumbnail"], video')),
      }));
    },
    TILE_ID_JS,
  );
  return pickFresh(tiles, before, kind);
}

async function waitForNewMedia(page: Page, before: string[], count: number, timeoutMs: number, job?: Job, kind?: MediaKind): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let retriesLeft = job?.params.retries ?? 1;
  let failures = 0;
  let seen = "";
  while (Date.now() < deadline) {
    await pause(page, 2000);
    const fresh = await freshMedia(page, before, kind);
    // New tiles are listed first, so anything beyond the requested count is not ours.
    if (fresh.length >= count) {
      const picked = fresh.slice(0, count);
      // A video has no media id and is tracked by its title, which Flow may still change right after finishing: take
      // it only once the same titles show twice running, or the download looks for a name that no longer exists.
      const settled = !picked.some((id) => id.startsWith("title:")) || picked.join("|") === seen;
      if (settled) return picked;
      seen = picked.join("|");
      if (job) job.progress = "Flow is finishing the video";
      continue;
    }
    const progress = await page.evaluate(() =>
      [...document.querySelectorAll("flow-grid-tile-container")].slice(0, 8).map((t) => (t as HTMLElement).innerText.match(/\d+%/)?.[0]).filter(Boolean),
    );
    if (job) job.progress = progress.join(", ") || undefined;
    const errors = progress.length ? 0 : await newErrorTiles(page, before);
    if (!errors) continue;
    failures += errors;
    const reason = await errorReason(page);
    if (POLICY.test(reason)) {
      const hint = /prominent|public figure|celebrit/i.test(reason)
        ? " Flow thinks a face in this scene looks like a real, well-known person, usually one from an uploaded photo or a character made from one. Retrying will not change that: use a character drawn from a description (flow_character with `describe`) instead."
        : " Retrying the same prompt will not change that.";
      throw new Error(`Flow refused this generation on policy grounds: "${reason}" Nothing was charged.${hint}`);
    }
    if (retriesLeft > 0) {
      retriesLeft--;
      if (job) job.progress = "Flow failed, retrying";
      const retried = await retryErrorTile(page, page.locator("flow-grid-tile-container:has(flow-error-tile)").first());
      if (retried) continue;
    }
    if (fresh.length) return fresh;
    throw new Error(`Flow failed this generation ${failures} time(s) ("${reason || "Sorry, this image/video failed to generate"}"). Nothing was charged. Try again later or reword the prompt.`);
  }
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Flow to finish.`);
}

async function openSettings(page: Page): Promise<void> {
  // Classic layout: the popover's "Image" radio (proven since 2026-09). Agent-first layout: no Image radio, so the
  // x1-x4 radios inside the popover itself (scoped, so a hidden x1 elsewhere can never make an open popover look shut).
  const classic = page.getByRole("radio", { name: "Image", exact: true });
  const direct = page.locator(".cdk-overlay-pane").getByRole("radio", { name: /^x[1-4]$/ }).first();
  const open = async () => (await classic.isVisible().catch(() => false)) || (await direct.isVisible().catch(() => false));
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await open()) return;
    await settingsTrigger(page).click();
    for (let t = 0; t < 10 && !(await open()); t++) await pause(page, 300);
  }
  if (!(await open())) throw new Error("Could not open Flow's generation settings popover.");
}

// Omni (2026-11-17) sets the duration with a "Length" slider, not radio buttons: <input type="range" aria-label="Length">
// in <flow-duration-slider>, whose stops are indexes (0..7 for 3..10 s on Omni 1.2 Flash) and whose label reads "6 Sec".
// The index-to-seconds mapping is not assumed: walk the stops, reading the label, until it shows the wanted length.
// Returns false when there is no such slider or it has no stop for that length, so the caller reports it as before.
async function revealDuration(page: Page, name: string | RegExp): Promise<boolean> {
  const wanted = typeof name === "string" ? /^(\d+)s$/.exec(name)?.[1] : undefined;
  if (!wanted) return false;
  const slider = page.locator('flow-duration-slider input[type="range"]').first();
  if (!(await slider.isVisible().catch(() => false))) return false;
  const label = page.locator("flow-duration-slider .duration-slider-value").first();
  const seconds = async () => /(\d+)\s*sec/i.exec(await label.innerText().catch(() => ""))?.[1];
  if ((await seconds()) === wanted) return true;
  const min = Number((await slider.getAttribute("min")) ?? 0);
  const max = Number((await slider.getAttribute("max")) ?? 0);
  const step = Number((await slider.getAttribute("step")) || 1);
  const original = await slider.inputValue();
  for (let i = min; i <= max; i += step) {
    await slider.fill(String(i));
    await pause(page, 300);
    if ((await seconds()) === wanted) return true;
  }
  await slider.fill(original);
  await pause(page, 300);
  return false;
}

async function pickRadio(page: Page, name: string | RegExp): Promise<void> {
  const radio = page.getByRole("radio", { name, exact: typeof name === "string" }).first();
  // The Escape that closes the model menu when no model change is needed can close the whole settings popover with
  // it (a brand-new project already on the newest Nano Banana: "Flow has no "x2" option"), so reopen it and look again.
  if (!(await radio.isVisible().catch(() => false))) await openSettings(page).catch(() => undefined);
  if (!(await radio.isVisible().catch(() => false))) {
    // A duration set on the Length slider has no radio to check afterwards.
    if (await revealDuration(page, name)) return;
    throw new Error(`Flow has no "${name}" option for the current mode/model.`);
  }
  if (!(await radio.isChecked())) {
    await radio.click();
    await pause(page, 500);
  }
}

// Image aspect ratios moved into a menu (mapped 2026-12-06): the composer's image settings and the agent's "Image defaults"
// both show a button "Aspect ratio: 16:9" that opens a menu of menuitemradio items named "<ratio> <name>" ("16:9
// Widescreen", "1:8 Skyscraper"); picking one closes only the menu. Video mode still has radios "16:9" / "9:16".
export const IMAGE_ASPECTS = ["21:9", "16:9", "4:3", "3:2", "5:4", "4:1", "8:1", "9:16", "3:4", "2:3", "4:5", "1:4", "1:8", "1:1"] as const;
// Every image model makes these. The other nine come from Nano Banana 3 and 2.1 only: on Pro or 2 Lite, picking one
// switches the model to 2.1 (and on 2.1 the model menu then disappears).
export const CLASSIC_ASPECTS = ["16:9", "9:16", "4:3", "3:4", "1:1"];

async function pickAspect(page: Page, ratio: string, scope?: Locator): Promise<void> {
  const where = scope ?? page;
  const button = where.getByRole("button", { name: /^Aspect ratio:/ }).first();
  // The model menu's Escape can close the whole settings popover; open it again before deciding there is no menu.
  if (!scope && !(await button.isVisible().catch(() => false))) await openSettings(page).catch(() => undefined);
  if (!(await button.isVisible().catch(() => false))) {
    if (scope) throw new Error(`Flow's agent settings show no aspect ratio control (wanted ${ratio}).`);
    return pickRadio(page, ratio);
  }
  const current = () => button.getAttribute("aria-label").then((l) => (l ?? "").replace(/^Aspect ratio:\s*/, "").trim());
  if ((await current()) === ratio) return;
  await button.click();
  const item = page.getByRole("menuitemradio", { name: new RegExp(`^${ratio.replace(":", "\\:")}(\\s|$)`) }).first();
  if (!(await item.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false))) {
    const offered = await page.getByRole("menuitemradio").allInnerTexts().catch(() => []);
    await page.keyboard.press("Escape");
    throw new Error(`Flow has no ${ratio} aspect ratio here. It offered: ${offered.map((t) => t.replace(/\s+/g, " ").trim()).join(", ")}`);
  }
  await item.click();
  await pause(page, 500);
  if ((await current()) !== ratio) throw new Error(`Flow did not switch the aspect ratio to ${ratio} (it shows ${await current()}).`);
}

// Image jobs use the newest Nano Banana unless another model is named (the user's call, 2026-10-13: "should always
// default to latest"). The menu then held Nano Banana Pro, 2 Lite and 2.1 - the plain "Nano Banana 2" was gone, and
// asking for it by name picked whichever came first. The newest is the highest version number that is not a Lite model,
// read from Flow's own menu, so a later 2.2 or 3 is picked with no code change.
export const LATEST_IMAGE_MODEL = "latest";
const LEGACY_IMAGE_MODEL = /^\s*(nano banana( 2)?|latest)?\s*$/i;
export function newestNanoBanana(names: string[]): number {
  const version = (n: string) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = version(n);
    if (!v || /\blite\b/i.test(n)) return;
    const b = best < 0 ? undefined : version(names[best])!;
    const newer = !b || v.some((x, k) => x !== (b[k] ?? 0) && v.slice(0, k).every((y, j) => y === (b[j] ?? 0)) && x > (b[k] ?? 0));
    if (newer) best = i;
  });
  return best;
}

async function pickModel(page: Page, model: string): Promise<void> {
  const button = page.getByRole("button", { name: "Select model family" });
  const latest = model === LATEST_IMAGE_MODEL;
  // The nine image ratios added in December (21:9, 3:2, 5:4, 4:1, 8:1, 2:3, 4:5, 1:4, 1:8): on 2.1 picking one removes
  // the model menu, and Pro or 2 Lite switch to 2.1 (mapped 2026-12-06). Nano Banana 3 keeps its menu with all 14.
  if (!(await button.isVisible().catch(() => false))) {
    const shown = (await settingsTrigger(page).innerText().catch(() => "")).replace(/\s+/g, " ");
    if (latest || shown.toLowerCase().includes(model.toLowerCase())) return;
    throw new Error(`Flow offers no model choice with this aspect ratio (it uses ${shown.match(/Nano Banana [\w.]+/)?.[0] ?? "a fixed model"}), so "${model}" cannot be used.`);
  }
  if (!latest && (await button.innerText()).toLowerCase().includes(model.toLowerCase())) return;
  await button.click();
  const items = page.getByRole("menuitem");
  await items.first().waitFor({ state: "visible", timeout: 5000 });
  const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const index = latest ? newestNanoBanana(names) : names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
  const shown = (await button.innerText()).replace(/\s+/g, " ");
  if (index < 0 || (latest && shown.includes(names[index]))) {
    // Nothing to change (already the newest, or no numbered Nano Banana here at all): close the menu, pick nothing.
    await page.keyboard.press("Escape");
    await clearBackdrops(page);
    if (index < 0 && !latest) throw new Error(`Model "${model}" not found. Available here: ${names.join(", ")}`);
    return;
  }
  await items.nth(index).click();
  await pause(page, 700);
}

// Omni 1.1 Flash (gone from Flow on 2026-12-05) had 4s/6s/8s/10s radios. Omni 1.2 Flash has a "Length" slider: an
// <input type=range> 0..12 that reads "Length 3 Sec" .. "Length 15 Sec" in the popover. The slider's own value is not
// in seconds, so it is moved by keys from its first step and the popover's own "<N> Sec" text is checked.
async function pickDuration(page: Page, seconds: number): Promise<void> {
  const slider = page.getByRole("slider", { name: "Length" });
  if (!(await slider.isVisible().catch(() => false))) return pickRadio(page, `${seconds}s`);
  const pane = page.locator(".cdk-overlay-pane:has(.credit-cost-label)").last();
  const shown = async () => Number(/Length\s*(\d+)\s*Sec/i.exec(await pane.innerText().catch(() => ""))?.[1] ?? NaN);
  await slider.focus();
  await page.keyboard.press("Home");
  await pause(page, 300);
  const min = await shown();
  const steps = Number(await slider.getAttribute("max")) - Number(await slider.getAttribute("min"));
  if (Number.isNaN(min) || seconds < min || seconds > min + steps) {
    throw new Error(`This model's clips run ${Number.isNaN(min) ? "a different range" : `${min} to ${min + steps} s`}; ${seconds} s is not one of them.`);
  }
  for (let i = 0; i < seconds - min; i++) await page.keyboard.press("ArrowRight");
  await pause(page, 500);
  if ((await shown()) !== seconds) throw new Error(`Flow's length slider did not land on ${seconds} s (it shows ${await shown()} s).`);
}

// Applies the scene settings and returns the credit cost Flow quotes for them.
// One Escape does not always shut the settings popover (2026-10-30: it stayed open after a run and its credit label
// swallowed the next click on the prompt box, so flow_character timed out). Check it is gone, and try again.
async function closeSettings(page: Page): Promise<void> {
  const popover = page.locator(".cdk-overlay-pane:has(.credit-cost-label)");
  for (let i = 0; i < 3; i++) {
    if (!(await popover.count())) return;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await page.keyboard.press("Escape");
    await pause(page, 400);
  }
  if (await popover.count()) await page.getByRole("button", { name: "Settings trigger" }).click({ timeout: 5000 }).catch(() => undefined);
}

async function applySettings(page: Page, job: Job, direct = false): Promise<number> {
  const s = job.params;
  const framesMode = Boolean(s.first_frame || s.last_frame);
  await openSettings(page);
  // With a direct command (agent-first layout) the command already chose image/video and frames/ingredients.
  if (!direct) {
    await pickRadio(page, s.type === "image" ? "Image" : "Video");
    if (s.type === "video") await pickRadio(page, framesMode ? "Frames" : "Ingredients");
  }
  // Model before shape: on Nano Banana 2.1 a new shape (21:9 ...) hides the model menu, which would leave a job on 2.1
  // when the newest (Nano Banana 3 since 2026-12-08) keeps every shape and its menu.
  const model = s.type === "image" && LEGACY_IMAGE_MODEL.test(s.model ?? "") ? LATEST_IMAGE_MODEL : s.model;
  if (model) await pickModel(page, model);
  if (s.aspect_ratio) await pickAspect(page, s.aspect_ratio);
  if (s.type === "video" && s.resolution) await pickRadio(page, new RegExp(`^${s.resolution}`));
  if (s.type === "video" && s.duration) await pickDuration(page, s.duration);
  await pickRadio(page, `x${s.variants ?? 1}`);
  await pause(page, 600);
  const costText = await page.getByRole("link", { name: QUOTE_LINK }).first().innerText();
  const cost = Number(costText.match(/\d+/)?.[0] ?? NaN);
  await closeSettings(page);
  if (Number.isNaN(cost)) throw new Error(`Could not read the credit cost from Flow ("${costText}").`);
  return cost;
}

// The quote is a link "<N> credits". Low balances add an "Add AI credits" banner link that the old /credits?$/ also matched.
export const QUOTE_LINK = /^\d[\d,]*\s+credits?$/;

const ASSET_PREFIX = "asset:";

// Waits for THIS upload by its own name until Flow has finished processing it (its picture carries a media id), so
// a half-processed upload can never be taken for the next generation's result.
async function waitForUpload(page: Page, name: string, timeoutMs: number): Promise<void> {
  const tile = page.locator(`flow-grid-tile-container[aria-label="${name.replace(/"/g, '\\"')}"]:has([data-media-id])`);
  await tile
    .first()
    .waitFor({ state: "attached", timeout: timeoutMs })
    .catch(() => {
      throw new Error(`Flow did not finish processing the upload "${name}" within ${Math.round(timeoutMs / 1000)}s.`);
    });
  await pause(page, 1000);
}

// Copies a file the caller named into our staging folder. On a Mac, Desktop, Documents and Downloads are protected
// per app, and the process Claude Desktop starts may not read them (2026-12-06: a reference under ~/Desktop failed an
// agent batch with "EPERM ... copyfile"). copyfile also copies extended attributes, so a plain read is tried before
// giving up, and the error then says what to do instead of quoting the system call.
export function stageCopy(file: string, dest: string): void {
  try {
    copyFileSync(file, dest);
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw e;
    try {
      writeFileSync(dest, readFileSync(file));
      return;
    } catch {
      throw new Error(
        `The system will not let flow-mcp read ${file} (${code}). On a Mac, Desktop, Documents and Downloads are ` +
          `protected for each app: copy the file to a folder outside them (for example ${join(homedir(), "flow-mcp-out")}) and pass that path.`,
      );
    }
  }
}

// Hands a file to Flow's upload button and gets past Google's rights question, which is the person's to answer.
async function sendFile(page: Page, job: Job, staged: string): Promise<void> {
  await scrollToTop(page);
  const menu = page.getByRole("button", { name: "Add media menu" });
  const chooser = page.waitForEvent("filechooser", { timeout: 15_000 });
  chooser.catch(() => {});
  if (await menu.isVisible().catch(() => false)) {
    await menu.click();
    await page.getByRole("menuitem", { name: "Upload", exact: true }).click();
  } else {
    // Agent-first layout: no Add media menu; the ingredients picker has "Upload media" (mapped 2026-12-16). Only the
    // agent and /image, /video have that picker (/animate does not), so uploads happen before a command is picked.
    const ingredients = page.getByRole("button", { name: "Add ingredients to the prompt box" });
    if (!(await ingredients.isVisible().catch(() => false))) {
      // A command chip left by the previous job hides the button: /animate has no ingredients picker. Seen 2026-12-17:
      // an agent batch started right after an /animate clip waited 8 s for the button and failed; the rerun worked.
      await useCommand(page, null).catch(() => {});
      await dismissOverlays(page).catch(() => {});
    }
    await ingredients.click({ timeout: 15_000 });
    await page.getByRole("button", { name: "Upload media", exact: true }).click({ timeout: 8000 });
  }
  await (await chooser).setFiles(staged);
  await waitForConsent(page, job, basename(staged, extname(staged)));
}

const CONSENT_TIMEOUT_MS = 180_000;

// "Rights to use this video": Cancel | I agree, do not show again | I agree (flow-upload-consent-dialog, mapped
// 2026-12-29). Agreeing is a statement by the account's owner, so this never presses it: it shows the tab, says in the
// job's progress what is being waited for, and gives them three minutes.
export async function waitForConsent(page: Page, job: Job, title: string, timeoutMs = CONSENT_TIMEOUT_MS): Promise<void> {
  const consent = page.locator("flow-upload-consent-dialog");
  const tile = page.locator(`flow-grid-tile-container[aria-label^="${title}"]`);
  // Flow either asks or puts the upload's tile in the grid at once.
  const until = Date.now() + 4000;
  while (!(await consent.isVisible().catch(() => false))) {
    if (Date.now() > until || (await tile.count().catch(() => 0))) return;
    await pause(page, 200);
  }
  // Flow focuses "I agree" when the question opens, and bringing the tab forward can move the person's typing here: an
  // Enter meant for another window must not agree to anything.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.()).catch(() => {});
  job.progress = 'Waiting for you: in the Flow window, Google asks whether you have the rights to this file. Press "I agree" there to go on.';
  await page.bringToFront().catch(() => {});
  const answered = await consent.waitFor({ state: "hidden", timeout: timeoutMs }).then(() => true, () => false);
  job.progress = undefined;
  if (answered) return;
  await consent.getByRole("button", { name: "Cancel", exact: true }).click().catch(() => {});
  await page.keyboard.press("Escape").catch(() => {});
  throw new Error(
    'Google asks whether you have the rights to an uploaded video, and nobody answered within 3 minutes, so the upload was cancelled. Nothing was charged. Start it again and press "I agree" in the Flow window ("I agree, do not show again" stops the question for good).',
  );
}

// Uploads under a unique filename so the asset can be picked unambiguously afterwards.
// "asset:<name>" refers to something already in the Flow project (image, video, character) and skips the upload.
async function uploadAsset(page: Page, job: Job, file: string, label: string): Promise<string> {
  if (file.startsWith(ASSET_PREFIX)) return file.slice(ASSET_PREFIX.length).trim();
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const name = `fm-${job.id}-${label}${extname(file).toLowerCase()}`;
  const staged = join(mkdtempSync(join(tmpdir(), "flow-mcp-")), name);
  stageCopy(file, staged);
  await sendFile(page, job, staged);
  await waitForUpload(page, name, 90_000);
  // The picker can stay open over the composer after an upload.
  if (await page.getByRole("button", { name: "Upload media", exact: true }).isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await pause(page, 600);
  }
  return name;
}

// The first 8 hex digits of a file's SHA-256: the same video always gets the same name in Flow.
async function fileHash(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex").slice(0, 8);
}

// Puts the user's own video into the project and returns its title there. It is named after its content
// ("clip-e25924df"), so editing the same video again finds the copy already in Flow instead of uploading it (and asking
// about rights) once more. Not "fm-...": those are skipped when looking for results, and an edit can inherit this title.
// Watched live 2026-12-29 (4 s, 720p): "0%", then "Processing..." for 38 s; the title loses its extension on the way, and
// the tile is ready once <flow-pending-tile> is gone and the thumbnail is there. A video tile has no media id.
async function uploadVideo(page: Page, job: Job, file: string): Promise<string> {
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const title = `clip-${await fileHash(file)}`;
  const isIt = (a: FlowAsset) => a.kind === "video" && a.name === title;
  if ((await scanGrid(page, (assets) => assets.some(isIt))).some(isIt)) return title;
  const staged = join(mkdtempSync(join(tmpdir(), "flow-mcp-")), title + extname(file).toLowerCase());
  stageCopy(file, staged);
  job.progress = "Uploading your video to Flow";
  await sendFile(page, job, staged);
  job.progress = "Flow is processing your video";
  const tile = page.locator(`flow-grid-tile-container[aria-label^="${title}"]`);
  const notice = () => page.locator("mat-snack-bar-container").allInnerTexts().then((t) => t.join(" ").replace(/\s+/g, " ").trim(), () => "");
  if (!(await tile.first().waitFor({ state: "attached", timeout: 30_000 }).then(() => true, () => false))) {
    const said = await notice();
    throw new Error(`Flow did not take the video${said ? `: "${said}"` : " (was Cancel pressed?)"}. Nothing was charged.`);
  }
  const ready = tile.filter({ has: page.locator('img[alt="Generated video thumbnail"]') }).filter({ hasNot: page.locator("flow-pending-tile") });
  const failed = tile.locator("flow-error-tile");
  const deadline = Date.now() + 8 * 60_000;
  while (!(await ready.count())) {
    if (await failed.count()) throw new Error(`Flow could not process the video: ${(await failed.first().innerText()).replace(/\s+/g, " ").slice(0, 300)}`);
    if (Date.now() > deadline) throw new Error("Flow was still processing the video after 8 minutes. Nothing was charged; try again later or with a shorter clip.");
    await pause(page, 1000);
  }
  if (await page.getByRole("button", { name: "Upload media", exact: true }).isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await pause(page, 600);
  }
  job.progress = undefined;
  return title;
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Options read "<name>", "<name> Image|Video|Avatar" or "<voice> <description>", so match on the leading name.
const optionByName = (list: Locator, name: string) =>
  list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();

// The frame pickers attach on click; the ingredients picker only previews and needs "Add to prompt".
// Option names are "<asset name>" or "<asset name> Image|Video", so match on the prefix.
export async function attachAsset(page: Page, opener: Locator, assetName: string): Promise<void> {
  const list = page.getByRole("listbox", { name: "Asset list" });
  const all = page.getByRole("tab", { name: "All", exact: true });
  const shows = (l: Locator, ms: number) => l.waitFor({ state: "visible", timeout: ms }).then(() => true, () => false);
  // Twice on 2026-10-09 (a character, then an uploaded still) the click on the opener produced no picker at all, and
  // the job died waiting for it. It never reproduced when replayed, so it was something transient in the way - most
  // likely the upload menu still closing. Like the settings popover, the picker gets three tries, with Escape in
  // between to clear whatever caught the click. The Start/End frame pickers have no tabs, hence list OR All tab.
  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt++) {
    if (attempt) {
      await page.keyboard.press("Escape");
      await pause(page, 800);
    }
    await opener.click();
    opened = await Promise.race([shows(list, 5000), shows(all, 5000)]);
  }
  if (!opened) throw new Error(`Flow's media picker did not open (three tries) while attaching "${assetName}". Nothing was generated.`);
  // The picker reopens on whichever tab was used last (Characters, after a character), so start from All each time.
  if ((await all.isVisible().catch(() => false)) && (await all.getAttribute("aria-selected")) !== "true") {
    await all.click();
    await pause(page, 1000);
  }
  await list.waitFor({ state: "visible", timeout: 10_000 });
  let option = optionByName(list, assetName);
  // Voices, characters and avatars live behind their own tabs, so look there when "All" does not have it.
  if (!(await option.isVisible().catch(() => false))) {
    for (const tab of ["Voices", "Characters", "Avatars", "Uploads"]) {
      const t = page.getByRole("tab", { name: tab, exact: true });
      if (!(await t.isVisible().catch(() => false))) continue;
      await t.click();
      await pause(page, 1200);
      option = optionByName(list, assetName);
      if (await option.isVisible().catch(() => false)) break;
    }
  }
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click();
  const add = page.getByRole("button", { name: "Add to prompt", exact: true });
  if (await add.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false)) await add.click().catch(() => {});
  await list.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 500);
}

// The composer's prompt box. A Tool opened beside the grid keeps its own "Tool Builder" box alive in the page
// (flow-applet-keep-alive, seen 2026-12-06), so a bare ".ProseMirror" can match two boxes; the composer is the one
// inside the project page.
const composerBox = (page: Page) => page.locator("flow-project-page flow-prompt-box .ProseMirror").first();

// Select-all then Backspace. In the agent-first prompt box select-all + Delete leaves the text where it was
// (2026-12-16, as in the character editor); Backspace clears it and keeps a direct command's chip.
async function clearPrompt(page: Page): Promise<void> {
  await composerBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
}

async function typePrompt(page: Page, prompt: string): Promise<void> {
  const box = composerBox(page);
  await clearPrompt(page);
  await box.click();
  // Enter submits in Flow, so the prompt goes in as a single line.
  await page.keyboard.type(prompt.replace(/\s*\n+\s*/g, " ").trim(), { delay: 8 });
  await pause(page, 500);
}

export type DownloadQuality = "original" | "upscaled";

export async function downloadMedia(page: Page, mediaId: string, targetStem: string, quality: DownloadQuality = "original"): Promise<string[]> {
  // A tile that has just finished rendering is still settling and the grid re-renders around it, so give it a moment.
  await scrollToTop(page);
  await pause(page, 2500);
  const tile = mediaTile(page, mediaId);
  await tile.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
    throw new Error(
      `The finished file is in Flow but could not be found again in the grid${mediaId.startsWith("title:") ? ` (looked for "${mediaId.slice(6)}")` : ""}. ` +
        `Nothing is lost: flow_download fetches it by its title without spending credits again.`,
    );
  });
  // Grab the title NOW, while the id still resolves, so the download can re-find this exact tile later even if the
  // virtualised grid unmounts and remounts it between steps.
  const title = (await tile.getAttribute("aria-label").catch(() => null)) ?? undefined;
  return downloadTile(page, tileByIdOrTitle(page, mediaId, title), targetStem, quality);
}

type TileResolver = () => Promise<Locator>;

// Re-finds the tile on every attempt instead of trusting one handle that may have been unmounted by the virtual grid:
// by id first, then by title. NOT a confirmed root cause for the post-generation download failures - the failure has
// never reproduced on a settled tile - but it removes one whole class of staleness, and the menu dump below is what
// will actually explain the next one. An empty "Untitled Scene" placeholder holds no media and its menu has no
// Download, so :has([src]) makes sure we never grab one by title.
function tileByIdOrTitle(page: Page, id: string, title?: string): TileResolver {
  return async () => {
    const byId = mediaTile(page, id);
    if (await byId.count()) return byId;
    if (title) {
      const byTitle = page.locator(`flow-grid-tile-container[aria-label="${title.replace(/"/g, '\\"')}"]:has([src])`).first();
      if (await byTitle.count()) return byTitle;
    }
    throw new Error(
      `The finished tile is no longer in the grid${title ? ` ("${title}")` : ""}. The media is still in Flow: flow_download fetches it without spending credits again.`,
    );
  };
}

const DOWNLOAD_DIR = join(HOME_DIR, "downloads");

// Playwright keeps a download in a per-connection temp file it can delete from under us; pointing Chrome itself at a
// directory we own makes the bytes ours the moment they land.
async function useOwnDownloadDir(page: Page): Promise<CDPSession> {
  // Setting this once per process was not enough: another CDP client attaching resets it browser-wide, and Chrome
  // quietly goes back to ~/Downloads. Every file we "could not download" tonight was sitting there the whole time,
  // so this is re-asserted before every single download rather than cached behind a flag.
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: DOWNLOAD_DIR, eventsEnabled: true }).catch(() => {});
  return cdp;
}

// Chrome's own Downloads folder, where files land whenever the override above has been reset out from under us.
const SYSTEM_DOWNLOADS = join(homedir(), "Downloads");

// ~/Downloads also fills up with whatever the user downloads in their own browser, and any new file there used to be
// taken as the result: two unrelated PDFs were moved away and saved as scenes (issue 28). Chrome announces every
// download of its own by name (Browser.downloadWillBegin), so only a file with an announced name is ours there. Chrome
// adds " (1)" when the name is already taken.
export function isAnnounced(file: string, announced: Iterable<string>): boolean {
  const plain = (name: string) => name.normalize("NFC").replace(/ \(\d+\)(?=(\.[^.]*)?$)/, "");
  for (const name of announced) if (file.normalize("NFC") === name.normalize("NFC") || plain(file) === name.normalize("NFC")) return true;
  return false;
}

interface DownloadWatch {
  before: Set<string>;
  announced: Set<string>;
  stop(): void;
}

// Call right before pressing a download button: points Chrome at our folder, listens for the names it announces, and
// notes everything already sitting in either folder so a new arrival can be told apart from what was there before.
export async function watchDownloads(page: Page): Promise<DownloadWatch> {
  const cdp = await useOwnDownloadDir(page);
  const announced = new Set<string>();
  const onBegin = (e: { suggestedFilename: string }) => void announced.add(e.suggestedFilename);
  cdp.on("Browser.downloadWillBegin", onBegin);
  const before = new Set<string>();
  for (const dir of [DOWNLOAD_DIR, SYSTEM_DOWNLOADS]) if (existsSync(dir)) for (const f of readdirSync(dir)) before.add(join(dir, f));
  return { before, announced, stop: () => void cdp.off("Browser.downloadWillBegin", onBegin) };
}

// Waits for a file to finish arriving in our download directory and returns it.
export async function waitForDownloadedFile(page: Page, watch: DownloadWatch, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const sizes = new Map<string, number>();
  try {
    while (Date.now() < deadline) {
      // Every quarter second: an image is there in well under a second, and a size that held still across two checks
      // still proves Chrome has finished writing it.
      await pause(page, 250);
      // Both places: ours, and Chrome's own folder for when the override has been reset behind our back.
      for (const dir of [DOWNLOAD_DIR, SYSTEM_DOWNLOADS]) {
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir)) {
          const path = join(dir, f);
          if (watch.before.has(path) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
          if (dir === SYSTEM_DOWNLOADS && !isAnnounced(f, watch.announced)) continue;
          const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
          if (size > 0 && sizes.get(path) === size) return path;
          sizes.set(path, size);
        }
      }
    }
  } finally {
    watch.stop();
  }
  throw new Error("Flow started the download but no file arrived in either the tool's folder or ~/Downloads.");
}

// Flow reveals a tile's controls on a genuine pointer move, so the mouse is driven to the tile itself.
// The prompt Flow stored for a finished tile, read by pressing its "Reuse prompt". Tried three times: a tile's menu can
// fail to open once (2026-12-30: one tile of nine, and the error lost a finished batch). If it never opens, the tile's
// title stands in: Flow words it from the picture, so it can still match, and at worst one scene is asked for again.
async function storedPrompt(page: Page, tile: FlowAsset): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt) {
        await dismissOverlays(page);
        await page.mouse.move(5, 5);
        await pause(page, 600);
        await scanGrid(page, (seen) => seen.some((x) => x.id === tile.id));
      }
      const el = mediaTile(page, tile.id!);
      await hoverTile(page, el, attempt ? 900 : 500);
      // A narrow tile (a portrait shape on the smallest grid size) shows only More options and Animate on hover; Reuse
      // prompt then sits in the More options menu (2026-12-16, a 4:5 batch: every match timed out after 30 s).
      const reuse = el.getByRole("button", { name: "Reuse prompt" });
      const more = el.getByRole("button", { name: "More options", exact: true });
      // Wait for the hover bar itself, so a slow bar is never mistaken for a narrow tile.
      await reuse.or(more).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
      if (await reuse.isVisible().catch(() => false)) await reuse.click({ timeout: 8000 });
      else {
        await more.click({ timeout: 8000 });
        await page.getByRole("menuitem", { name: /Reuse prompt/ }).click({ timeout: 8000 });
      }
      await pause(page, 900);
      return await composerBox(page).innerText({ timeout: 8000 });
    } catch {
      // Next try, then the title.
    }
  }
  return tile.name;
}

async function hoverTile(page: Page, tile: Locator, settleMs = 900): Promise<void> {
  // Centre the tile: scrolled only "into view" it can sit at the bottom edge under the prompt box and the agent's reply
  // card, so the pointer lands on those and the tile's buttons never show (a 22-image batch stopped on image 11 that
  // way, 2026-12-16).
  await tile.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" })).catch(() => tile.scrollIntoViewIfNeeded());
  await pause(page, 250);
  const box = await tile.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await pause(page, settleMs);
  } else {
    await tile.hover();
    await pause(page, settleMs);
  }
}

// Chrome's "allowAndName" writes each download under a bare id with NO extension, so there is nothing to copy from
// the filename and everything was landing as .mp4 - including stills, which arrived as clip-01.mp4. Read the first
// bytes instead and name the file after what it actually is.
export function extensionOf(file: string): string {
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpeg";
  if (head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG") return ".png";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (head.subarray(4, 8).toString("latin1") === "ftyp") return ".mp4";
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return ".gif";
  // Flow hands back a ZIP when one tile holds several takes (a generation made at x2-x4): the takes come bundled.
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  // Anything else is unknown. Naming it .mp4 (the old fallback) made two ZIPs look like broken videos and broke a cut.
  return ".bin";
}

// Unpacks a multi-take ZIP into <stem>.mp4, <stem>-v2.mp4, ... - the same names a multi-variant generation gets - so
// every take is usable instead of one unplayable archive. The ZIP is kept beside them, renamed, in case it is wanted.
function unpackTakes(zip: string, targetStem: string): string[] {
  const work = mkdtempSync(join(tmpdir(), "flow-takes-"));
  const takes = extractZip(zip, work).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const out: string[] = [];
  for (const [i, path] of takes.entries()) {
    const dest = `${targetStem}${i ? `-v${i + 1}` : ""}${extensionOf(path)}`;
    renameSync(path, dest);
    out.push(dest);
  }
  renameSync(zip, `${targetStem}-takes.zip`);
  if (!out.length) throw new Error("Flow sent a ZIP with nothing usable inside it.");
  return out;
}

// ---- Collections: the whole batch in ONE download (mapped live 2026-11-07, the user's idea) ----------------------
// Left menu "Library" -> `Create collection` adds an entry to list "Collections" with a textbox "Rename item".
// Cmd+click (Ctrl elsewhere - not checked on a PC) selects grid tiles (an inner ".selected"); dragging one of them
// with the key still held drops the whole selection on a collection entry. That MOVES the images out of All media
// into the collection, which also shows in the grid as a <flow-collection-tile>. In the collection's own view
// (/project/<id>/collection/<uuid>) the top bar's `More options` has `Download collection`: one ZIP of the originals,
// each named "<title with _>_<first 8 characters of its media id>.jpg". 1 image came down in 1.2 s.
const SELECT_KEY = process.platform === "darwin" ? "Meta" : "Control";

export class CollectionError extends Error {}

const collectionEntry = (page: Page, name: string) =>
  page.getByRole("list", { name: "Collections" }).getByRole("button", { name, exact: true });

async function ensureCollection(page: Page, name: string): Promise<Locator> {
  const entry = collectionEntry(page, name);
  if (await entry.isVisible().catch(() => false)) return entry;
  if (await entry.count().catch(() => 0)) {
    // It exists but the Library section is folded away.
    await page.getByRole("button", { name: "Toggle library" }).click({ timeout: 4000 }).catch(() => {});
    await leaveSideMenu(page);
    await pause(page, 600);
    if (await entry.isVisible().catch(() => false)) return entry;
  }
  const create = page.getByRole("button", { name: "Create collection" });
  if (!(await create.isVisible().catch(() => false)))
    throw new CollectionError('Flow\'s left-hand menu shows no "Create collection" button, so the images could not be gathered into one download.');
  await create.click({ timeout: 5000 });
  const box = page.getByRole("textbox", { name: "Rename item" }).first();
  await box.waitFor({ state: "visible", timeout: 8000 }).catch(() => {
    throw new CollectionError("Flow made a collection but offered no name box for it.");
  });
  await box.fill(name);
  await box.press("Enter");
  await leaveSideMenu(page);
  await pause(page, 1000);
  if (!(await entry.isVisible().catch(() => false))) throw new CollectionError(`The new collection "${name}" does not show in Flow's left-hand menu.`);
  return entry;
}

const isSelected = (tile: Locator) => tile.locator(".selected").count().then((n) => n > 0, () => false);

async function selectClick(page: Page, tile: Locator): Promise<void> {
  await tile.scrollIntoViewIfNeeded().catch(() => {});
  const box = await tile.boundingBox();
  if (!box) return;
  // Upper middle of the tile: clear of the hover buttons in the corners and the title along the bottom.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.4);
  await pause(page, 120);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await pause(page, 220);
}

// Selects exactly these tiles (anything selected before is let go first) and returns the last one selected, which is
// on screen and becomes the drag handle.
async function selectTiles(page: Page, ids: string[]): Promise<string | undefined> {
  for (const tile of await page.locator("flow-grid-tile-container:has(.selected)").all()) {
    const id = await tile.evaluate((t, js) => (eval(js) as (t: Element) => string | undefined)(t), TILE_ID_JS).catch(() => undefined);
    if (!id || !ids.includes(id)) await selectClick(page, tile);
  }
  await scrollToTop(page);
  const left = new Set(ids);
  let last: string | undefined;
  for (let step = 0; step < 200 && left.size; step++) {
    for (const id of [...left]) {
      const tile = mediaTile(page, id);
      if (!(await tile.count())) continue;
      if (!(await isSelected(tile))) await selectClick(page, tile);
      if (await isSelected(tile)) {
        left.delete(id);
        last = id;
      }
    }
    if (!left.size) break;
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 700);
  }
  // The handle has to be on screen for the drag.
  if (last) await mediaTile(page, last).scrollIntoViewIfNeeded().catch(() => {});
  return last;
}

async function dragSelectionTo(page: Page, handle: string, entry: Locator): Promise<void> {
  const tile = await mediaTile(page, handle).boundingBox();
  const target = await entry.boundingBox();
  if (!tile || !target) throw new CollectionError("The images or the collection were not on screen for the drag.");
  const x = tile.x + tile.width / 2;
  const y = tile.y + tile.height * 0.4;
  await page.mouse.move(x, y);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 8, { steps: 4 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
  await pause(page, 500);
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await pause(page, 1500);
}

// Media ids inside the open collection view (small, but walked like the grid in case it is long).
async function idsInView(page: Page): Promise<Set<string>> {
  const ids = new Set<string>();
  await scrollToTop(page);
  for (let step = 0; step < 100; step++) {
    for (const id of await mediaIds(page)) ids.add(id);
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 600);
  }
  return ids;
}

async function openCollection(page: Page, name: string): Promise<void> {
  await ensureProjectGrid(page);
  const entry = await ensureCollection(page, name);
  await entry.click({ timeout: 5000 });
  await leaveSideMenu(page);
  await page.waitForURL(/\/collection\//, { timeout: 15_000 }).catch(() => {
    throw new CollectionError(`Flow did not open the collection "${name}".`);
  });
  await pause(page, 2500);
}

// In the collection's own view: top bar More options -> Download collection -> one ZIP.
async function downloadOpenCollection(page: Page, timeoutMs: number): Promise<string> {
  await page.mouse.move(2, 2); // no tile toolbar may be showing: tiles have their own "More options"
  // Flow hides its top bar once the grid is scrolled, and counting the collection scrolls it.
  await scrollToTop(page);
  await pause(page, 600);
  const watch = await watchDownloads(page);
  // The top bar's own button: in <flow-media-grid-controls> since Flow's agent-centric layout (mapped 2026-12-16; it was
  // <flow-more-options-menu> before). Every tile in the collection also carries a hidden "More options", and .first()
  // picked one of those once the collection held 20 (click timed out), so the lookup stays scoped to the top bar.
  await page
    .locator("flow-media-grid-controls, flow-more-options-menu")
    .getByRole("button", { name: "More options", exact: true })
    .first()
    .click({ timeout: 8000 });
  const item = page.getByRole("menuitem", { name: "Download collection" });
  if (!(await item.waitFor({ state: "visible", timeout: 6000 }).then(() => true, () => false))) {
    await page.keyboard.press("Escape").catch(() => {});
    throw new CollectionError('The collection\'s menu has no "Download collection".');
  }
  await item.click();
  const zip = await waitForDownloadedFile(page, watch, timeoutMs).catch(() => {
    throw new CollectionError("Flow was asked for the collection's ZIP but no file arrived.");
  });
  if (extensionOf(zip) !== ".zip") throw new CollectionError(`Flow's collection download was not a ZIP (${extensionOf(zip)}).`);
  return zip;
}

// Unpacks a collection ZIP. With `wanted`, each image is saved as its stem (matched by the media id in its name);
// without, every image keeps its own name. Returns the saved files and the ids that were not in the ZIP.
function unpackCollection(zip: string, dir: string, wanted?: { id: string; stem: string }[]): { files: string[]; saved: Map<string, string> } {
  const work = mkdtempSync(join(tmpdir(), "flow-collection-"));
  try {
    const entries = extractZip(zip, work);
    const files: string[] = [];
    const saved = new Map<string, string>();
    if (!wanted) {
      mkdirSync(dir, { recursive: true });
      for (const p of entries) {
        const dest = join(dir, basename(p, extname(p)).replace(/[^\w.-]+/g, "_") + extensionOf(p));
        copyFileSync(p, dest);
        files.push(dest);
      }
      return { files, saved };
    }
    const byId = new Map<string, string>();
    for (const p of entries) {
      const tag = basename(p, extname(p)).match(/_([0-9a-f]{8})$/)?.[1];
      if (tag) byId.set(tag, p);
    }
    for (const w of wanted) {
      const p = byId.get(w.id.slice(0, 8));
      if (!p) continue;
      const dest = `${w.stem}${extensionOf(p)}`;
      copyFileSync(p, dest);
      files.push(dest);
      saved.set(w.id, dest);
    }
    return { files, saved };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(zip, { force: true });
  }
}

// Moves these grid images into the collection `name` and fetches them all in one ZIP, each saved as its stem.
// Never falls back to another way of downloading (the user's rule: a failed step stops and says so): it throws a
// CollectionError naming where the images are.
export async function collectAndDownload(page: Page, job: Job | undefined, name: string, wanted: { id: string; stem: string }[]): Promise<Map<string, string>> {
  try {
    return await collectAndDownloadOnce(page, job, name, wanted);
  } catch (err) {
    // Any failure in here (a Playwright timeout included) is a download problem, never a reason to generate again.
    if (err instanceof CollectionError) throw err;
    await ensureProjectGrid(page).catch(() => {});
    throw new CollectionError(`Gathering the images into the collection "${name}" stopped: ${(err as Error).message.split("\n")[0]}`);
  }
}

async function collectAndDownloadOnce(page: Page, job: Job | undefined, name: string, wanted: { id: string; stem: string }[]): Promise<Map<string, string>> {
  const ids = wanted.map((w) => w.id);
  let inside = new Set<string>();
  // A collection made earlier in this batch may already hold some of them (they are no longer in All media then).
  await ensureProjectGrid(page);
  if (await collectionEntry(page, name).count().catch(() => 0)) {
    await openCollection(page, name);
    inside = await idsInView(page);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const todo = ids.filter((id) => !inside.has(id));
    if (!todo.length) break;
    await ensureProjectGrid(page);
    const entry = await ensureCollection(page, name);
    if (job) step(job, `selecting ${todo.length} image(s) for the collection`);
    const handle = await selectTiles(page, todo);
    if (!handle) throw new CollectionError(`None of the ${todo.length} image(s) could be selected in Flow's grid.`);
    if (job) step(job, `moving ${todo.length} image(s) into the collection "${name}"`);
    await dragSelectionTo(page, handle, entry);
    await openCollection(page, name);
    // the collection page lists images moved in during this visit only after a fresh load (same cause as the ZIP)
    await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
    await page.locator("flow-grid-tile-container").first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await pause(page, 2000);
    inside = await idsInView(page);
  }
  if (!page.url().includes("/collection/")) {
    await openCollection(page, name);
    inside = await idsInView(page);
  }
  const notMoved = ids.filter((id) => !inside.has(id));
  if (notMoved.length) {
    await ensureProjectGrid(page).catch(() => {});
    throw new CollectionError(
      `${notMoved.length} of ${ids.length} image(s) would not go into the collection "${name}"; they are still in All media. ` +
        `Nothing was downloaded one by one instead.`,
    );
  }
  // Flow builds the ZIP in the page from the images it has loaded, and one that has only just arrived can be left out
  // (2026-11-07: 1 of 2 missing, both there on the next try). So the ZIP is checked against the list and the
  // collection downloaded again for whatever is missing.
  // Which image becomes which file, written down first: if the download stops, downloadCollection can still name
  // every file after its scene instead of Flow's title.
  writeManifest(name, wanted);
  const saved = new Map<string, string>();
  let pending = wanted;
  const here = page.url();
  for (let attempt = 0; attempt < 4 && pending.length; attempt++) {
    // The collection page only lists images moved in during this visit once it is loaded afresh: without a reload
    // its ZIP held 8 of 20 three times running; after one, all 20.
    if (attempt) await pause(page, attempt * 5000);
    await page.goto(inEnglish(here), { waitUntil: "domcontentloaded" });
    await page.locator("flow-grid-tile-container").first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await pause(page, 2500);
    if (job) step(job, `downloading the collection "${name}" as one ZIP${attempt ? ` (again, for ${pending.length} missing)` : ""}`);
    const zip = await downloadOpenCollection(page, 60_000 + ids.length * 3000);
    for (const [id, file] of unpackCollection(zip, "", pending).saved) saved.set(id, file);
    pending = pending.filter((w) => !saved.has(w.id));
  }
  await ensureProjectGrid(page).catch(() => {});
  if (pending.length)
    throw new CollectionError(`The collection "${name}" downloaded 4 times, but ${pending.length} of ${ids.length} image(s) were never in its ZIP.`);
  return saved;
}

const MANIFESTS = join(HOME_DIR, "collections");
const manifestFile = (name: string) => join(MANIFESTS, `${name.replace(/[^\w.-]+/g, "_")}.json`);

function writeManifest(name: string, wanted: { id: string; stem: string }[]): void {
  mkdirSync(MANIFESTS, { recursive: true });
  const old = existsSync(manifestFile(name)) ? (JSON.parse(readFileSync(manifestFile(name), "utf8")) as { id: string; stem: string }[]) : [];
  const merged = [...old.filter((o) => !wanted.some((w) => w.id === o.id)), ...wanted];
  writeFileSync(manifestFile(name), JSON.stringify(merged, null, 1));
}

// The whole collection in one ZIP. A collection made by an image batch is saved under the batch's scene names (its
// manifest says which image is which scene) in the batch's own folder; any other collection keeps Flow's titles in
// `dir`.
export async function downloadCollection(name: string, dir: string): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await openCollection(page, name);
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await pause(page, 3000);
  const zip = await downloadOpenCollection(page, 300_000);
  const manifest = existsSync(manifestFile(name)) ? (JSON.parse(readFileSync(manifestFile(name), "utf8")) as { id: string; stem: string }[]) : undefined;
  const out = unpackCollection(zip, dir, manifest);
  await ensureProjectGrid(page).catch(() => {});
  return out.files;
}

// Flow titles clips itself and happily reuses a title: two takes of the same scene both came back as "Woman climbing
// granite wall", which makes a clip impossible to identify by name and cost real time tonight. Renaming each finished
// tile to our own scene name fixes it at the source - the user's suggestion, and the right one.
async function renameTile(page: Page, tile: Locator, title: string): Promise<boolean> {
  try {
    await hoverTile(page, tile);
    const more = tile.getByRole("button", { name: "More options" });
    if (!(await more.isVisible({ timeout: 3000 }).catch(() => false))) return false;
    await more.click();
    const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
    if (!(await rename.isVisible({ timeout: 4000 }).catch(() => false))) {
      await page.keyboard.press("Escape");
      return false;
    }
    await rename.click();
    await pause(page, 1200);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(title, { delay: 8 });
    await page.keyboard.press("Enter");
    await pause(page, 1500);
    return true;
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }
}

// Size submenu: "720p Original size" / "1K Original size", or the best upscale that costs nothing extra (4K does).
async function pickDownloadSize(page: Page, quality: DownloadQuality): Promise<void> {
  const original = page.getByRole("menuitem", { name: /original/i }).first();
  if (!(await original.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false))) return;
  const upscaled = page.locator('[role="menuitem"]:not([aria-disabled="true"]):not([disabled])').filter({ hasText: /upscaled/i }).first();
  const wanted = quality === "upscaled" && (await upscaled.isVisible().catch(() => false)) ? upscaled : original;
  await wanted.click();
}

async function saveDownload(page: Page, watch: DownloadWatch, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  // Upscales are rendered on demand, so they can take minutes to appear.
  const file = await waitForDownloadedFile(page, watch, quality === "upscaled" ? 600_000 : 180_000);
  const kind = extensionOf(file);
  if (kind === ".zip") return unpackTakes(file, targetStem);
  const target = `${targetStem}${kind}`;
  renameSync(file, target);
  return [target];
}

async function downloadTile(page: Page, target: Locator | TileResolver, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  const resolve: TileResolver = typeof target === "function" ? target : async () => target;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const tile = await resolve();
      const watch = await watchDownloads(page);
      // Flow only shows a tile's toolbar for a real pointer move over it - Playwright's hover() does not trigger it.
      // The toolbar's "More options" beats a right-click, which can land on the <video> and raise Chrome's own menu.
      await hoverTile(page, tile, 250);
      const more = tile.getByRole("button", { name: "More options" });
      // isVisible() answers at once whatever timeout it is given, so wait for the button itself.
      if (await more.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false)) await more.click();
      else await tile.click({ button: "right" });
      const download = page.getByRole("menuitem", { name: "Download", exact: true });
      if (!(await download.isVisible({ timeout: 8000 }).catch(() => false))) {
        // Saying what Flow actually offered turns "locator timed out" into something that explains itself next time.
        const items = await page.locator('[role="menuitem"]').evaluateAll((ms) => ms.map((m) => (m.textContent ?? "").replace(/\s+/g, " ").trim()));
        throw new Error(items.length ? `Flow's tile menu has no Download item. It offered: ${items.join(" | ")}` : "Flow's tile menu did not open.");
      }
      await download.click({ timeout: 10_000 });
      await pickDownloadSize(page, quality);
      const saved = await saveDownload(page, watch, targetStem, quality);
      await page.keyboard.press("Escape");
      await scrollToTop(page);
      return saved;
    } catch (err) {
      lastError = err;
      await page.keyboard.press("Escape").catch(() => {});
      await pause(page, 2000);
    }
  }
  throw lastError;
}

// The left-hand "Project navigation" (All media, Images, Videos, Characters...). Its Collapse button (a setting Flow
// keeps for every project) turns it into a strip of icons with no labels, and getByText("Characters") then found
// nothing visible. Each item's text holds its icon name and its label whether or not the label shows, so it is found by
// label in both states. (Why the menu used to vanish altogether: see leaveSideMenu.)
async function clickProjectNav(page: Page, item: string): Promise<boolean> {
  // Agent-first layout: the media kinds (All media, Images, Videos, Characters, Scenes, Uploads) are buttons in the
  // grid's "Media filters" group, not in the left menu (mapped 2026-12-16). A pressed filter is left as it is.
  const filter = page.getByRole("group", { name: "Media filters" }).getByRole("button", { name: item, exact: true });
  if (await filter.isVisible().catch(() => false)) {
    if ((await filter.getAttribute("aria-pressed").catch(() => null)) !== "true") {
      await filter.click({ timeout: 5000 });
      await pause(page, 800);
    }
    return true;
  }
  const button = page
    .getByRole("navigation", { name: "Project navigation" })
    .locator("button, a")
    .filter({ hasText: new RegExp(`${item}\\s*$`) })
    .first();
  if (!(await button.isVisible().catch(() => false))) return false;
  await button.click({ timeout: 5000 });
  await leaveSideMenu(page);
  return true;
}

// The left-hand menu is a Material drawer, and Escape shuts it whenever the keyboard focus is inside it. Clicking
// "All media" left the focus there, so the very next Escape (dismissOverlays runs before almost every step) shut the
// menu for the rest of the session: the user's menu vanished, "All media" was hidden from then on, and each later click
// on it waited out Playwright's 30 s default (traced with DEBUG=pw:api, 2026-10-13). Take the focus out first.
async function leaveSideMenu(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const focused = document.activeElement as HTMLElement | null;
      if (focused?.closest("mat-sidenav")) focused.blur();
    })
    .catch(() => {});
}
async function openProjectNav(page: Page, item: string): Promise<void> {
  if (await clickProjectNav(page, item)) return;
  // A page load shows the menu again in whatever state the user keeps it, and changes nothing about that choice.
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await pause(page, 3000);
  if (!(await clickProjectNav(page, item))) throw new Error(`Flow's left-hand menu is not showing, so "${item}" could not be opened. Show the menu in the Flow window and try again.`);
}

// All media: through the left-hand menu when it shows. When it does not (collapsed and scrolled away), the top bar's
// Filter menu does the same job: nothing ticked, newest first. `thorough` (the start of a job) checks that menu; a
// plain grid scan does not, so a hidden menu costs nothing.
async function showAllMedia(page: Page, thorough = false): Promise<void> {
  if (await clickProjectNav(page, "All media").catch(() => false)) return;
  const filter = page.getByRole("button", { name: "Filtering and sorting options" });
  if (!thorough || !(await filter.isVisible().catch(() => false))) return;
  await filter.click({ timeout: 5000 }).catch(() => {});
  await pause(page, 600);
  const menu = page.locator(".cdk-overlay-container");
  if (await menu.locator("input[type=checkbox]:checked").count().catch(() => 0)) {
    await page.getByRole("button", { name: "Clear all filters" }).click({ timeout: 4000 }).catch(() => {});
    await pause(page, 600);
  }
  // New tiles must come first: everything that finds a fresh result looks at the top of the grid.
  const newest = menu.locator("label", { hasText: /^\s*Newest\s*$/ }).locator("input[type=radio]");
  if ((await newest.count().catch(() => 0)) && !(await newest.first().isChecked().catch(() => true))) {
    await newest.first().click({ force: true, timeout: 4000 }).catch(() => {});
    await pause(page, 600);
  }
  await page.keyboard.press("Escape");
  await clearBackdrops(page);
}

async function ensureProjectGrid(page: Page): Promise<void> {
  await dismissOverlays(page);
  const root = page.url().match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0];
  // Compared by path: an address ending in ?hl=en is already the grid.
  if (root && new URL(page.url()).pathname !== new URL(root).pathname) {
    await page.goto(inEnglish(root), { waitUntil: "domcontentloaded" });
    await pause(page, 2500);
  }
  await showAllMedia(page, true);
  await pause(page, 800);
  await scrollToTop(page);
}

// Drives one generation in the Flow tab and returns the downloaded file paths.
export async function runGeneration(job: Job): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;

  await ensureProjectGrid(page);
  await closeAgentPanel(page);
  const direct = await isAgentFirst(page);
  if (!direct) await setAgentMode(page, false);
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();

  // Flow's composer offers Frames OR Ingredients, never both: a clip with first/last frames cannot also carry
  // reference images. The frames already pin the look, so the references are dropped and the job says so.
  const framesMode = s.type === "video" && Boolean(s.first_frame || s.last_frame);
  if (framesMode && s.reference_images?.length) {
    job.note = [job.note, `first/last frames were set, so ${s.reference_images.length} reference image(s) were skipped — Flow allows one or the other.`]
      .filter(Boolean)
      .join(" · ");
    s.reference_images = [];
  }
  // Agent-first layout: files are uploaded before the command is picked, since /animate has no upload button.
  const uploaded = new Map<string, string>();
  const upload = async (file: string, label: string) => uploaded.get(label) ?? uploadAsset(page, job, file, label);
  if (direct) {
    await useCommand(page, null);
    const files: [string | undefined, string][] = [[s.first_frame, "start"], [s.last_frame, "end"], ...(s.reference_images ?? []).map((r, i): [string, string] => [r, `ref${i + 1}`])];
    for (const [file, label] of files) if (file) uploaded.set(label, await uploadAsset(page, job, file, label));
    await useCommand(page, s.type === "image" ? "image" : framesMode ? "animate" : "video");
  }

  job.credits = await applySettings(page, job, direct);
  if (job.credits > s.max_credits) {
    throw new Error(
      `Flow quotes ${job.credits} credits for this scene, above max_credits=${s.max_credits}. Nothing was generated. Raise max_credits or pick a cheaper model/duration/variants.`,
    );
  }

  if (s.first_frame) {
    await attachAsset(page, page.getByRole("button", { name: "Start", exact: true }), await upload(s.first_frame, "start"));
  }
  if (s.last_frame) {
    await attachAsset(page, page.getByRole("button", { name: "End", exact: true }), await upload(s.last_frame, "end"));
  }
  for (const [i, ref] of (s.reference_images ?? []).entries()) {
    const name = await upload(ref, `ref${i + 1}`);
    await attachAsset(page, page.getByRole("button", { name: "Add ingredients to the prompt box" }), name);
  }
  const wanted = (s.reference_images ?? []).length;
  if (wanted) {
    const attached = await page.getByRole("button", { name: "Ingredient" }).count();
    if (attached < wanted) throw new Error(`Only ${attached} of ${wanted} reference image(s) attached in Flow; nothing was generated.`);
  }

  await typePrompt(page, s.prompt);
  const start = page.getByRole("button", { name: "Start generation" });
  if (!(await start.isEnabled())) throw new Error("Flow's Start generation button is disabled; the prompt or inputs were not accepted.");
  await scrollToTop(page);
  const before = await mediaIds(page);
  await start.click();

  const variants = s.variants ?? 1;
  const fresh = await waitForNewMedia(page, before, variants, s.type === "image" ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS, job, s.type === "image" ? "image" : "video");
  job.progress = undefined;

  mkdirSync(s.output_dir, { recursive: true });
  const files: string[] = [];
  for (const [i, id] of fresh.entries()) {
    const label = fresh.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem;
    // Flow names clips itself and reuses those names, so two takes of one scene come back identically titled and
    // neither can be found by name afterwards. Renaming each finished tile to the scene's own file stem makes every
    // later lookup - download, continue, assemble - unambiguous. Best effort: a failed rename must not lose the clip.
    const newTitle = `${basename(s.output_dir)}-${label}`;
    const renamed = await renameTile(page, mediaTile(page, id), newTitle).catch(() => false);
    if (renamed) job.note = [job.note, `renamed in Flow to ${newTitle}`].filter(Boolean).join(" · ");
    await pause(page, 800);
    const stem = join(s.output_dir, label);
    // A video at rest has no media id, so it is tracked by its title - which the rename just changed. Looking for the
    // old title failed every such download after 30 s ("locator.waitFor: Timeout 30000ms exceeded ... aria-label=
    // <the prompt>", reported by a user, 2026-10-15) while the clip sat finished and renamed in Flow.
    const handle = renamed && id.startsWith("title:") ? `title:${newTitle}` : id;
    files.push(...(await downloadMedia(page, handle, stem, s.download_quality)));
    await pause(page, 1500);
  }
  return files;
}

export interface FlowAsset {
  name: string;
  kind: "image" | "video" | "scene";
  id?: string;
}

// Adds one screenful of tiles to the ones already seen. A real media id (images) is the tile's identity: Flow titles
// pictures itself and gives two takes of one scene the same title, and keying by title alone dropped all but the first,
// so an agent batch counted finished pictures as missing and drew them again (2026-12-31: 6 made, 2 found). A tile
// without a real id (a video at rest, a recycled tile still loading) is known by its title; a recycled tile's id is
// filled in when a later pass sees it.
export function mergeTiles(seen: FlowAsset[], batch: FlowAsset[]): FlowAsset[] {
  const real = (id?: string) => Boolean(id) && !id!.startsWith("title:");
  for (const a of batch) {
    if (!a.name) continue;
    if (real(a.id)) {
      if (seen.some((x) => x.id === a.id)) continue;
      const waiting = seen.find((x) => x.name === a.name && x.kind === a.kind && !real(x.id));
      if (waiting) waiting.id = a.id;
      else seen.push({ ...a });
    } else {
      const known = seen.find((x) => x.name === a.name);
      if (!known) seen.push({ ...a });
      else if (!known.id && a.id) known.id = a.id;
    }
  }
  return seen;
}

// Walks the virtualised grid from the top and collects every tile it passes.
async function scanGrid(page: Page, stopAt?: (assets: FlowAsset[]) => boolean): Promise<FlowAsset[]> {
  await dismissOverlays(page);
  await showAllMedia(page);
  await pause(page, 600);
  await scrollToTop(page);
  const seen: FlowAsset[] = [];
  for (let step = 0; step < 200; step++) {
    const batch = await page.evaluate(
      (js) =>
        [...document.querySelectorAll("flow-grid-tile-container")].map((t) => ({
          name: t.getAttribute("aria-label") ?? "",
          // A scene (several clips on one timeline) is its own tile type; lumping it in with images made it look
          // like a still in the Library and download as a ZIP of loose clips.
          kind: t.querySelector("flow-scene-tile") ? ("scene" as const) : t.querySelector("flow-video-tile") ? ("video" as const) : ("image" as const),
          id: (eval(js) as (t: Element) => string | undefined)(t),
          // A collection sits in the grid as a tile of its own (2026-11-07). It is not media, and its thumbnail
          // changes whenever something is added, so it would pass for a brand-new image.
          collection: !!t.querySelector("flow-collection-tile"),
        })),
      TILE_ID_JS,
    );
    mergeTiles(
      seen,
      batch.filter((a) => !a.collection).map(({ name, kind, id }) => ({ name, kind, id })),
    );
    if (stopAt?.([...seen])) break;
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 700);
  }
  return seen;
}

// Characters live in their own left-nav section. With none yet, Flow shows a template chooser instead, so only
// entries that actually carry a character thumbnail count.
export async function listCharacters(): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await dismissOverlays(page);
  await openProjectNav(page, "Characters");
  await pause(page, 2500);
  const names = await page.evaluate(() =>
    [...document.querySelectorAll("flow-character-tile")].map((t) => (t as HTMLElement).innerText.replace(/\s+/g, " ").trim()).filter(Boolean),
  );
  await ensureProjectGrid(page).catch(() => {});
  // Strip Material icon ligatures Flow renders as text ("accessibility_new", "person") and its own avatar.
  return [...new Set(names.map((n) => n.replace(/\b(accessibility_new|person|movie|image|videocam|mic)\b/g, "").replace(/\s+/g, " ").trim()))].filter(
    (n) => n && n !== "Me",
  );
}

// A run that stopped half-way leaves Flow inside a character's editor, where the project navigation is gone. Done keeps
// whatever is on screen - leaving any other way could drop a finished edit - and then the grid is put back.
async function leaveCharacterEditor(page: Page): Promise<void> {
  if (/\/character(\/|$)/.test(new URL(page.url()).pathname)) {
    await page.getByRole("button", { name: /^Done( editing)?$/ }).first().click({ timeout: 5000 }).catch(() => {});
    await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 10_000 }).catch(() => {});
  }
  await ensureProjectGrid(page).catch(() => {});
}

// The portrait's own toolbar (Download image, Delete image) sits invisible with pointer events off until a real pointer
// moves over the picture - the same rule as grid tiles - so a plain click lands on the image and times out. That, plus
// Playwright's download event, is why an edit that worked never reached disk (2026-10-02). Point at the picture, then
// download through the same watched folders as every other file.
async function savePortrait(page: Page, name: string): Promise<string> {
  const dir = join(process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out"), "_cast");
  mkdirSync(dir, { recursive: true });
  const picture = page.getByRole("img", { name: "Generated character image" }).first();
  const button = page.getByRole("button", { name: "Download image", exact: true });
  const watch = await watchDownloads(page);
  let pressed = false;
  for (let attempt = 0; attempt < 3 && !pressed; attempt++) {
    await hoverTile(page, picture);
    pressed = await button.click({ timeout: 4000 }).then(
      () => true,
      () => false,
    );
  }
  if (!pressed) throw new Error("Flow never showed the portrait's Download image button");
  const file = await waitForDownloadedFile(page, watch, 90_000);
  const portrait = join(dir, `${name.replace(/[^\w.-]+/g, "_")}${extensionOf(file)}`);
  renameSync(file, portrait);
  return portrait;
}

// Opens an existing character and restyles its portrait in place (Nano Banana, free) instead of making a new one.
// Without a change it only saves the character's current portrait: for a look changed by hand in Flow, or an edit whose
// portrait never reached disk.
export async function editCharacter(name: string, change?: string, job?: Job): Promise<{ name: string; portrait?: string; note?: string }> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await leaveCharacterEditor(page);
  await dismissOverlays(page);
  await openProjectNav(page, "Characters");
  await pause(page, 2500);

  const card = page.locator("flow-character-tile").filter({ hasText: name }).first();
  if (!(await card.isVisible().catch(() => false))) throw new Error(`No character called "${name}". Use flow_characters to list them.`);
  await card.scrollIntoViewIfNeeded();
  await card.click();
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await pause(page, 2000);

  if (change) {
    const portraitImg = page.getByRole("img", { name: "Generated character image" }).first();
    const before = await portraitImg.getAttribute("src").catch(() => null);

    const box = page.locator(".ProseMirror").last();
    await box.click();
    await page.keyboard.press("ControlOrMeta+a");
    // Delete leaves a full selection standing in this editor; Backspace clears it (mapped 2026-10-02).
    await page.keyboard.press("Backspace");
    // The character editor always draws a wide 16:9 picture (1376x768), whatever shape the portrait was. Told only "make
    // his coat red", it filled the frame with three Pips side by side (2026-10-02), so every edit pins a single figure.
    const told = `${change.replace(/\s*\n+\s*/g, " ").trim().replace(/[.\s]*$/, ".")} Exactly one ${name} in the picture: never add copies of ${name} or extra poses side by side.`;
    await page.keyboard.type(told, { delay: 8 });
    await pause(page, 600);
    const start = page.getByRole("button", { name: "Start generation" });
    if (!(await start.isEnabled())) throw new Error("Flow did not accept the change (Start generation stayed disabled).");
    await start.click();

    const deadline = Date.now() + 4 * 60_000;
    for (;;) {
      await pause(page, 3000);
      const now = await portraitImg.getAttribute("src").catch(() => null);
      const pct = (await page.locator("main").first().innerText()).match(/\d+%/)?.[0];
      if (job) job.progress = pct;
      if (now && now !== before && !pct) break;
      if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to redraw the character.");
    }
    if (job) job.progress = undefined;
  }

  // From here on the edit is done in Flow. A failed download must never throw that away, so it becomes a note instead.
  let portrait: string | undefined;
  let note: string | undefined;
  try {
    portrait = await savePortrait(page, name);
  } catch (err) {
    note = `${change ? `${name} was changed in Flow, but the new` : "The"} portrait could not be saved (${err instanceof Error ? err.message : String(err)}). Call flow_character_edit with just the name to save it.`;
  }

  await leaveCharacterEditor(page);
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  return { name, portrait, note };
}

export async function listAssets(): Promise<FlowAsset[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  // From a scene, clip or character view the grid is not on screen, and the scan found nothing at all (2026-10-12:
  // a scene open in Flow listed as "no scenes"). Go back to the project's All media first.
  await ensureProjectGrid(page);
  const assets = await scanGrid(page);
  await scrollToTop(page);
  return assets;
}

// Downloads media that already exists in the project, matched by (the start of) its title.
export async function downloadAsset(name: string, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await ensureProjectGrid(page);
  const matches = (a: FlowAsset) => a.name.toLowerCase().startsWith(name.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No asset whose title starts with "${name}". Use flow_assets to list titles.`);
  if (found.kind === "scene") return downloadScene(page, found, targetStem);
  return downloadTile(page, tileOf(page, found), targetStem, quality);
}

// Moves one item in the open project to Flow's Trash. Flow keeps it there with Restore and Delete permanently, so this
// is recoverable - and it never deletes permanently. Flow asks NO confirmation (mapped 2026-10-01: the tile menu's
// "Move to trash" removes the tile at once), so whoever calls this must confirm with the user first. Matching is by
// EXACT title, and an ambiguous title is refused: Flow reuses titles, and trashing the wrong one is the worst outcome.
// How many tiles carry this exact title. scanGrid keeps one entry per title (the virtual grid shows the same tile again
// as it scrolls), so it can never see two items with the same name: trashAsset's "two share it" guard never fired,
// and Flow's agent reuses titles freely (three "Red fox sitting in snow" in one test, 2026-10-18). Images are told apart
// by their media ids; id-less videos only when two of them are on screen together.
async function countTitled(page: Page, name: string): Promise<number> {
  await scrollToTop(page);
  const ids = new Set<string>();
  let together = 0;
  for (let step = 0; step < 200; step++) {
    const found = await page.evaluate(
      ([js, title]) => {
        const idOf = eval(js) as (t: Element) => string | undefined;
        return [...document.querySelectorAll("flow-grid-tile-container")].filter((t) => t.getAttribute("aria-label") === title).map((t) => idOf(t) ?? "");
      },
      [TILE_ID_JS, name] as const,
    );
    together = Math.max(together, found.length);
    for (const id of found) if (id && !id.startsWith("title:")) ids.add(id);
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 500);
  }
  await scrollToTop(page);
  return Math.max(ids.size, together);
}

export async function trashAsset(name: string): Promise<{ trashed: string }> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  await ensureProjectGrid(page);
  const same = (await scanGrid(page)).filter((a) => a.name === name);
  if (!same.length) throw new Error(`Nothing in the open project is called "${name}".`);
  const copies = await countTitled(page, name);
  if (copies > 1) throw new Error(`${copies} items are called "${name}", so it isn't clear which one to trash. Rename one in Flow first.`);
  // Scan again, stopping on the tile so it stays mounted in the virtual grid (no scrollToTop before acting on it).
  await scanGrid(page, (seen) => seen.some((a) => a.name === name));
  const tile = tileOf(page, same[0]);
  await hoverTile(page, tile);
  await tile.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Move to trash", exact: true }).click();
  await pause(page, 2000);
  if (await tile.count()) throw new Error(`"${name}" is still in the project - Flow did not move it to Trash.`);
  await scrollToTop(page);
  return { trashed: name };
}

// A scene's tile menu downloads a ZIP of its loose clips, which is not what anyone wants. The whole scene comes out as
// ONE stitched file from inside the scene view: open the scene, press "Download scene", and Flow shows "Exporting your
// scene..." before the file arrives (a 29 s scene took a few seconds). The user showed this route; verified 2026-10-01.
// Nothing may be pressed while it exports - an Escape here cancelled an earlier attempt.
async function downloadScene(page: Page, scene: FlowAsset, targetStem: string): Promise<string[]> {
  const tile = tileOf(page, scene);
  await hoverTile(page, tile);
  const box = await tile.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  else await tile.click();
  await page.waitForURL(/\/scene\//, { timeout: 30_000 });
  await pause(page, 3000);
  const watch = await watchDownloads(page);
  await page.getByRole("button", { name: "Download scene", exact: true }).click();
  const file = await waitForDownloadedFile(page, watch, 600_000);
  const target = `${targetStem}${extensionOf(file)}`;
  renameSync(file, target);
  await page.getByRole("button", { name: "Back button to go to previous page" }).click().catch(() => {});
  await pause(page, 2000);
  await ensureProjectGrid(page).catch(() => {});
  return [target];
}

export interface CharacterParams {
  name: string;
  image?: string;
  describe?: string;
  aspect_ratio?: string;
  personality?: string;
  voice?: string;
}

// Creates a reusable Flow character from an image (local file, or "asset:<title>" already in the project).
// Afterwards it can be attached to any scene as reference "asset:<character name>".
// What each character looks like, so scenes can hold Flow to the same design instead of letting it redraw.
// Kept on disk so a restarted server still knows the cast.
const LOOKS_FILE = join(HOME_DIR, "characters.json");
const loadLooks = (): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(LOOKS_FILE, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
};
export const characterLook = (name: string): string | undefined => loadLooks()[name.toLowerCase()];
export function forgetCharacter(name: string): void {
  const all = loadLooks();
  if (!(name.toLowerCase() in all)) return;
  delete all[name.toLowerCase()];
  writeFileSync(LOOKS_FILE, JSON.stringify(all, null, 2));
}
export function rememberCharacter(name: string, look: string): void {
  const all = { ...loadLooks(), [name.toLowerCase()]: look.trim() };
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(LOOKS_FILE, JSON.stringify(all, null, 2));
}

export async function createCharacter(c: CharacterParams, job?: Job): Promise<{ name: string; url: string; portrait?: string }> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  // A description generates the portrait first (free image), then the character is built from that picture.
  let portrait: string | undefined;
  if (!c.image) {
    if (!c.describe) throw new Error("Pass either an image or a description for the character.");
    if (job) job.progress = "drawing the character";
    const dir = join(process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out"), "_cast");
    const made = await runGeneration({
      ...(job ?? ({ id: "char", status: "running", files: [], attempts: 1, createdAt: "" } as unknown as Job)),
      files: [],
      params: {
        prompt: c.describe,
        type: "image",
        max_credits: 0,
        aspect_ratio: (c.aspect_ratio as "3:4") ?? "3:4",
        output_dir: dir,
        file_stem: c.name.replace(/[^\w.-]+/g, "_"),
      },
    } as Job);
    portrait = made[0];
    c = { ...c, image: portrait };
  }
  const image = c.image!;
  const projectUrl = page.url();
  await dismissOverlays(page);
  await scrollToTop(page);

  const opened = await openProjectNav(page, "Characters").then(() => true, () => false);
  if (!opened) {
    // Agent-first layout, empty project: there is no Characters filter until the project holds media (mapped
    // 2026-12-16), but the creation page has its own address.
    const root = projectUrl.match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0];
    if (!root) throw new Error("Open a Flow project first: no project is showing, so Characters could not be opened.");
    await page.goto(inEnglish(`${root}/character`), { waitUntil: "domcontentloaded" });
  }
  await pause(page, 1500);
  // With no characters yet Flow jumps straight to the creation page.
  const create = page.getByRole("button", { name: "New character" });
  if (await create.isVisible().catch(() => false)) await create.click();
  // The address may end in ?hl=en (see inEnglish).
  await page.waitForURL(/\/character(\?|$)/, { timeout: 15_000 });

  if (image.startsWith(ASSET_PREFIX)) {
    const title = image.slice(ASSET_PREFIX.length).trim();
    await page.getByRole("button", { name: "Add from project", exact: true }).click();
    const list = page.getByRole("listbox", { name: "Asset list" });
    await list.waitFor({ state: "visible", timeout: 10_000 });
    let option = optionByName(list, title);
    if (!(await option.isVisible().catch(() => false))) {
      await page.getByRole("tab", { name: "Uploads" }).click();
      await pause(page, 1000);
      option = optionByName(list, title);
    }
    if (!(await option.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape");
      throw new Error(`No image titled "${title}" in the Flow project. Use flow_assets to list titles.`);
    }
    await option.click();
    await page.getByRole("button", { name: "Add media", exact: true }).click();
  } else {
    if (!existsSync(image)) throw new Error(`File not found: ${image}`);
    const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
    await page.getByRole("button", { name: "Upload", exact: true }).click();
    await (await chooser).setFiles(image);
  }
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 90_000 });
  const url = page.url();

  const name = page.getByRole("textbox", { name: "Character name" });
  await name.waitFor({ state: "visible", timeout: 15_000 });
  await name.fill(c.name);
  await name.press("Enter");
  if (c.personality) await page.getByRole("textbox", { name: "Character personality" }).fill(c.personality);

  if (c.voice) {
    await page.getByRole("button", { name: "Select a voice" }).click();
    const voices = page.getByRole("listbox", { name: "Asset list" });
    await voices.waitFor({ state: "visible", timeout: 10_000 });
    const option = optionByName(voices, c.voice);
    if (!(await option.isVisible().catch(() => false))) {
      const available = (await voices.getByRole("option").allInnerTexts()).map((t) => t.split("\n").filter((l) => l && l !== "voice_selection").join(" - "));
      await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
      throw new Error(`Voice "${c.voice}" not found. Character was created without a voice. Available: ${available.join("; ")}`);
    }
    await option.click();
    // "Customize performance" would turn this into generating a new voice (preview + save); stock voices only.
    await page.getByRole("button", { name: "Add to character", exact: true }).click();
    await pause(page, 1000);
  }

  // Flow labels this "Done editing" or just "Done" depending on the panel state.
  await page.getByRole("button", { name: /^Done( editing)?$/ }).first().click();
  await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 15_000 }).catch(() => page.goto(inEnglish(projectUrl)));
  await pause(page, 1000);
  // Flow drops the new character into the composer; leave the composer empty for the next job.
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  await showAllMedia(page);
  if (c.describe) rememberCharacter(c.name, c.describe);
  return { name: c.name, url, portrait };
}

const EDIT_TIMEOUT_MS = 10 * 60_000;

// Video-to-video edit in Flow's edit view ("make it sunset", "put them in this room"), on a clip in the project or on
// the user's own video, with reference images attached the way the + button does it. The box is
// <flow-edit-video-prompt-box> ("Make a direct edit with Omni 1.2 Flash (up to 15s) ..."). It has no settings; the price
// shows only while the pointer is on Start generation ("Generating will use 6 credits", mapped 2026-12-29), so
// max_credits is checked there before anything is started.
export async function runEdit(job: Job): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;

  await ensureProjectGrid(page);
  await closeAgentPanel(page);
  await setAgentMode(page, false);
  const refs: string[] = [];
  for (const [i, file] of (s.reference_images ?? []).entries()) refs.push(await uploadAsset(page, job, file, `ref${i + 1}`));
  const title = s.edit_video ? await uploadVideo(page, job, s.edit_video) : s.edit_asset!;

  // New tiles always appear at the top, so the "before" snapshot is taken there, ahead of the search: scrolling
  // back to the top after the scan would unmount the tile we are about to click (the grid is virtualised).
  await scrollToTop(page);
  const before = await mediaIds(page);
  const wanted = title.toLowerCase();
  const exact = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase() === wanted;
  const starts = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(wanted);
  const all = await scanGrid(page, (assets) => assets.some(exact));
  const found = all.find(exact) ?? all.find(starts);
  if (!found) throw new Error(`No video whose title starts with "${title}". Use flow_assets to list titles.`);

  const tile = tileOf(page, found);
  await tile.scrollIntoViewIfNeeded();
  await tile.click();
  await page.waitForURL(/\/edit\//, { timeout: 20_000 });
  const own = page.locator("flow-edit-video-prompt-box");
  await own.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
  await pause(page, 1500);
  const panel = (await own.count()) ? own : page.locator("flow-base-prompt-box").last();
  const box = panel.locator(".ProseMirror");
  const clear = panel.getByRole("button", { name: "Clear prompt" });
  const leave = async () => {
    if (await clear.isVisible().catch(() => false)) await clear.click().catch(() => {});
    await page.getByRole("button", { name: "Back button to go to previous page" }).click().catch(() => {});
    await pause(page, 2000);
  };
  // Anything that goes wrong before Start generation leaves Flow the way it was found, and has cost nothing.
  let cost: number;
  let versions = 0;
  const start = panel.getByRole("button", { name: "Start generation" });
  const prompt = s.prompt.replace(/\s*\n+\s*/g, " ").trim();
  try {
    versions = await showVersions(page);
    // The user's own file is always edited from the original, not from what an earlier edit made of it.
    if (s.edit_video && versions > 1) {
      await versionSteps(page).first().locator("img, video").first().click({ timeout: 8000 });
      await pause(page, 1500);
      if (!(await versionSteps(page).first().locator("flow-tile-container.selected").count())) throw new Error("Flow did not go back to the original version of this video.");
    }
    if (await clear.isVisible().catch(() => false)) await clear.click();
    for (const name of refs) await attachAsset(page, panel.getByRole("button", { name: "Add ingredients to the prompt box" }), name);
    const chips = await panel.getByRole("button", { name: "Ingredient", exact: true }).count();
    if (chips !== refs.length) throw new Error(`Flow attached ${chips} of ${refs.length} reference images.`);
    await box.click();
    await page.keyboard.type(prompt, { delay: 8 });
    await pause(page, 600);
    if (!(await start.isEnabled())) throw new Error("Flow did not accept the edit (Start generation stayed disabled). A clip can be edited up to 15 s at a time, 10 s on a free account.");
    cost = await editQuote(page, start);
    if (Number.isNaN(cost)) {
      if (!s.accept_unknown_cost) throw new Error("Flow showed no price for this edit, so max_credits cannot be checked. Pass acknowledge_cost: true to go ahead anyway.");
    } else if (cost > s.max_credits) throw new Error(`Flow quotes ${cost} credits for this edit, above max_credits=${s.max_credits}. Raise max_credits or edit a shorter part.`);
  } catch (err) {
    await leave();
    throw new Error(`${err instanceof Error ? err.message : String(err)} Nothing was generated.`);
  }
  if (!Number.isNaN(cost)) job.credits = cost;
  await start.click();

  // Progress shows as "NN% <prompt>" inside the edit view and disappears when the edit is ready.
  const deadline = Date.now() + EDIT_TIMEOUT_MS;
  let seenProgress = false;
  let made = -1;
  for (;;) {
    await pause(page, 3000);
    const text = await page.locator("main").first().innerText();
    const pct = text.match(/(\d+)%/)?.[0];
    job.progress = pct;
    if (pct) {
      seenProgress = true;
      const at = await versionSteps(page).evaluateAll((els) => els.findIndex((e) => /\d+%/.test((e as HTMLElement).innerText)));
      if (at >= 0) made = at;
    } else if (seenProgress) break;
    const failure = text.split("\n").find((l) => FAILURE_TEXT.test(l) && !l.includes(prompt));
    if (!pct && failure && Date.now() > deadline - EDIT_TIMEOUT_MS + 15_000) throw new Error(`Flow reported a failed edit: ${failure.slice(0, 300)}`);
    if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to finish the edit. It may still finish and be charged: look for it in Flow before trying again.");
  }
  job.progress = undefined;
  mkdirSync(s.output_dir, { recursive: true });
  const back = async () => {
    await page.getByRole("button", { name: "Back button to go to previous page" }).click();
    await pause(page, 2500);
  };

  const now = await versionSteps(page).count();
  if (made >= 0 && now > versions) {
    const step = versionSteps(page).nth(made);
    await pause(page, 1500);
    if (await step.locator("flow-error-tile").count()) {
      const why = (await step.locator("flow-error-tile").first().innerText()).replace(/\s+/g, " ").slice(0, 300);
      await back();
      throw new Error(`Flow reported a failed edit: ${why}`);
    }
    const files = await downloadVersion(page, made, join(s.output_dir, s.file_stem), s.download_quality);
    job.note = `saved in Flow as version ${made + 1} of "${found.name}"`;
    await back();
    return files;
  }

  // Before the versions panel, an edit came out as a separate clip at the top of the grid.
  await back();
  await ensureProjectGrid(page);
  const fresh = await waitForNewMedia(page, before, 1, 90_000, undefined, "video");
  // The result carries its source's title, so it gets a name of its own before anything looks it up by title again.
  const newTitle = `${basename(s.output_dir)}-${s.file_stem}`;
  const renamed = await renameTile(page, mediaTile(page, fresh[0]), newTitle).catch(() => false);
  if (renamed) job.note = `renamed in Flow to ${newTitle}`;
  const handle = renamed && fresh[0].startsWith("title:") ? `title:${newTitle}` : fresh[0];
  return downloadMedia(page, handle, join(s.output_dir, s.file_stem), s.download_quality);
}

// A clip's versions, oldest first: the panel on the right of the edit view. Since Flow's agent-first layout an edit does
// not make a new clip but a new version in the SAME clip (mapped 2026-12-29: the tile moves to the top of the grid and
// reads "V2"); each version has its own Download button. The panel can be folded away.
const versionSteps = (page: Page) => page.locator("flow-editor-history-step-video");

async function showVersions(page: Page): Promise<number> {
  const show = page.getByRole("button", { name: /show history/i });
  if (!(await versionSteps(page).count()) && (await show.isVisible().catch(() => false))) {
    await show.click().catch(() => {});
    await versionSteps(page).first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  }
  return versionSteps(page).count();
}

// Downloads one version from the edit view. `index` counts from 0, the original.
export async function downloadVersion(page: Page, index: number, targetStem: string, quality: DownloadQuality = "original"): Promise<string[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const step = versionSteps(page).nth(index);
      await hoverTile(page, step.locator("flow-tile-container").first(), 400);
      const watch = await watchDownloads(page);
      await step.getByRole("button", { name: "Download", exact: true }).first().click({ timeout: 8000 });
      await pickDownloadSize(page, quality);
      return await saveDownload(page, watch, targetStem, quality);
    } catch (err) {
      lastError = err;
      await clearBackdrops(page);
      await pause(page, 1500);
    }
  }
  throw new Error(`The edit is finished in Flow but its file could not be downloaded (${lastError instanceof Error ? lastError.message.split("\n")[0] : lastError}). It is the newest version of the clip: flow_download fetches it without spending credits again.`);
}

// The edit box's price, from the tip Flow shows while the pointer rests on Start generation. NaN when there is none.
async function editQuote(page: Page, start: Locator): Promise<number> {
  const link = page.locator("flow-credit-cost-label").getByRole("link", { name: QUOTE_LINK });
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.mouse.move(5, 5);
    await pause(page, 400);
    await start.hover();
    if (await link.first().waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false)) {
      const n = Number((await link.first().innerText()).replace(/[^\d]/g, ""));
      await page.mouse.move(5, 5);
      return n || NaN;
    }
  }
  return NaN;
}

// Flow's Extend (mapped and run live 2026-11-24): in the clip's scene editor, the `Add clip` button after the timeline
// clip opens a menu with "Extend"; the prompt box becomes "What happens next?", and the `Settings trigger` opens an
// "Extend Length" slider (3-10, value = seconds) with a quote. Flow adds the new seconds to the SAME clip and the same
// grid tile (no new tile), so the finished file is that tile downloaded again: 3 s + 3 s came back as one 6.0 s clip
// with a seamless join. Escape with no menu open leaves the editor, so popovers are closed by clicking their trigger.
export async function runExtend(job: Job): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const title = s.extend_asset!;
  const seconds = s.duration ?? 8;

  await ensureProjectGrid(page);
  await closeAgentPanel(page);
  await setAgentMode(page, false);
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(title.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No video whose title starts with "${title}". Use flow_assets to list titles.`);
  const tile = tileOf(page, found);
  await tile.scrollIntoViewIfNeeded();
  await tile.click();
  await page.waitForURL(/\/edit\//, { timeout: 20_000 });
  await pause(page, 2500);

  const total = async () => /Total duration:?\s*(\d+):(\d+):(\d+)/.exec(await page.locator("main").first().innerText())?.slice(1).map(Number);
  const before = await total();
  const leave = async () => {
    const exit = page.getByRole("button", { name: "Exit extend mode" });
    if (await exit.isVisible().catch(() => false)) await exit.click().catch(() => {});
    await page.getByRole("button", { name: "Back button to go to previous page" }).click().catch(() => {});
    await pause(page, 2000);
  };

  await page.getByRole("button", { name: "Add clip" }).last().click();
  await page.getByRole("menuitem", { name: /Extend/ }).click({ timeout: 8000 });
  const box = page.getByRole("textbox", { name: "What happens next?" });
  await box.waitFor({ state: "visible", timeout: 10_000 });

  // Length and quote. The slider's value is the length in seconds.
  const trigger = page.getByRole("button", { name: "Settings trigger" });
  await trigger.click();
  const slider = page.getByRole("slider", { name: "Extend Length" });
  await slider.waitFor({ state: "visible", timeout: 8000 });
  // One Escape closes this popover (checked live); with nothing open, Escape would leave the editor, so only then.
  const closePopover = async () => {
    if (!(await slider.isVisible().catch(() => false))) return;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await page.keyboard.press("Escape");
    await slider.waitFor({ state: "hidden", timeout: 4000 }).catch(() => {});
  };
  const min = Number(await slider.getAttribute("min"));
  const max = Number(await slider.getAttribute("max"));
  if (seconds < min || seconds > max) {
    await closePopover();
    await leave();
    throw new Error(`Flow extends by ${min} to ${max} s at a time; ${seconds} s is outside that. Nothing was generated.`);
  }
  await slider.focus();
  await page.keyboard.press("Home");
  for (let i = 0; i < seconds - min; i++) await page.keyboard.press("ArrowRight");
  await pause(page, 500);
  const quote = await page.getByRole("link", { name: /^\d[\d,]*\s+credits?$/ }).first().innerText();
  const cost = Number(quote.match(/\d+/)?.[0] ?? NaN);
  const landed = Number(await slider.inputValue());
  await closePopover();
  await pause(page, 400);
  if (landed !== seconds) {
    await leave();
    throw new Error(`Flow's Extend Length slider did not land on ${seconds} s (it shows ${landed} s). Nothing was generated.`);
  }
  if (Number.isNaN(cost) || cost > s.max_credits) {
    await leave();
    throw new Error(`Flow quotes ${quote} for this extension, above max_credits=${s.max_credits}. Nothing was generated. Raise max_credits or extend by fewer seconds.`);
  }
  job.credits = cost;

  await box.click();
  await page.keyboard.type(s.prompt.replace(/\s*\n+\s*/g, " ").trim(), { delay: 8 });
  await pause(page, 600);
  const start = page.getByRole("button", { name: "Start generation" });
  if (!(await start.isEnabled())) {
    await leave();
    throw new Error("Flow did not accept the extension prompt (Start generation stayed disabled). Nothing was generated.");
  }
  await start.click();

  // While it renders the timeline clip carries the class `is-extend-generating` and the view shows "NN%".
  const generating = page.locator(".timeline-contents .is-extend-generating");
  const deadline = Date.now() + EDIT_TIMEOUT_MS;
  let seen = false;
  for (;;) {
    await pause(page, 3000);
    const busy = (await generating.count()) > 0;
    const text = await page.locator("main").first().innerText();
    const pct = text.match(/(\d+)%/)?.[0];
    job.progress = pct;
    if (busy || pct) seen = true;
    else if (seen) break;
    else if (Date.now() > deadline - EDIT_TIMEOUT_MS + 20_000) {
      const failure = text.split("\n").find((l) => FAILURE_TEXT.test(l));
      throw new Error(`Flow did not start the extension${failure ? `: ${failure.slice(0, 300)}` : "."} Check the clip in Flow before trying again.`);
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to finish the extension. Check the clip in Flow before trying again: it may still finish and be charged.");
  }
  job.progress = undefined;
  const after = await total();
  const secs = (t?: number[]) => (t ? t[0] * 60 + t[1] : NaN);
  if (before && after && !(secs(after) > secs(before))) {
    const failure = (await page.locator("main").first().innerText()).split("\n").find((l) => FAILURE_TEXT.test(l));
    await page.getByRole("button", { name: "Back button to go to previous page" }).click().catch(() => {});
    throw new Error(`Flow finished but the clip did not get longer (still ${secs(before)} s)${failure ? `: ${failure.slice(0, 300)}` : ""}.`);
  }

  await page.getByRole("button", { name: "Back button to go to previous page" }).click();
  await pause(page, 2500);
  mkdirSync(s.output_dir, { recursive: true });
  return downloadAsset(found.name, join(s.output_dir, s.file_stem), s.download_quality ?? "original");
}

// The agent session panel hides the composer, so a toggle attempted underneath it does nothing at all. Leaving agent
// mode on then breaks the NEXT job, which expects the plain composer - a free character build failed that way. So this
// confirms the toggle actually landed rather than assuming the click worked.
async function setAgentMode(page: Page, on: boolean): Promise<void> {
  // Agent-first layout: no switch. "On" = no direct command (the prompt goes to the agent); "off" is whatever command
  // the caller picks next, so there is nothing to do here.
  await closeAgentPanel(page);
  if (await isAgentFirst(page)) {
    if (on) await useCommand(page, null);
    return;
  }
  const agent = agentToggle(page);
  // Playwright says why a click did not land ("<div ...> intercepts pointer events", "element is not visible"); keep
  // that, so a failure names what was in the way instead of guessing.
  let why = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    await clearBackdrops(page);
    await closeAgentSettings(page);
    await closeAgentPanel(page);
    if (((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") === on) return;
    await agent.click({ timeout: 8000 }).catch((err: Error) => {
      const lines = err.message.split("\n").map((l) => l.trim());
      why = (lines.find((l) => /intercepts pointer events|not visible|not enabled|detached|not stable/.test(l)) ?? lines[0]).slice(0, 200);
    });
    await pause(page, 1500);
  }
  if (((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") !== on) {
    throw new Error(`Could not switch Agent mode ${on ? "on" : "off"}${why ? ` (${why})` : "; the click landed but the toggle did not change"}.`);
  }
}

// "Never" lets the agent generate without asking; it is switched back to "Always" as soon as the batch ends.
async function setAgentSettings(page: Page, confirm: "Always" | "Never", imageAspect?: string): Promise<void> {
  // Scoped to the prompt box: Flow added a second "Settings" button to the top bar ("View settings", seen 2026-10-13),
  // and an unscoped lookup matched both and failed every agent batch.
  // Renamed "Settings" -> "Agent settings" on 2026-11-21; either name works.
  await clearBackdrops(page);
  // Agent-first layout: "Agent settings, Standard" (the mode is in the name) opens a popover, dialog "Agent settings".
  const name = /^(Agent settings|Settings)(,|$)/;
  // Classic layout: the button sits in flow-base-prompt-box (the lookup proven before); agent-first: in the project's
  // own flow-prompt-box (scoped to the project page, so a docked Tool's prompt box is never picked).
  const classicButton = page.locator("flow-base-prompt-box").getByRole("button", { name }).first();
  await ((await classicButton.isVisible().catch(() => false))
    ? classicButton
    : page.locator("flow-project-page flow-prompt-box").getByRole("button", { name }).first()
  ).click();
  try {
    // Classic: the settings replace the composer inside flow-agent-panel. Agent-first: the popover holds the confirm
    // radios ("Always Agent will ask...", "Never ...") and the Image defaults button, which opens Flow's Settings dialog.
    const panel = page.locator("flow-agent-panel, [role=dialog]").filter({ has: page.getByRole("radio", { name: /^(Always|Never)/ }) }).first();
    const choice = panel.getByRole("radio", { name: new RegExp(`^${confirm}`) });
    await choice.waitFor({ state: "visible", timeout: 8000 });
    if (!(await choice.isChecked().catch(() => false))) {
      // Bare radio inputs can refuse a direct click (their label takes the pointer); the label text is what a person clicks.
      await choice.click({ timeout: 4000 }).catch(() => panel.getByText(confirm, { exact: true }).first().click({ timeout: 4000 }));
    }
    if (imageAspect) {
      // Aspect, outputs and model live in the "Image defaults" sub-panel, and every change saves by itself.
      const defaults = panel.getByRole("button", { name: /^Image defaults/ });
      if (await defaults.isVisible().catch(() => false)) {
        await defaults.click();
        await page.getByRole("heading", { name: "Image defaults" }).waitFor({ state: "visible", timeout: 8000 });
      }
      const sub = page.locator("flow-agent-panel, [role=dialog]").filter({ has: page.getByRole("heading", { name: "Image defaults" }) }).first();
      // Model first: on 2.1 a new shape could hide the model choice, as it does in the composer.
      await pickAgentImageModel(page, sub);
      await pickAspect(page, imageAspect, sub);
      const x1 = sub.getByRole("radio", { name: "x1", exact: true }).first();
      if (!(await x1.isChecked().catch(() => false))) await x1.click({ timeout: 4000 }).catch(() => sub.getByText("x1", { exact: true }).first().click({ timeout: 4000 }));
    }
    await pause(page, 300);
    // The old panel had a Save button; the new one saves as you go.
    const save = page.getByRole("button", { name: "Save", exact: true });
    if (await save.isVisible().catch(() => false)) await save.click();
    await pause(page, 1200);
  } finally {
    // Saved or not, never leave the panel covering the composer: the next step needs the Agent button.
    await closeAgentSettings(page);
  }
}

// "Reuse prompt" on an agent-made tile opens the agent's session panel, which hides the normal composer.
async function closeAgentSession(page: Page): Promise<void> {
  const panel = page.getByRole("button", { name: "Start new session" });
  if (await panel.isVisible().catch(() => false)) {
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await pause(page, 1000);
  }
  await closeAgentPanel(page);
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  else await clearPrompt(page);
  await pause(page, 400);
}

const STOP_WORDS = new Set("the and with from into over under that this then than are was for her his its their onto next near across wide shot close scene image".split(" "));
const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9']{3,}/g)?.filter((w) => !STOP_WORDS.has(w)) ?? []);

// Returns, per scene, the indexes of the tiles that belong to it (best match first). A tile counts when at least
// half of the scene's meaningful words appear in the prompt Flow stored for that tile.
export function matchScenes(scenes: string[], prompts: string[]): number[][] {
  // Words that most scenes share (a long common style paragraph) say nothing about WHICH scene a picture is, and they
  // drowned the distinctive ones: 8 scenes sharing one style text matched 1 of 7 pictures (2026-11-07). Match on what
  // is particular to each scene.
  const all = scenes.map(words);
  const count = new Map<string, number>();
  for (const ws of all) for (const w of ws) count.set(w, (count.get(w) ?? 0) + 1);
  const common = (w: string) => scenes.length > 2 && (count.get(w) ?? 0) >= Math.max(2, Math.ceil(scenes.length * 0.6));
  const sceneWords = all.map((ws) => {
    const own = new Set([...ws].filter((w) => !common(w)));
    return own.size >= 3 ? own : ws;
  });
  const pairs: { scene: number; tile: number; score: number }[] = [];
  prompts.forEach((prompt, tile) => {
    const have = words(prompt);
    sceneWords.forEach((want, scene) => {
      const hit = [...want].filter((w) => have.has(w)).length;
      pairs.push({ scene, tile, score: want.size ? hit / want.size : 0 });
    });
  });
  pairs.sort((x, y) => y.score - x.score);
  const out: number[][] = scenes.map(() => []);
  const usedTiles = new Set<number>();
  // First give every scene its single best tile, then hand leftover tiles to their best scene as extra takes.
  for (const firstPass of [true, false]) {
    for (const { scene, tile, score } of pairs) {
      // a third of a scene's own words is plenty once the shared boilerplate is gone (the agent paraphrases)
      if (score < 0.3 || usedTiles.has(tile) || (firstPass && out[scene].length)) continue;
      out[scene].push(tile);
      usedTiles.add(tile);
    }
  }
  return out;
}

interface RoundOutcome {
  produced: number;
  timedOut: boolean;
  failedTiles: number;
  // What the agent wrote back, when it drew nothing (it answers in text instead of generating).
  reply?: string;
}

// Scenes per request to Flow's agent. 17 and 20 worked; 30 and 39 came back with nothing drawn (2026-11-07).
const AGENT_CHUNK = 20;

// One pass through Flow's agent for the given scene numbers: ask, wait, match the new tiles back to those scenes
// and download them. Returns how many scenes it actually delivered.
// Bulk downloads go at an even, human pace: as quick as the steps allow (about 2.5 s), then held to a random 4-4.4 s each
// (the user's call, 2026-10-19), in the spirit of the random pauses between generations. Before, each took ~5.6 s.
const downloadPace = () => 4000 + Math.random() * 400;

// Progress the panel and flow_wait show; with FLOW_MCP_DEBUG set, also a timed line on stderr to find slow steps.
const t0s = new WeakMap<Job, number>();
function step(job: Job, text: string | undefined): void {
  job.progress = text;
  if (!process.env.FLOW_MCP_DEBUG || !text) return;
  if (!t0s.has(job)) t0s.set(job, Date.now());
  console.error(`[flow-mcp ${job.id}] ${((Date.now() - t0s.get(job)!) / 1000).toFixed(1)}s ${text}`);
}

// One collection per batch, named after its folder and job, so a rerun never mixes with an older set.
const collectionFor = (job: Job) => `${basename(job.params.output_dir)}-${job.id}`;

async function agentRound(
  page: Page,
  job: Job,
  scenes: string[],
  indexes: number[],
  retry: boolean,
  files: string[],
  done: Set<number>,
): Promise<RoundOutcome> {
  const s = job.params;
  const aspect = s.aspect_ratio ?? "16:9";
  const base = Number(s.file_stem.match(/\d+/)?.[0] ?? 1);
  const numberOf = (i: number) => s.agent_numbers?.[i] ?? base + i;
  await ensureProjectGrid(page);
  const seenBefore = await scanGrid(page);
  // Ids are unique per generation; titles are not (the agent reuses wording), so only id-less tiles fall back to a name.
  const before = new Set<string>(seenBefore.map((a) => a.id).filter((v): v is string => Boolean(v)));
  const beforeNames = new Set<string>(seenBefore.filter((a) => !a.id).map((a) => a.name));
  await scrollToTop(page);

  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  // Reference images ride along as ingredient chips, attached the way the + button does, once per round (the composer
  // is cleared between rounds). The script then names them, and each scene says which ones it uses.
  const refs = s.agent_refs ?? [];
  const assets = s.agent_ref_assets ?? [];
  if (refs.length) {
    for (const [k, name] of assets.entries()) {
      step(job, `attaching reference ${k + 1} of ${assets.length}`);
      await attachAsset(page, page.getByRole("button", { name: "Add ingredients to the prompt box" }), name);
      await pause(page, 700);
    }
    const attached = await page.getByRole("button", { name: "Ingredient" }).count();
    if (attached < assets.length) throw new Error(`Only ${attached} of ${assets.length} reference image(s) attached in the agent composer.`);
  }
  const usesOf = (i: number) => s.agent_scene_refs?.[i];
  const script = indexes
    .map((i) => {
      const uses = usesOf(i);
      const tag = !refs.length || !uses ? "" : uses.length ? ` (use references: ${uses.join(", ")})` : " (no reference)";
      return `Scene ${numberOf(i)}${tag}: ${scenes[i].replace(/\s*\n+\s*/g, " ").trim()}`;
    })
    .join(" ");
  // A place reference is the opposite of a character one: its background IS what must carry over (2026-12-16, a film
  // whose shelter, valley and fire ring had to stay the same across 45 stills).
  const places = refs.filter((r) => r.kind === "place");
  const likeness = refs.filter((r) => r.kind !== "place");
  const legend = refs.length
    ? ` The ${refs.length} attached image(s) are references: ${refs
        .map((r, k) => `${assets[k] ?? `image ${k + 1}`} is ${r.name}${r.kind === "place" ? " (a place)" : r.kind === "object" ? " (an object)" : ""}`)
        .join("; ")}. ` +
      (likeness.length
        ? `Whenever a scene shows ${likeness.map((r) => r.name).join(", ")}, keep it exactly as it looks in its reference (face, hair, clothing, shape, colours), ` +
          `but stage each scene as its own description says; for these, never copy the reference's pose or background. `
        : "") +
      (places.length
        ? `${places.map((r) => r.name).join(", ")} ${places.length > 1 ? "are places" : "is a place"}: in every scene set there, keep the same layout, landforms, rocks, props and light as the reference, seen from the angle and distance the scene describes.`
        : "")
    : "";
  const lead = retry
    ? `${indexes.length} image(s) from the last batch failed to generate. Generate them again now, one image per scene`
    : `Generate exactly ${indexes.length} separate images, one image per scene, in scene order`;
  const ask = `${lead}. Images only, never video. ${aspect} aspect ratio. Do not ask questions, generate them now.${legend} ${script}`;
  await composerBox(page).click();
  await page.keyboard.insertText(ask);
  await pause(page, 800);
  const start = page.getByRole("button", { name: "Start generation" });
  if (!(await start.isEnabled())) throw new Error("Flow's agent did not accept the script (Start generation stayed disabled).");
  const textBefore = new Set((await page.locator("body").innerText().catch(() => "")).split("\n").map((l) => l.trim()));
  await start.click();

  // The agent shows a Stop button while it works and "NN%" on every tile it is rendering.
  const deadline = Date.now() + (3 * 60_000 + indexes.length * 30_000);
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  let idleSince = 0;
  let timedOut = false;
  for (;;) {
    await pause(page, 3000);
    const main = await page.locator("main").first().innerText();
    const pending = main.match(/\d+%/g) ?? [];
    const working = pending.length > 0 || (await stop.isVisible().catch(() => false));
    step(job, working ? (pending.length ? `${pending.length} rendering` : "the agent is working") : "the agent has finished");
    if (working) idleSince = 0;
    else if (!idleSince) idleSince = Date.now();
    else if (Date.now() - idleSince > 8000) break;
    if (Date.now() > deadline) {
      // A tile that hangs must not sink the batch: stop the agent and keep whatever finished.
      timedOut = true;
      if (await stop.isVisible().catch(() => false)) await stop.click().catch(() => {});
      await pause(page, 2000);
      break;
    }
  }

  step(job, "checking for failed tiles");
  const failedTiles = await retryNewErrorTiles(page, before, true)
    .then((r) => r.errors)
    .catch(() => 0);
  const fresh = (await scanGrid(page)).filter((t) => t.id && !before.has(t.id) && !beforeNames.has(t.name) && t.kind === "image");
  if (!fresh.length) {
    // Nothing drawn: keep what the agent wrote instead, so the reason reaches the user rather than a silent retry.
    const reply = (await page.locator("body").innerText().catch(() => ""))
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 25 && !textBefore.has(l) && !/^\d+%/.test(l) && !l.startsWith("Generate exactly") && !l.includes("Scene 1"))
      .join(" ")
      .slice(0, 600);
    await closeAgentSession(page);
    return { produced: 0, timedOut, failedTiles, reply: reply || undefined };
  }

  // Tiles finish in any order and the agent rewords prompts, so each image is matched back to its scene by the
  // prompt Flow stored for it ("Reuse prompt" puts that text in the composer).
  const prompts: string[] = [];
  for (const [k, tile] of fresh.entries()) {
    step(job, `matching image ${k + 1} of ${fresh.length} to its scene`);
    await scanGrid(page, (seen) => seen.some((x) => x.id === tile.id));
    prompts.push(await storedPrompt(page, tile));
  }
  await closeAgentSession(page);

  const assigned = matchScenes(
    indexes.map((i) => scenes[i]),
    prompts,
  );
  const drop = Number(process.env.FLOW_MCP_SIMULATE_MISSING ?? 0); // test hook: pretend this scene number failed
  mkdirSync(s.output_dir, { recursive: true });
  const wanted: { scene: number; id: string; stem: string }[] = [];
  for (const [n, tileIndexes] of assigned.entries()) {
    const sceneIndex = indexes[n];
    if (!tileIndexes.length || (numberOf(sceneIndex) === drop && !s.agent_numbers)) continue;
    for (const [v, tileIndex] of tileIndexes.entries())
      wanted.push({ scene: sceneIndex, id: fresh[tileIndex].id!, stem: join(s.output_dir, `scene-${String(numberOf(sceneIndex)).padStart(2, "0")}${v ? `-v${v + 1}` : ""}`) });
  }
  let produced = 0;
  if ((s.download_quality ?? "original") === "original" && wanted.length) {
    // The user's way (2026-11-07): gather the whole batch into one collection and fetch it as ONE ZIP, instead of a
    // tile menu per image (4.2 s each). Originals only; an upscaled batch still goes tile by tile.
    const saved = await collectAndDownload(page, job, collectionFor(job), wanted);
    files.push(...saved.values());
  } else {
    for (const w of wanted) {
      const started = Date.now();
      // New tiles sit at the top of the grid, so a scan is only needed when this one has scrolled out of the page.
      if (!(await mediaTile(page, w.id).count())) await scanGrid(page, (seen) => seen.some((x) => x.id === w.id));
      step(job, `downloading scene ${numberOf(w.scene)}`);
      files.push(...(await downloadTile(page, mediaTile(page, w.id), w.stem, s.download_quality ?? "original")));
      await pause(page, Math.max(0, downloadPace() - (Date.now() - started)));
    }
  }
  for (const scene of new Set(wanted.map((w) => w.scene))) {
    done.add(scene);
    produced++;
  }
  return { produced, timedOut, failedTiles };
}

// Hands a whole multi-scene script to Flow's own agent, which generates every image in parallel (seconds instead
// of one paced job per scene). Scenes the agent drops are asked for again, then re-run one by one as a last resort.
// Continues a clip from its own last frame WITH characters still attached - the combination the composer refuses.
// Flow's composer offers Frames OR Ingredients, never both, but agent mode does both, and this is the route the user
// demonstrated: save the clip's last frame, Animate that image (which switches Flow into agent mode by itself), then
// add the avatar or character as a second chip. Verified step by step against the live UI on 2026-09-20.
export async function runContinue(job: Job): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const balance = await readCredits(page).catch(() => undefined);

  await ensureProjectGrid(page);
  const wanted = s.continue_from!.toLowerCase();
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(wanted);
  const source = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!source) throw new Error(`No video whose title starts with "${s.continue_from}". Use flow_assets to list titles.`);

  try {
    // 1. Open the clip and park the playhead on its final frame, then let Flow save that frame as an image.
    job.progress = "saving the last frame";
    const tile = tileOf(page, source);
    await hoverTile(page, tile);
    await tile.click();
    await page.waitForURL(/\/edit\//, { timeout: 30_000 });
    await pause(page, 4000);
    await page.getByRole("button", { name: "Skip to next clip" }).click();
    await pause(page, 2500);
    await page.getByRole("button", { name: "Save frame" }).click();
    await pause(page, 4500);
    await page.getByRole("button", { name: "Back button to go to previous page" }).click();
    await pause(page, 3500);
    await ensureProjectGrid(page);
    await scrollToTop(page);

    // 2. Animate the frame we just saved. Flow names it after the source and puts the newest copy at the top, and
    //    the click also flips Agent on, which is what lets a character ride along.
    job.progress = "loading the frame into the composer";
    const frame = page.locator(`flow-grid-tile-container[aria-label="${`Saved frame from ${source.name}`.replace(/"/g, '\\"')}"]`).first();
    await frame.waitFor({ state: "visible", timeout: 30_000 });
    await hoverTile(page, frame);
    await frame.getByRole("button", { name: "More options" }).click();
    await pause(page, 1500);
    await page.getByRole("menuitem", { name: "Animate", exact: true }).click();
    await pause(page, 3500);
    await setAgentMode(page, true);

    // 3. The second chip: an avatar ("Me") or any character. Only useful in likeness mode - Flow's first-frame tool
    //    (I2V) ignores extra references, and attaching one just makes the agent stop and ask which we meant.
    for (const name of s.continue_mode === "likeness" ? (s.attach ?? []) : []) {
      await attachAsset(page, page.getByRole("button", { name: "Add ingredients to the prompt box" }), name);
      await pause(page, 1200);
    }

    // 4. Agent mode asks for confirmation unless told not to, which would stall an unattended run.
    await setAgentSettings(page, "Never", s.aspect_ratio ?? "16:9");
    // Agent mode treats both chips as ingredients and decides what to do with them. Attaching the saved frame is not
    // enough - without being told, the agent reads it as a style reference and stages a fresh shot. It has to be told
    // in words that the frame IS the opening frame. (Cost 15 credits to learn on 2026-09-20.)
    const cast = (s.attach ?? []).join(" and ");
    const exact = s.continue_mode !== "likeness";
    // Naming the tool settles it in one go. Flow offers first-frame animation (I2V), which continues an image exactly
    // but ignores other references, or reference-to-video (R2V), which honours a character but only approximates the
    // frame. Left unsaid, the agent stops mid-run and asks - which stalls an unattended job.
    await typePrompt(
      page,
      (exact
        ? `Use I2V, Flow's first frame animation tool. The attached frame is the FIRST FRAME of this clip: begin exactly ` +
          `on it, with the same framing, lighting, colours, wardrobe and set, and continue from there with no cut, as an ` +
          `unbroken continuation of the shot it came from. Do not use any other reference.`
        : `Use R2V, reference-to-video, with the attached frame and ${cast || "the attached reference"} both as references, ` +
          `so the look and the person stay consistent through the clip. Open as close to the attached frame as you can.`) +
        ` ${s.prompt}`,
    );
    const before = await mediaIds(page);
    job.progress = "generating";
    await page.getByRole("button", { name: "Start generation" }).click();

    // The agent sometimes still stops to ask which tool to use. Nobody is watching an unattended run, so answer it.
    for (let i = 0; i < 12; i++) {
      await pause(page, 5000);
      const asking = await page.evaluate(() => /Would you like to|which you prefer|I2V|R2V/i.test(document.body.innerText));
      const working = await page.evaluate(() => /\d{1,3}%/.test(document.body.innerText));
      if (working) break;
      if (!asking) continue;
      job.progress = "answering the agent's question";
      await typePrompt(
        page,
        exact
          ? "Use I2V, first frame animation. Start exactly on that frame and continue from it with no cut. Do not use the other reference."
          : "Use R2V, reference-to-video, using both attached references so the person stays consistent.",
      );
      await page.keyboard.press("Enter");
      await pause(page, 6000);
      break;
    }

    const fresh = await waitForNewMedia(page, before, 1, VIDEO_TIMEOUT_MS, job, "video");
    job.progress = undefined;
    mkdirSync(s.output_dir, { recursive: true });
    const saved = await downloadMedia(page, fresh[0], join(s.output_dir, s.file_stem), s.download_quality);
    const after = await readCredits(page).catch(() => undefined);
    if (balance !== undefined && after !== undefined) job.credits = balance - after;
    return saved;
  } finally {
    // Leave the composer the way the rest of the driver expects to find it. Order matters: the session panel has to go
    // first and the grid has to be back, otherwise the toggles below are clicking at something that is not there.
    await closeAgentSession(page).catch(() => {});
    await pause(page, 1500);
    await ensureProjectGrid(page).catch(() => {});
    await setAgentSettings(page, "Always").catch(() => {});
    await setAgentMode(page, false).catch(() => {});
    const clear = page.getByRole("button", { name: "Clear prompt" });
    if (await clear.isVisible().catch(() => false)) await clear.click().catch(() => {});
  }
}

export async function runAgentBatch(job: Job): Promise<string[]> {
  const state = await getFlowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  const page = await getFlowPage();
  const s = job.params;
  const scenes = s.agent_scenes!;

  await ensureProjectGrid(page);
  const balance = await readCredits(page).catch(() => undefined);

  const files: string[] = [];
  const done = new Set<number>();
  const firstNumber = Number(s.file_stem.match(/\d+/)?.[0] ?? 1);
  const numberOf = (i: number) => s.agent_numbers?.[i] ?? firstNumber + i;
  let agentTimedOut = false;
  let failedTiles = 0;
  let agentRetries = 0;
  let agentProblem = "";
  let collectionProblem = "";
  try {
    // References are uploaded once with readable names (the agent sees them), before Agent mode hides the upload menu.
    if (s.agent_refs?.length && !s.agent_ref_assets?.length) {
      if (!(await isAgentFirst(page))) await setAgentMode(page, false);
      const assets: string[] = [];
      for (const [k, r] of s.agent_refs.entries()) {
        step(job, `uploading reference ${k + 1} of ${s.agent_refs.length} (${r.name})`);
        const label = r.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || `ref${k + 1}`;
        assets.push(await uploadAsset(page, job, r.image, label));
      }
      s.agent_ref_assets = assets;
    }
    step(job, "switching Agent mode on");
    await setAgentMode(page, true);
    step(job, "setting the agent to generate without asking");
    await setAgentSettings(page, "Never", s.aspect_ratio ?? "16:9");
    rounds: for (let round = 0; round < 3; round++) {
      const todo = scenes.map((_, i) => i).filter((i) => !done.has(i));
      if (!todo.length) break;
      if (round) {
        agentRetries += todo.length;
        job.progress = `asking the agent again for ${todo.length} scene(s)`;
      }
      for (let c = 0; c < todo.length; c += AGENT_CHUNK) {
        const chunk = todo.slice(c, c + AGENT_CHUNK);
        if (todo.length > AGENT_CHUNK) step(job, `asking the agent for scenes ${numberOf(chunk[0])}-${numberOf(chunk[chunk.length - 1])}`);
        const out = await agentRound(page, job, scenes, chunk, round > 0, files, done);
        agentTimedOut ||= out.timedOut;
        failedTiles = out.failedTiles;
        if (!out.produced) {
          // The agent drew nothing for a whole request: stop asking it, and never quietly switch to one by one.
          if (!done.size) agentProblem = `it drew nothing${out.reply ? `; it said: "${out.reply}"` : ""}.`;
          break rounds;
        }
      }
    }
  } catch (err) {
    // A download that stopped is NOT a reason to make the images again or to fetch them another way: they exist in
    // Flow. Stop, and say where they are.
    if (err instanceof CollectionError) collectionProblem = err.message;
    // Agent mode could not be used (2026-10-13: "Could not switch Agent mode on" failed a whole 11-image batch with
    // nothing made). Whatever the agent did not deliver is made one by one below instead: slower, but the batch still
    // ends with every image.
    else agentProblem = (err as Error).message;
  } finally {
    step(job, "putting the agent settings back");
    await ensureProjectGrid(page).catch(() => {});
    await closeAgentSession(page).catch(() => {});
    await setAgentMode(page, true).catch(() => {});
    await setAgentSettings(page, "Always").catch(() => {});
    await setAgentMode(page, false).catch(() => {});
  }

  // Agent mode failing outright is NOT a reason to make the whole batch one image at a time (the user, 2026-11-07:
  // "I always see you creating one by one"). Stop and say why; the one-by-one route is only for the few scenes a
  // working agent dropped.
  if (agentProblem && !done.size) {
    throw new Error(`Flow's agent could not run this batch: ${agentProblem} Nothing was made one by one instead.`);
  }
  if (collectionProblem) {
    throw new Error(
      `${collectionProblem} The images are in Flow (collection "${collectionFor(job)}" if they were moved there): ` +
        `flow_download with collection "${collectionFor(job)}" fetches them as one ZIP without generating anything. ` +
        (files.length ? `Saved before it stopped: ${files.length} file(s) in ${s.output_dir}.` : "Nothing was saved yet."),
    );
  }

  // Anything the agent still has not delivered is generated one by one, which is slower but exact.
  const missing = scenes.map((_, i) => i).filter((i) => !done.has(i));
  const failed: number[] = [];
  const stillFails = Number(process.env.FLOW_MCP_SIMULATE_FAILED ?? 0); // test hook: pretend this scene failed for good
  // A scene made one by one keeps its references: the uploaded copies when there are some, else the original files.
  const refsFor = (i: number): string[] | undefined => {
    const refs = s.agent_refs ?? [];
    if (!refs.length) return undefined;
    const uses = s.agent_scene_refs?.[i];
    const picked = refs
      .map((r, k) => ({ r, k }))
      .filter(({ r }) => !uses || uses.some((u) => u.toLowerCase() === r.name.toLowerCase()))
      .slice(0, 3);
    return picked.length ? picked.map(({ r, k }) => (s.agent_ref_assets?.[k] ? `${ASSET_PREFIX}${s.agent_ref_assets[k]}` : r.image)) : undefined;
  };
  // One by one is only for the odd scene a working agent dropped. More than a few go back as "still failed", and
  // Retry asks the agent again for just those, in bulk.
  const MAX_ONE_BY_ONE = 3;
  if (missing.length > MAX_ONE_BY_ONE) {
    failed.push(...missing.map(numberOf));
    missing.length = 0;
  }
  for (const [n, i] of missing.entries()) {
    job.progress = `re-running scene ${numberOf(i)} one by one (${n + 1}/${missing.length})`;
    if (numberOf(i) === stillFails && !job.params.agent_numbers) {
      failed.push(numberOf(i));
      continue;
    }
    const single: Job = {
      ...job,
      files: [],
      params: {
        prompt: scenes[i],
        type: "image",
        max_credits: 0,
        reference_images: refsFor(i),
        aspect_ratio: s.aspect_ratio,
        download_quality: s.download_quality,
        output_dir: s.output_dir,
        file_stem: `scene-${String(numberOf(i)).padStart(2, "0")}`,
      },
    };
    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      if (attempt || n) await pause(page, 8000);
      try {
        files.push(...(await runGeneration(single)));
        ok = true;
      } catch {
        /* one more attempt, then give up on this scene */
      }
    }
    if (!ok) failed.push(numberOf(i));
  }
  job.failed_scenes = failed.length ? failed : undefined;
  step(job, "reading the credit balance");
  const left = await readCredits(page).catch(() => undefined);
  step(job, undefined);
  files.sort();
  job.note = [
    // What still needs doing first: the panel shows only the start of a long note.
    failed.length ? `still failed: scene ${failed.join(", ")} (use Retry)` : "",
    agentProblem ? `agent mode failed (${agentProblem}), so the images were made one by one` : "",
    agentTimedOut ? "the agent stalled and was stopped" : "",
    `${done.size} of ${scenes.length} scenes came from the agent`,
    s.agent_refs?.length ? `${s.agent_refs.length} reference image(s) attached` : "",
    agentRetries ? `${agentRetries} asked again` : "",
    failedTiles ? `${failedTiles} tile(s) failed in Flow` : "",
    missing.length > failed.length ? `${missing.length - failed.length} re-run one by one` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (!files.length) throw new Error("No image could be generated for any scene. Open the Flow tab to see what Flow reported.");

  if (balance !== undefined && left !== undefined) job.credits = balance - left;
  return files;
}

// A fresh Flow project, so a film can start from scratch without anyone clicking. Mapped live (2026-10-30): Flow's home
// page has one button "New project", which opens /project/<uuid>; on the project page the name is a text box whose
// accessible name is "Editable text" (it holds Flow's default name, e.g. "Oct 29 - 22:17").
export async function createProject(title?: string): Promise<{ id: string; url: string; title: string }> {
  const page = await getFlowPage();
  await page.goto(inEnglish("https://flow.google.com/"), { waitUntil: "domcontentloaded" });
  const button = page.getByRole("button", { name: /new project/i }).first();
  // Since 2026-12-15 the home page has tabs "Quick Flows" | "Projects", and "New project" sits on the Projects tab
  // (mapped 2026-12-16). Flow reopens the tab last used, so pick Projects when Quick Flows is showing.
  const projects = page.getByRole("tablist", { name: "Homepage sections" }).getByRole("tab", { name: "Projects", exact: true });
  await button.or(projects).first().waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined);
  if ((await projects.isVisible().catch(() => false)) && (await projects.getAttribute("aria-selected").catch(() => null)) !== "true") {
    await projects.click({ timeout: 5000 });
    await page.waitForTimeout(1000);
  }
  await button.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
    throw new Error("Flow's home page shows no \"New project\" button. Check the Flow window is signed in.");
  });
  await button.click();
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { timeout: 30_000 }).catch(() => {
    throw new Error("Pressed \"New project\" but Flow did not open a project within 30 s.");
  });
  const id = page.url().match(/\/project\/([0-9a-f-]{36})/)![1];
  const name = page.getByRole("textbox", { name: "Editable text" }).first();
  await name.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
  if (title?.trim()) {
    await name.fill(title.trim()).catch(() => undefined);
    await name.press("Enter").catch(() => undefined);
    await page.waitForTimeout(1200);
  }
  const shown = (await name.inputValue().catch(() => "")) || title || "";
  return { id, url: `https://flow.google.com/project/${id}`, title: shown };
}
