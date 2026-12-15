// Upload reuse check against a stand-in of Flow's upload menu, grid and asset picker, in a throwaway headless Chrome
// (never the Flow profile). Uses a scratch FLOW_MCP_HOME. Run after `npm run build`:  node scripts/test-uploads.mjs
import { chromium } from "playwright-core";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const scratch = mkdtempSync(join(tmpdir(), "flow-uploads-test-"));
process.env.FLOW_MCP_HOME = join(scratch, "home");
const { chromeExecutable } = await import("../dist/chrome.js");
const { uploadInternals: U, uploadTitle } = await import("../dist/flow.js");
const assert = (ok, msg) => {
  if (!ok) throw new Error("FAIL: " + msg);
  console.log("ok  " + msg);
};

// Two small "images" and a copy of the first one somewhere else.
const elf = join(scratch, "elf.png");
writeFileSync(elf, Buffer.from("89504e470d0a1a0a" + "00".repeat(64) + "01", "hex"));
const elfCopy = join(scratch, "copied-elsewhere.PNG");
copyFileSync(elf, elfCopy);
const room = join(scratch, "room.png");
writeFileSync(room, Buffer.from("89504e470d0a1a0a" + "00".repeat(64) + "02", "hex"));
assert(uploadTitle(elf).title === uploadTitle(elfCopy).title, "the same bytes get the same title wherever the file lives");
assert(uploadTitle(elf).title !== uploadTitle(room).title && /^fm-[0-9a-f]{12}\.png$/.test(uploadTitle(elf).title), "titles are fm-<12 hex>.<ext>");
assert(/^fm-[0-9a-f]{12}-elf-girl\.png$/.test(uploadTitle(elf, "Elf girl").title), "agent references keep a readable label");

const STAND_IN = `<div class="page-container" style="height:500px;overflow:auto"><div id="grid"></div></div>
<button aria-label="Add media menu" onclick="menu.hidden=false">+</button>
<div role="menu" id="menu" hidden><div role="menuitem" onclick="menu.hidden=true;picker.click()">Upload</div></div>
<input type="file" id="picker" hidden>
<button onclick="openList()">Start</button>
<button aria-label="Add ingredients to the prompt box" onclick="openList()">+</button>
<div role="listbox" aria-label="Asset list" id="list" hidden></div>
<script>
  window.uploads = []; window.attached = [];
  const titles = [];
  picker.onchange = () => { const f = picker.files[0]; uploads.push(f.name); add(f.name); picker.value = ""; };
  function add(name) {
    titles.unshift(name);
    const t = document.createElement("flow-grid-tile-container");
    t.setAttribute("aria-label", name);
    t.innerHTML = '<img data-media-id="m' + titles.length + '">';
    grid.prepend(t);
  }
  window.remove = (name) => { titles.splice(titles.indexOf(name), 1); grid.querySelector('[aria-label="' + name + '"]').remove(); };
  window.openList = () => {
    list.innerHTML = "";
    for (const n of titles) {
      const o = document.createElement("div");
      o.setAttribute("role", "option");
      o.textContent = n + " Image";
      o.onclick = () => { attached.push(n); list.hidden = true; };
      list.append(o);
    }
    list.hidden = false;
  };
  addEventListener("keydown", (e) => { if (e.key === "Escape") { list.hidden = true; menu.hidden = true; } });
</script>`;

const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
const page = await browser.newPage();
await page.route("https://flow.google.com/project/**", (r) => r.fulfill({ contentType: "text/html", body: STAND_IN }));
const P1 = "https://flow.google.com/project/11111111-1111-1111-1111-111111111111";
const P2 = "https://flow.google.com/project/22222222-2222-2222-2222-222222222222";
await page.goto(P1);
const state = () => page.evaluate(() => ({ uploads: [...uploads], attached: [...attached] }));
const job = () => ({ id: "j", params: {}, note: undefined });
const start = page.getByRole("button", { name: "Start", exact: true });
const ingredients = page.getByRole("button", { name: "Add ingredients to the prompt box" });
const elfTitle = uploadTitle(elf).title;

const j1 = job();
await U.attachFile(page, j1, elf, start);
let s = await state();
assert(s.uploads.length === 1 && s.uploads[0] === elfTitle && s.attached.at(-1) === elfTitle, "first use uploads once, under the content title, and attaches it");
assert(JSON.parse(readFileSync(U.UPLOADS_FILE, "utf8"))["11111111-1111-1111-1111-111111111111"], "the upload is remembered for this project");

const j2 = job();
await U.attachFile(page, j2, elfCopy, ingredients);
s = await state();
assert(s.uploads.length === 1 && s.attached.at(-1) === elfTitle && /reused/.test(j2.note), "a later job (as a reference, from another path) reuses it with no upload");

rmSync(U.UPLOADS_FILE);
await U.attachFile(page, job(), elf, start);
s = await state();
assert(s.uploads.length === 1 && s.attached.at(-1) === elfTitle, "with the memory file lost, the title in the grid is still found and reused");

await U.attachFile(page, job(), room, start);
s = await state();
assert(s.uploads.length === 2 && s.attached.at(-1) === uploadTitle(room).title, "a different file is uploaded");

// Someone deletes the elf from the project: the remembered title no longer attaches, so it is uploaded again.
await page.evaluate((n) => window.remove(n), elfTitle);
const t0 = Date.now();
await U.attachFile(page, job(), elf, start);
s = await state();
assert(s.uploads.length === 3 && s.uploads[2] === elfTitle && s.attached.at(-1) === elfTitle, `a deleted asset is uploaded again and attached (${Math.round((Date.now() - t0) / 1000)} s)`);
assert(await page.getByRole("listbox", { name: "Asset list" }).isHidden(), "the picker is closed after the failed reuse");

// Agent references: uploaded once, reused by title, re-uploaded when gone.
const a1 = await U.ensureUploaded(page, job(), elf, "Elf girl");
const a2 = await U.ensureUploaded(page, job(), elfCopy, "Elf girl");
s = await state();
assert(a1 === a2 && /-elf-girl\.png$/.test(a1) && s.uploads.filter((u) => u === a1).length === 1, "an agent reference is uploaded once and reused");
await page.evaluate((n) => window.remove(n), a1);
await U.ensureUploaded(page, job(), elf, "Elf girl");
s = await state();
assert(s.uploads.filter((u) => u === a1).length === 2, "a remembered agent reference that is gone from the grid is uploaded again");

// Another project knows nothing of these.
await page.goto(P2);
await U.attachFile(page, job(), elf, start);
s = await state();
assert(s.uploads.length === 1 && s.uploads[0] === elfTitle, "a different project gets its own upload");

await browser.close();
rmSync(scratch, { recursive: true, force: true });
console.log("all upload checks passed");
