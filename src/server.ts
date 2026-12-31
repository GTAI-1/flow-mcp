import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CACHE_DIR as CAPTIONS_DIR } from "./captions.js";
import { HOME_DIR } from "./chrome.js";
import { OUTPUT_ROOT, shapes, type Core } from "./core.js";

export const PORT = Number(process.env.FLOW_MCP_PORT ?? 8787);
export const TOKEN_FILE = join(HOME_DIR, "token");
const UPLOAD_DIR = join(HOME_DIR, "uploads");
const STUDIO_HTML = fileURLToPath(new URL("../studio/index.html", import.meta.url));
const MAX_UPLOAD = 1024 * 1024 * 1024; // what Flow itself takes for a video

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".gif": "image/gif",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
};

const json = (res: ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        fail(new Error("Body too large."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

// Straight to disk: a phone video can be hundreds of megabytes, and this process may be Claude's own connector.
async function saveBody(req: IncomingMessage, path: string, limit: number): Promise<void> {
  let size = 0;
  const counted = async function* () {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) throw new Error(`That file is larger than ${Math.round(limit / 1024 ** 3)} GB.`);
      yield chunk as Buffer;
    }
  };
  try {
    await pipeline(counted, createWriteStream(path));
  } catch (err) {
    rmSync(path, { force: true });
    throw err;
  }
}

const inside = (file: string, dir: string) => resolve(file).startsWith(resolve(dir) + sep);

// The part of a file a Range header asks for: undefined = no usable range (send it all), null = a range the file cannot
// satisfy (416). "bytes=500-100" used to be passed straight to the file stream, and the error ended the whole process.
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return undefined;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])); // "-500" = the last 500 bytes
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

function sendMedia(req: IncomingMessage, res: ServerResponse, file: string) {
  const allowed = inside(file, OUTPUT_ROOT) || inside(file, UPLOAD_DIR) || inside(file, CAPTIONS_DIR);
  const info = allowed ? statSync(file, { throwIfNoEntry: false }) : undefined;
  if (!info?.isFile()) return json(res, 404, { error: "Not found." });
  const { size } = info;
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = byteRange(req.headers.range, size);
  if (range === null) return void res.writeHead(416, { "content-range": `bytes */${size}` }).end();
  if (range) res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": range.end - range.start + 1 });
  else res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
  // A file that vanishes or cannot be read ends this one answer, not the server.
  createReadStream(file, range ?? {}).on("error", () => res.destroy()).pipe(res);
}

// Every method the JSON API answers, with the shape its arguments are checked against. It is built from `shapes`,
// so a new Core method becomes reachable only once it has one. Reading the name straight off the core object
// instead (`core[whatever matched \w+]`) also reached everything Object.prototype lends it - constructor, valueOf,
// toString - none of which was ever meant to be callable over HTTP.
const API = new Map<string, z.ZodRawShape>(Object.entries(shapes as Record<string, z.ZodRawShape>));

export type ServerRole = "owner" | "client" | "none";

// Serves the Studio panel and a JSON API on localhost. Returns "client" when another flow-mcp process already
// owns the port (that process owns the Flow tab and the queue), "none" when the port is taken by something else.
export async function startServer(core: Core): Promise<ServerRole> {
  mkdirSync(UPLOAD_DIR, { recursive: true });
  const token = randomBytes(24).toString("hex");
  const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

  const server = createServer(async (req, res) => {
    try {
      // The Host check blocks DNS-rebinding; the token blocks other local pages from driving the queue.
      if (!allowedHosts.has(req.headers.host ?? "")) return json(res, 403, { error: "Bad host." });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (req.method === "GET" && url.pathname === "/api/health") return json(res, 200, { name: "flow-mcp" });
      if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
      if (req.method === "GET" && url.pathname === "/") {
        // The panel carries the token and its buttons spend credits and move files, so no other page may frame it:
        // a site the user visits could otherwise put an invisible iframe of it under its own buttons and have the
        // clicks land here. frame-ancestors is the modern rule, X-Frame-Options the one older browsers read; neither
        // restricts anything else, so the panel's own inline scripts and styles keep working.
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "frame-ancestors 'none'",
          "x-frame-options": "DENY",
        });
        return res.end(readFileSync(STUDIO_HTML, "utf8").replace("__FLOW_TOKEN__", token));
      }

      const given = req.headers["x-flow-token"] ?? url.searchParams.get("token");
      if (given !== token) return json(res, 401, { error: "Missing or wrong token." });

      if (req.method === "GET" && url.pathname === "/media") return sendMedia(req, res, url.searchParams.get("path") ?? "");

      if (req.method === "POST" && url.pathname === "/api/upload") {
        const name = basename(url.searchParams.get("name") ?? "upload").replace(/[^\w.-]+/g, "_");
        const path = join(UPLOAD_DIR, `${randomBytes(4).toString("hex")}-${name}`);
        await saveBody(req, path, MAX_UPLOAD);
        return json(res, 200, { path });
      }

      const method = url.pathname.match(/^\/api\/(\w+)$/)?.[1];
      const shape = method ? API.get(method) : undefined;
      if (req.method === "POST" && method && shape && typeof core[method as keyof Core] === "function") {
        const raw = (await readBody(req, 1024 * 1024)).toString() || "{}";
        const args = z.object(shape).parse(JSON.parse(raw));
        return json(res, 200, await (core[method as keyof Core] as (a: unknown) => Promise<unknown>)(args));
      }
      json(res, 404, { error: "Not found." });
    } catch (err) {
      if (res.headersSent) return void res.destroy();
      const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : err instanceof Error ? err.message : String(err);
      json(res, 400, { error: message });
    }
  });

  const listening = await new Promise<boolean>((ok) => {
    server.once("error", () => ok(false));
    server.listen(PORT, "127.0.0.1", () => ok(true));
  });
  if (listening) {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
    return "owner";
  }
  // The port is taken. Who has it matters enormously: becoming a second LOCAL core means two processes drive the same
  // Flow tab with separate queues, which is how a shot got generated and charged twice while flow_status reported an
  // empty queue (2026-09-20). Claude Desktop starts several of these at once and the owner is often still booting, or
  // busy inside a Playwright call, so one 2 s health check timing out proves nothing.
  for (let attempt = 0; attempt < 8; attempt++) {
    const other = (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
      (r) => r.json(),
      () => null,
    )) as { name?: string } | null;
    if (other?.name === "flow-mcp") return "client";
    // A valid answer from something that is NOT us means the port belongs to an unrelated program, and driving Flow
    // locally is safe.
    if (other) return "none";
    await new Promise((r) => setTimeout(r, 1500));
  }
  // Never confirmed, but something holds the port and it is most likely a busy sibling. Defer to it: a client whose
  // calls fail loudly is far better than a second process silently spending the user's credits.
  return "client";
}
