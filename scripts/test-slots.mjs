// Tile attribution check for parallel generations, against a stand-in of Flow's grid in a throwaway headless Chrome
// (never the Flow profile, never CDP 9333). Run after `npm run build`:  node scripts/test-slots.mjs
import { chromium } from "playwright-core";
const { chromeExecutable } = await import("../dist/chrome.js");
const { slotInternals: S } = await import("../dist/flow.js");
const assert = (ok, msg) => {
  if (!ok) throw new Error("FAIL: " + msg);
  console.log("ok  " + msg);
};

const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
const page = await browser.newPage();
await page.setContent(`<div class="page-container" style="height:600px;overflow:auto"><div id="grid"></div></div>
<script>
  let n = 0;
  // Builds a tile the way Flow's DOM looks (mapped from the live grid 2026-12-15): aria-label = title, images carry
  // data-media-id, finished videos only a thumbnail, renders show "NN%", failures a flow-error-tile with Retry.
  window.tile = (o) => {
    const t = document.createElement("flow-grid-tile-container");
    t.style.cssText = "display:block;height:120px";
    if (o.label !== undefined) t.setAttribute("aria-label", o.label);
    t.id = "t" + ++n;
    window.paint(t, o);
    document.getElementById("grid").prepend(t);
    return t.id;
  };
  window.paint = (t, o) => {
    if (o.label !== undefined) t.setAttribute("aria-label", o.label);
    if (o.error) t.innerHTML = '<flow-image-tile><flow-error-tile><div class="error-title">Failed</div><div class="error-message-text">' + o.error + '</div><button>Retry</button></flow-error-tile></flow-image-tile>';
    else if (o.kind === "video") t.innerHTML = '<flow-video-tile>' + (o.done ? '<img alt="Generated video thumbnail" src="https://flow.google.com/asb/x' + n + '">' : "") + (o.pct ? "<span>" + o.pct + "</span>" : "") + "</flow-video-tile>";
    else t.innerHTML = '<flow-image-tile>' + (o.media ? '<img data-media-id="' + o.media + '" src="https://flow.google.com/asb/i">' : "") + (o.pct ? "<span>" + o.pct + "</span>" : "") + "</flow-image-tile>";
    const retry = t.querySelector("button");
    if (retry) retry.onclick = () => { t.remove(); window.tile({ kind: o.retryKind || "image", pct: "0%" }); };
  };
  window.set = (id, o) => window.paint(document.getElementById(id), o);
</script>`);
const tile = (o) => page.evaluate((o) => window.tile(o), o);
const set = (id, o) => page.evaluate(([id, o]) => window.set(id, o), [id, o]);
const view = async () => {
  const v = await S.slotView(page);
  return v && new Map([...v].map(([slot, t]) => [slot.name, t]));
};

// The grid before the wave: an old failure (no title, no id) sits on top of finished work.
await tile({ kind: "image", media: "old-img-2" });
await tile({ kind: "video", label: "Old clip", done: true });
await tile({ kind: "image", label: "Old still", media: "old-img-1" });
await tile({ label: "", error: "Sorry, this image failed to generate." });

// What composeAndStart does at the start of a wave.
const ids = await page.evaluate(() => [...document.querySelectorAll("flow-grid-tile-container")].map((t) => {
  const m = t.querySelector("img[data-media-id]");
  return m ? m.getAttribute("data-media-id") : t.getAttribute("aria-label") ? "title:" + t.getAttribute("aria-label") : undefined;
}).filter(Boolean));
S.wave.anchor = ids;
S.wave.idless = 0;
S.wave.slots = [];
S.wave.idless = (await S.readWave(page)).tiles.length;
assert(S.wave.idless === 1, "the old id-less failed tile is counted at the start of a wave");
const slot = (name) => {
  const s = { job: { id: name }, settled: false, name };
  S.wave.slots.push(s);
  return s;
};

