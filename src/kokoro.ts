// Kokoro: a free voice that runs on this computer (Kokoro-82M, Apache 2.0, through kokoro-js). No key, no quota, no
// length limit, same on a Mac and a PC. Nothing of it comes with `npm install`: the first line spoken installs the
// engine into ~/.flow-mcp and downloads the model (326 MB) into ~/.flow-mcp/models/kokoro; every take after that starts
// in well under a second.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HOME_DIR } from "./browser.js";

const run = promisify(execFile);
const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";
const FFPROBE = process.env.FLOW_MCP_FFPROBE ?? "ffprobe";
const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
const CACHE = join(HOME_DIR, "models", "kokoro");
const WORKER = join(dirname(fileURLToPath(import.meta.url)), "kokoro-worker.js");

// The engine (kokoro-js and the ONNX runtime under it, ~460 MB unpacked) was nearly all of an install's size, and most
// people never narrate, so it is installed on first use, pinned to the versions tested here. An install that still has
// it in its own node_modules (from before 2026-12-14) keeps using that copy.
const ENGINE_DEPS = { "kokoro-js": "1.2.1", "@huggingface/transformers": "3.8.1" };
const ENGINE = join(HOME_DIR, `kokoro-engine-${ENGINE_DEPS["kokoro-js"]}`);
const ENGINE_MB = 170;

// Model plus engine download, for "the first take downloads N MB".
export const KOKORO_MB = 326 + ENGINE_MB;
export const KOKORO_DEFAULT_VOICE = "am_michael";

// Kokoro's English voices, best first by the model card's own grades. The letter in the id is the accent
// (a American, b British) and the second the speaker (f female, m male).
const GRADED: [string, string, string][] = [
  ["af_heart", "Heart", "A"], ["af_bella", "Bella", "A-"], ["af_nicole", "Nicole", "B-"], ["bf_emma", "Emma", "B-"],
  ["am_michael", "Michael", "C+"], ["am_fenrir", "Fenrir", "C+"], ["am_puck", "Puck", "C+"], ["af_aoede", "Aoede", "C+"],
  ["af_kore", "Kore", "C+"], ["af_sarah", "Sarah", "C+"], ["bm_george", "George", "C"], ["bm_fable", "Fable", "C"],
  ["bf_isabella", "Isabella", "C"], ["af_alloy", "Alloy", "C"], ["af_nova", "Nova", "C"], ["af_sky", "Sky", "C-"],
  ["bm_lewis", "Lewis", "D+"], ["am_echo", "Echo", "D"], ["am_eric", "Eric", "D"], ["am_liam", "Liam", "D"],
  ["am_onyx", "Onyx", "D"], ["bm_daniel", "Daniel", "D"], ["bf_alice", "Alice", "D"], ["bf_lily", "Lily", "D"],
  ["af_jessica", "Jessica", "D"], ["af_river", "River", "D"], ["am_santa", "Santa", "D-"], ["am_adam", "Adam", "F+"],
];
export const KOKORO_VOICES = GRADED.map(([name, label, grade]) => ({
  name,
  label,
  description: `${name[0] === "b" ? "British" : "American"}, ${name[1] === "m" ? "male" : "female"} · grade ${grade}`,
}));

function bundled(): boolean {
  try {
    import.meta.resolve("kokoro-js");
    return true;
  } catch {
    return false;
  }
}
const engineReady = () => bundled() || existsSync(join(ENGINE, "load.mjs"));
export const kokoroReady = () => engineReady() && existsSync(join(CACHE, MODEL, "onnx", "model.onnx"));

// npm ships beside node (bin/../lib/node_modules/npm on a Mac or Linux, node_modules\npm on Windows); when the server was
// started through npm itself its own path is in npm_execpath.
function npmCli(): string {
  const here = dirname(process.execPath);
  const found = [process.env.npm_execpath, join(here, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), join(here, "node_modules", "npm", "bin", "npm-cli.js")].find(
    (p) => p && /npm-cli\.js$/.test(p) && existsSync(p),
  );
  if (!found) throw new Error(`Kokoro needs npm to install its engine the first time, and none was found beside ${process.execPath}.`);
  return found;
}

