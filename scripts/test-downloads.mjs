// Which new files count as ours. Scratch home only, no browser. Run after `npm run build`: node scripts/test-downloads.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
const home = mkdtempSync(join(tmpdir(), "flow-dl-test-"));
process.env.HOME = process.env.USERPROFILE = home;
process.env.FLOW_MCP_HOME = join(home, ".flow-mcp");
const { downloadInternals: D } = await import("../dist/flow.js");
if (!D.SYSTEM_DOWNLOADS.startsWith(home)) throw new Error("refusing to run against the real Downloads folder");
for (const d of [D.DOWNLOAD_DIR, D.SYSTEM_DOWNLOADS]) mkdirSync(d, { recursive: true });
const page = { waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)) };
async function check(dir, name, ours) {
  const before = D.downloadsNow();
  const path = join(dir, name);
  writeFileSync(path, "bytes");
  const got = await D.waitForDownloadedFile(page, before, 2500).then((p) => basename(p), () => undefined);
  if ((got === name) !== ours) throw new Error(`FAIL: ${name} -> ${got ?? "not taken"}`);
  console.log(`ok  ${ours ? "takes" : "leaves"}  ${basename(dir)}/${name}`);
  rmSync(path);
}
try {
  const user = D.SYSTEM_DOWNLOADS;
  for (const n of ["video.mp4", "video(1).mp4", "Куда Текут Токены.mp4", "invoice.zip", "photo.jpg"]) await check(user, n, false);
  for (const n of ["Woman_shaking_bottle_482f1b8d.mp4", "Elf_at_window_a1b2c3d4 (1).jpeg"]) await check(user, n, true);
  await check(D.DOWNLOAD_DIR, "45321aff-3169-43d2-9257-22547c3efcf8", true);
  console.log("all download checks passed");
} finally {
  rmSync(home, { recursive: true, force: true });
}