// Job A: a video, titled with its prompt and no thumbnail at first.
const a = await tile({ kind: "video", label: "A cat walks along a fence at dawn, slow push-in" });
slot("A");
// Job B uploads a reference (fm-...), then makes two images.
await tile({ kind: "image", label: "fm-bbbb-ref1.png", media: "upload-1" });
const b1 = await tile({ kind: "image", pct: "3%" });
slot("B1");
const b2 = await tile({ kind: "image", pct: "5%" });
slot("B2");
// Job C: another video, which Flow gives the same short title as A once both are rendering.
const c = await tile({ kind: "video", label: "Cat on a fence", pct: "1%" });
slot("C");
await set(a, { kind: "video", label: "Cat on a fence", pct: "40%" });

let v = await view();
assert(v && v.size === 4, "four slots map onto the four new generation tiles (upload skipped)");
assert(v.get("A").busy && v.get("C").busy && v.get("B1").busy, "rendering tiles read as busy");
assert(v.get("A").index > v.get("C").index, "A is below C although both are titled 'Cat on a fence'");

// B1 fails, A finishes, B2 finishes.
await set(b1, { error: "Sorry, this image failed to generate." });
await set(a, { kind: "video", label: "Cat on a fence", done: true });
await set(b2, { kind: "image", media: "img-b2" });
v = await view();
assert(v.get("A").id === "title:Cat on a fence" && !v.get("A").busy, "A is finished and found by position, not by its shared title");
assert(v.get("B1").error && /failed to generate/.test(v.get("B1").reason), "B1 reads as a failure with Flow's reason");
assert(v.get("B2").id === "img-b2", "B2 is finished with its media id");
assert(v.get("C").busy, "C (same title as A) is still rendering");

// Flow's Retry on B1: the error tile goes, a new render appears at the top, the slot moves with it.
const B1 = S.wave.slots.find((s) => s.name === "B1");
assert(await S.retrySlot(page, B1, v.get("B1")), "Retry pressed on B1's own failed tile");
assert(S.wave.slots.at(-1) === B1, "B1 is now the newest slot");
v = await view();
assert(v && v.get("B1").index === 0 && v.get("B1").busy, "B1 maps to the fresh render at the top");
assert(v.get("A").id === "title:Cat on a fence" && v.get("B2").id === "img-b2" && v.get("C").busy, "the other slots still map to their own tiles after the retry");

// A tile nobody queued (someone pressed Start generation by hand) makes the count wrong: the jobs wait, never guess.
const foreign = await tile({ kind: "image", pct: "1%" });
assert((await view()) === undefined, "an unexpected tile makes the grid unreadable instead of mis-assigning");
await page.evaluate((id) => document.getElementById(id).remove(), foreign);
assert((await view()) !== undefined, "and reads again once the count adds up");

// A scrolled grid is put back to the top before reading.
await page.evaluate(() => (document.querySelector(".page-container").scrollTop = 300));
assert((await view()) !== undefined, "a grid scrolled away from the top is scrolled back and read");

// Take selection: a job's takes are interchangeable, and a failed take must never be picked for download.
{
  const j = { id: "J" };
  const s1 = { job: j, settled: false }, s2 = { job: j, settled: false };
  const good = { index: 0, id: "img-1", label: "x", kind: "image", busy: false, error: false, reason: "" };
  const bad = { index: 1, label: "", kind: "image", busy: false, error: true, reason: "failed" };
  const good2 = { ...good, index: 1, id: "img-2" };
  let taken = new Set();
  assert(S.pickTake(new Map([[s1, good], [s2, bad]]), [s1, s2], s1, "image", taken) === good, "a slot's own finished take is picked");
  assert(S.pickTake(new Map([[s1, bad], [s2, good]]), [s1, s2], s1, "image", taken) === good, "when the takes swapped places, the slot falls back to its job's finished take, not the failed one");
  taken.add("img-1");
  assert(S.pickTake(new Map([[s1, good], [s2, good2]]), [s1, s2], s1, "image", taken) === good2, "a take already downloaded is not picked twice");
  assert(S.pickTake(new Map([[s1, good], [s2, bad]]), [s1, s2], s2, "image", taken) === undefined, "no finished take left: nothing is picked (the fallback looks it up by id)");
  assert(S.pickTake(undefined, [s1], s1, "image", new Set()) === undefined, "an unreadable grid picks nothing");
  assert(S.pickTake(new Map([[s1, { ...good, kind: "video" }]]), [s1], s1, "image", new Set()) === undefined, "a tile of the wrong kind is never picked");
}