async function installEngine(): Promise<void> {
  if (engineReady()) return;
  // Installed in a folder of its own and moved into place at the end, so a failed or interrupted install never looks
  // finished, and two processes installing at once (the panel and an assistant) cannot mix their files.
  const work = `${ENGINE}.part-${process.pid}`;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "flow-mcp-kokoro-engine", private: true, type: "module", dependencies: ENGINE_DEPS }, null, 2));
  try {
    // npm_* settings inherited from `npm run studio` (local_prefix among them) would point this install at the
    // project folder instead of its own; the node running us goes first on PATH for the packages' install scripts.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = dirname(process.execPath) + delimiter + (env[pathKey] ?? "");
    await run(process.execPath, [npmCli(), "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: work,
      env,
      timeout: 20 * 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    // Written last: its presence is what marks the engine as installed.
    writeFileSync(join(work, "load.mjs"), 'export { KokoroTTS, TextSplitterStream } from "kokoro-js";\nexport { env } from "@huggingface/transformers";\n');
    try {
      renameSync(work, ENGINE);
    } catch (err) {
      if (!engineReady()) throw err;
    }
  } catch (err) {
    // npm's useful line is its first plain message; "code ...", stack lines and the log path say little.
    const e = err as Error & { stderr?: string };
    const lines = String(e.stderr || e.message).split("\n").map((l) => l.replace(/^npm (error|ERR!)\s*/, "").trim()).filter(Boolean);
    const detail = lines.find((l) => !/^(code|syscall|errno|path|at |A complete log)\b/.test(l)) ?? lines[0] ?? "no detail";
    throw new Error(`Kokoro needs its engine the first time (about ${ENGINE_MB} MB, installed once) and that failed: ${detail}. Check the internet connection and try again.`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// One take at a time: two first-time takes at once would download the model twice into the same folder.
let queue: Promise<unknown> = Promise.resolve();

export function speakWithKokoro(text: string, voice: string, target: string, speed = 1): Promise<{ output: string; duration: number }> {
  if (!KOKORO_VOICES.some((v) => v.name === voice))
    throw new Error(`Kokoro has no voice "${voice}". Pick one of: ${KOKORO_VOICES.map((v) => v.name).join(", ")}.`);
  const take = queue.then(async () => {
    const stem = target.replace(/\.\w+$/, "");
    const jobFile = stem + ".kokoro.json";
    const raw = stem + ".kokoro.wav";
    const firstTime = !kokoroReady();
    await installEngine();
    mkdirSync(CACHE, { recursive: true });
    const engine = bundled() ? "" : ENGINE;
    writeFileSync(jobFile, JSON.stringify({ text, voice, speed, out: raw, cache: CACHE, model: MODEL, engine }), "utf8");
    try {
      await run(process.execPath, [WORKER, jobFile], { timeout: firstTime ? 20 * 60_000 : 5 * 60_000, maxBuffer: 16 * 1024 * 1024 }).catch(
        (err: Error & { stderr?: string }) => {
          const detail = String(err.stderr || err.message).trim().split("\n").filter(Boolean).at(-1) ?? "no detail";
          throw new Error(
            firstTime
              ? `Kokoro needs its voice model the first time (326 MB, downloaded once) and that failed: ${detail}. Check the internet connection and try again.`
              : `Kokoro could not record this line: ${detail}`,
          );
        },
      );
      await run(FFMPEG, ["-y", "-i", raw, "-af", "highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000", "-ac", "2", target]);
    } finally {
      rmSync(jobFile, { force: true });
      rmSync(raw, { force: true });
    }
    const { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", target]);
    return { output: target, duration: Number(stdout.trim()) };
  });
  queue = take.catch(() => undefined);
  return take;
}
