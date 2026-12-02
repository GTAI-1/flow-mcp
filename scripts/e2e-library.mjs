// Manual end-to-end check of the library tools, one by one, on the project open in the Flow window.
//   node scripts/e2e-library.mjs
// It spends no credits. It uploads one small PNG under a throwaway name, lists it, renames it, puts it in a throwaway
// folder, takes it out, downloads it and compares the sha256 with the original, then moves it to Flow's Trash (where
// Flow can restore it). The throwaway FOLDER stays: Flow offers no way to delete an empty collection from its menus, so
// remove it by hand if you like.
//
// Stop the Studio panel first, and do not run it while a generation is going: two programs driving one Chrome break downloads.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// A 96x64 PNG with a gradient, built here so the script needs nothing installed.
function makePng() {
  const w = 96, h = 64, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * (w * 3 + 1) + 1 + x * 3;
    raw[i] = (x * 255) / w; raw[i + 1] = (y * 255) / h; raw[i + 2] = ((x + y) * 255) / (w + h);
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const stamp = Date.now().toString(36);
const NAME = `zz-e2e-${stamp}`, RENAMED = `${NAME}-renamed`, FOLDER = `zz-e2e-folder-${stamp}`;
const png = makePng();
const file = join(mkdtempSync(join(tmpdir(), "flow-e2e-")), "test.png");
writeFileSync(file, png);
const sha = (b) => createHash("sha256").update(b).digest("hex");

const client = new Client({ name: "e2e-library", version: "0" });
await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: process.env }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const data = JSON.parse(r.content[0].text);
  if (r.isError) throw new Error(data.error);
  if (data.still_working) throw new Error(`${name} is slow; wait for task ${data.task_id} with flow_wait and run again.`);
  return data;
};
let failed = 0;
const step = async (label, fn) => {
  const t0 = Date.now();
  try {
    const out = await fn();
    console.log(`ok   ${label} (${Math.round((Date.now() - t0) / 1000)}s)${out ? " " + out : ""}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${label}: ${err.message}`);
  }
};

console.log(`original sha256 ${sha(png)}`);
await step("flow_upload", async () => { const r = await call("flow_upload", { name: NAME, path: file }); if (r.sha256 !== sha(png)) throw new Error("sha256 differs"); return `${r.width}x${r.height}`; });
await step("flow_upload again refuses the taken name", async () => { try { await call("flow_upload", { name: NAME, path: file }); } catch { return; } throw new Error("it uploaded twice"); });
await step("flow_assets finds it", async () => { const r = await call("flow_assets", { text: NAME }); if (r.length !== 1) throw new Error(`found ${r.length}`); return `folder="${r[0].folder}"`; });
await step("flow_rename", async () => { await call("flow_rename", { title: NAME, new_title: RENAMED }); });
await step("flow_create_folder", async () => { const r = await call("flow_create_folder", { name: FOLDER }); return r.created ? "created" : "existed"; });
await step("flow_move into the folder", async () => { const r = await call("flow_move", { titles: [RENAMED], folder: FOLDER }); if (r.moved.length !== 1) throw new Error(JSON.stringify(r)); });
await step("flow_assets sees it inside the folder", async () => { const r = await call("flow_assets", { folder: FOLDER }); if (!r.some((a) => a.name === RENAMED)) throw new Error("not listed there"); });
await step("flow_list_folders counts it", async () => { const r = await call("flow_list_folders"); const f = r.find((x) => x.name === FOLDER); if (!f || f.total !== 1) throw new Error(JSON.stringify(f)); });
await step("flow_download from inside the folder: same sha256 as the original", async () => {
  const r = await call("flow_download", { project: "e2e-library", assets: [RENAMED], exact: true });
  const got = readFileSync(r.files[0]);
  if (sha(got) !== sha(png)) throw new Error(`downloaded ${sha(got)} (${got.length} bytes)`);
  return r.files[0];
});
await step("flow_move back to All media", async () => { const r = await call("flow_move", { titles: [RENAMED], folder: "" }); if (r.moved.length !== 1) throw new Error(JSON.stringify(r)); });
await step("flow_delete dry run lists it and deletes nothing", async () => { const r = await call("flow_delete", { titles: [RENAMED] }); if (!r.dry_run || r.trashed.length) throw new Error(JSON.stringify(r)); });
await step("flow_delete moves it to Flow's Trash", async () => { const r = await call("flow_delete", { titles: [RENAMED], dry_run: false }); if (r.trashed.length !== 1) throw new Error(JSON.stringify(r)); });
await step("flow_assets no longer lists it", async () => { const r = await call("flow_assets", { text: NAME }); if (r.length) throw new Error("still listed"); });

await client.close();
console.log(failed ? `${failed} step(s) failed` : `all steps passed. The empty folder "${FOLDER}" is still in the project: delete it by hand if you like.`);
process.exit(failed ? 1 : 0);