// Tile menus, against a stand-in of Flow's: the hover toolbar's More options shows only while the pointer is over the
// tile, and the menu shows up LATE (1.5 s), the way it did with clips rendering. The old isVisible({ timeout }) check
// answered at once and called this "did not open".
await page.evaluate(() => {
  document.getElementById("grid").innerHTML = "";
  window.menuDelay = 1500;
  window.mk = (id, label, opts = {}) => {
    const t = document.createElement("flow-grid-tile-container");
    t.id = id;
    t.setAttribute("aria-label", label);
    t.style.cssText = "display:block;height:200px;width:300px;position:relative";
    t.innerHTML = opts.error
      ? '<flow-image-tile><flow-error-tile>Failed</flow-error-tile></flow-image-tile>'
      : '<flow-image-tile><img data-media-id="' + id + '" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></flow-image-tile><button aria-label="More options" style="display:none">more_vert</button>';
    const more = t.querySelector("button");
    t.addEventListener("mouseenter", () => more && (more.style.display = "block"));
    t.addEventListener("mouseleave", () => more && (more.style.display = "none"));
    const open = () => setTimeout(() => {
      document.querySelectorAll("[role=menu]").forEach((m) => m.remove());
      const m = document.createElement("div");
      m.setAttribute("role", "menu");
      for (const name of opts.items || ["Favorite", "Rename", "Download", "Move to trash"]) {
        const i = document.createElement("div");
        i.setAttribute("role", "menuitem");
        i.textContent = name;
        i.tabIndex = 0;
        if (name === "Rename") i.onclick = () => {
          m.remove();
          const input = document.createElement("input");
          input.value = t.getAttribute("aria-label");
          t.append(input);
          input.focus();
          input.onkeydown = (e) => { if (e.key === "Enter") { t.setAttribute("aria-label", input.value); input.remove(); } };
        };
        m.append(i);
      }
      document.body.append(m);
    }, window.menuDelay);
    more?.addEventListener("click", open);
    document.getElementById("grid").append(t);
  };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.querySelectorAll("[role=menu]").forEach((m) => m.remove()); });
  mk("m1", "Sleeping woman touching pregnant…");
  mk("m2", "fm-56d833e166f6.jpeg", { items: ["Delete"] });
  mk("m3", "", { error: true });
});
const t1 = page.locator("#m1");
const old = await (async () => {
  await t1.hover();
  await t1.getByRole("button", { name: "More options" }).click();
  return page.getByRole("menuitem", { name: "Download", exact: true }).isVisible({ timeout: 8000 });
})();
assert(old === false, "reproduced: the old check gives up on a menu that opens 1.5 s late");
await page.keyboard.press("Escape");
await page.waitForTimeout(1700);
await page.keyboard.press("Escape");
const item = await S.openTileMenu(page, t1, "Download");
assert(await item.isVisible(), "openTileMenu waits for the late menu and returns its Download item");
await page.keyboard.press("Escape");
assert(await S.renameTile(page, t1, "Xmas-insert-scene-03"), "renameTile renames through the late menu and confirms the new title is in the grid");
assert((await t1.getAttribute("aria-label")) === "Xmas-insert-scene-03", "the tile carries the new title");
const err1 = await S.openTileMenu(page, page.locator("#m2"), "Download").then(() => "", (e) => e.message);
assert(/has no Download item\. It offered: Delete/.test(err1), "a menu without Download says what it offered: " + err1);
const err2 = await S.openTileMenu(page, page.locator("#m3"), "Download").then(() => "", (e) => e.message);
assert(/failed in Flow/.test(err2), "a failed take is named as such, not as a menu that did not open");
await page.evaluate(() => (window.menuDelay = 60_000));
const t0 = Date.now();
const err3 = await S.openTileMenu(page, page.locator("#m1"), "Download").then(() => "", (e) => e.message);
assert(/did not open \(tried 3 times\)/.test(err3), `a menu that never opens is tried 3 times, then reported (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
assert(await S.scrollUntil(page, page.locator("#m3")), "scrollUntil finds a mounted tile");

await browser.close();
console.log("all slot checks passed");
