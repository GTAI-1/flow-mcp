import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CACHE_DIR as CAPTIONS_DIR } from "./captions.js";
import { HOME_DIR } from "./chrome.js";
import { OUTPUT_ROOT, shapes, type Core } from "./core.js";

export const DEFAULT_PORT = 8787;
export const PORT = Number(process.env.FLOW_MCP_PORT ?? DEFAULT_PORT);
export const tokenFileForPort = (port = PORT): string => join(HOME_DIR, port === DEFAULT_PORT ? "token" : `token-${port}`);
export const TOKEN_FILE = tokenFileForPort();
const UPLOAD_DIR = join(HOME_DIR, "uploads");
const STUDIO_HTML = fileURLToPath(new URL("../studio/index.html", import.meta.url));
const MAX_UPLOAD = 200 * 1024 * 1024;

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

const inside = (file: string, dir: string) => resolve(file).startsWith(resolve(dir) + sep);

function sendMedia(req: IncomingMessage, res: ServerResponse, file: string) {
  if (!(inside(file, OUTPUT_ROOT) || inside(file, UPLOAD_DIR) || inside(file, CAPTIONS_DIR)) || !existsSync(file)) return json(res, 404, { error: "Not found." });
  const { size } = statSync(file);
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
  createReadStream(file).pipe(res);
}

export type ServerRole = "owner" | "client" | "none";

export interface StartedServer {
  role: ServerRole;
  port: number;
  close: () => Promise<void>;
}

export function readDiskToken(port = PORT): string | undefined {
  try {
    const existing = readFileSync(tokenFileForPort(port), "utf8").trim();
    if (/^[0-9a-f]{32,}$/i.test(existing)) return existing;
  } catch {}
  return undefined;
}

// Reuses the existing local 0600 token file when present so long-lived sibling MCP clients (Claude, Codex,
// Antigravity, Studio) never drift out of sync across restarts, and isolates non-default FLOW_MCP_PORT runs.
export function loadOrCreateToken(port = PORT): string {
  const existing = readDiskToken(port);
  if (existing) return existing;
  mkdirSync(HOME_DIR, { recursive: true });
  const fresh = randomBytes(24).toString("hex");
  writeFileSync(tokenFileForPort(port), fresh, { mode: 0o600 });
  return fresh;
}

// Serves the Studio panel and a JSON API on localhost. Returns "client" when another flow-mcp process already
// owns the port (that process owns the Flow tab and the queue), "none" when the port is taken by something else.
export async function startServerInstance(core: Core, requestedPort = PORT): Promise<StartedServer> {
  mkdirSync(UPLOAD_DIR, { recursive: true });
  let boundPort = requestedPort;
  let token = loadOrCreateToken(boundPort);
  const acceptedTokens = new Set<string>([token]);
  let allowedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]);

  const server = createServer(async (req, res) => {
    try {
      // The Host check blocks DNS-rebinding; the token blocks other local pages from driving the queue.
      if (!allowedHosts.has(req.headers.host ?? "")) return json(res, 403, { error: "Bad host." });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (req.method === "GET" && url.pathname === "/api/health") return json(res, 200, { name: "flow-mcp" });
      if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
      if (req.method === "GET" && url.pathname === "/") {
        const disk = readDiskToken(boundPort);
        if (disk) {
          token = disk;
          acceptedTokens.add(disk);
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(readFileSync(STUDIO_HTML, "utf8").replace("__FLOW_TOKEN__", token));
      }

      const rawGiven = req.headers["x-flow-token"] ?? url.searchParams.get("token");
      const given = Array.isArray(rawGiven) ? rawGiven[0] : rawGiven;
      if (!given || !acceptedTokens.has(given)) {
        const disk = readDiskToken(boundPort);
        if (disk && given === disk) {
          token = disk;
          acceptedTokens.add(disk);
        } else {
          return json(res, 401, { error: "Missing or wrong token." });
        }
      }

      if (req.method === "GET" && url.pathname === "/media") return sendMedia(req, res, url.searchParams.get("path") ?? "");

      if (req.method === "POST" && url.pathname === "/api/upload") {
        const name = basename(url.searchParams.get("name") ?? "upload").replace(/[^\w.-]+/g, "_");
        const path = join(UPLOAD_DIR, `${randomBytes(4).toString("hex")}-${name}`);
        writeFileSync(path, await readBody(req, MAX_UPLOAD));
        return json(res, 200, { path });
      }

      const method = url.pathname.match(/^\/api\/(\w+)$/)?.[1] as keyof Core | undefined;
      if (req.method === "POST" && method && typeof core[method] === "function") {
        const raw = (await readBody(req, 1024 * 1024)).toString() || "{}";
        const shape = (shapes as Record<string, z.ZodRawShape>)[method];
        const args = shape ? z.object(shape).parse(JSON.parse(raw)) : undefined;
        return json(res, 200, await (core[method] as (a: unknown) => Promise<unknown>)(args));
      }
      json(res, 404, { error: "Not found." });
    } catch (err) {
      const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : err instanceof Error ? err.message : String(err);
      json(res, 400, { error: message });
    }
  });

  const listening = await new Promise<boolean>((ok) => {
    server.once("error", () => ok(false));
    server.listen(requestedPort, "127.0.0.1", () => ok(true));
  });
  const noopClose = async () => {};
  if (listening) {
    const addr = server.address();
    if (addr && typeof addr === "object") {
      boundPort = addr.port;
      token = loadOrCreateToken(boundPort);
      acceptedTokens.clear();
      acceptedTokens.add(token);
      allowedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]);
    }
    mkdirSync(HOME_DIR, { recursive: true });
    if (!readDiskToken(boundPort)) writeFileSync(tokenFileForPort(boundPort), token, { mode: 0o600 });
    const close = () =>
      new Promise<void>((resolve) => {
        server.closeIdleConnections?.();
        server.close(() => resolve());
      });
    return { role: "owner", port: boundPort, close };
  }
  // The port is taken. Who has it matters enormously: becoming a second LOCAL core means two processes drive the same
  // Flow tab with separate queues, which is how a shot got generated and charged twice while flow_status reported an
  // empty queue (2026-09-20). Claude Desktop starts several of these at once and the owner is often still booting, or
  // busy inside a Playwright call, so one 2 s health check timing out proves nothing.
  for (let attempt = 0; attempt < 8; attempt++) {
    const other = (await fetch(`http://127.0.0.1:${requestedPort}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
      (r) => r.json(),
      () => null,
    )) as { name?: string } | null;
    if (other?.name === "flow-mcp") return { role: "client", port: requestedPort, close: noopClose };
    // A valid answer from something that is NOT us means the port belongs to an unrelated program, and driving Flow
    // locally is safe.
    if (other) return { role: "none", port: requestedPort, close: noopClose };
    await new Promise((r) => setTimeout(r, 1500));
  }
  // Never confirmed, but something holds the port and it is most likely a busy sibling. Defer to it: a client whose
  // calls fail loudly is far better than a second process silently spending the user's credits.
  return { role: "client", port: requestedPort, close: noopClose };
}

export async function startServer(core: Core, port = PORT): Promise<ServerRole> {
  const { role } = await startServerInstance(core, port);
  return role;
}
