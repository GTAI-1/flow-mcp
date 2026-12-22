import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { HOME_DIR } from "./chrome.js";
import { captionPreviewHere, captionSetupHere, captionsHere, narrateHere, presenterHere, transcribeHere, voicesHere, type Core } from "./core.js";
import { stageCopy } from "./flow.js";
import { PORT, loadOrCreateToken, startServerInstance, type StartedServer } from "./server.js";

// The owner process may not be allowed to read the folders macOS protects per app (Claude Desktop's own flow-mcp got
// EPERM on a reference under ~/Desktop), while this process can. So files there are copied into HOME_DIR/uploads
// before the job is handed over, and the owner gets that path instead.
const PROTECTED = ["Desktop", "Documents", "Downloads"].map((d) => join(homedir(), d));
const FILE_KEYS = new Set(["first_frame", "last_frame", "reference_images", "image"]);

function handOver(path: string, seen: Map<string, string>): string {
  if (!isAbsolute(path) || !existsSync(path)) return path;
  const inside = (dir: string) => {
    const rel = relative(dir, path);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  if (!PROTECTED.some(inside)) return path;
  const done = seen.get(path);
  if (done) return done;
  const dir = join(HOME_DIR, "uploads");
  mkdirSync(dir, { recursive: true });
  // Hand-over copies are only needed until the job has uploaded them: clear out any older than a week.
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    try {
      if (/^ho-/.test(f) && Date.now() - statSync(p).mtimeMs > 7 * 86400_000) rmSync(p);
    } catch {}
  }
  const dest = join(dir, `ho-${Date.now().toString(36)}-${basename(path)}`);
  stageCopy(path, dest);
  seen.set(path, dest);
  return dest;
}

export function stageFiles(value: unknown, key = "", seen = new Map<string, string>()): unknown {
  if (Array.isArray(value)) return value.map((v) => stageFiles(v, key, seen));
  if (typeof value === "string") return FILE_KEYS.has(key) ? handOver(value, seen) : value;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stageFiles(v, k, seen)]));
  }
  return value;
}

// Only treat TCP connection-refused errors as a clean pre-request owner exit. Mid-flight socket resets (ECONNRESET)
// are safe to recover automatically for read-only calls, never for mutating calls such as flow_generate where the old
// owner may have already clicked Start generation before dying.
const READ_ONLY_METHODS = new Set<keyof Core>(["status", "assets", "characters", "techniques", "outputs", "wait"]);

export function isConnectionRefused(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; cause?: unknown; errors?: unknown[] };
  if (e.code === "ECONNREFUSED") return true;
  if (Array.isArray(e.errors) && e.errors.some(isConnectionRefused)) return true;
  if (e.cause) return isConnectionRefused(e.cause);
  return false;
}

// Used when another flow-mcp process (Studio or a second MCP client) already owns the Flow tab and queue.
// `connection: close` avoids pooled idle keep-alive sockets turning a later owner exit into an ambiguous ECONNRESET.
async function postToOwner(port: number, method: string, args: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close", "x-flow-token": loadOrCreateToken(port) },
    body: JSON.stringify(args ?? {}),
  });
}

export class RemoteCore implements Core {
  private promoted = false;
  private promoting?: Promise<StartedServer>;
  private serverClose?: () => Promise<void>;
  private readonly remoteActiveJobs = new Set<string>();
  private readonly lostOwnerJobs = new Set<string>();
  constructor(
    private readonly local?: Core,
    private readonly port = PORT,
  ) {}

  close = (): Promise<void> => this.serverClose?.() ?? Promise.resolve();

  private trackRemoteJobs(method: keyof Core, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const d = data as { id?: unknown; status?: unknown; jobs?: { id?: unknown; status?: unknown }[] };
    const isActive = (s: unknown) => s === "queued" || s === "running";
    if ((method === "status" || method === "wait") && Array.isArray(d.jobs)) {
      const seen = new Set<string>();
      for (const j of d.jobs) {
        if (typeof j?.id !== "string") continue;
        seen.add(j.id);
        if (isActive(j.status)) this.remoteActiveJobs.add(j.id);
        else {
          this.remoteActiveJobs.delete(j.id);
          this.lostOwnerJobs.delete(j.id);
        }
      }
      // JobQueue never deletes jobs within one owner's lifetime, so an active job vanishing from an unscoped status/wait
      // snapshot means a new owner with a fresh queue replaced the old one.
      if (method === "status") {
        for (const id of this.remoteActiveJobs) {
          if (!seen.has(id)) {
            this.lostOwnerJobs.add(id);
            this.remoteActiveJobs.delete(id);
          }
        }
      }
      return;
    }
    const items = Array.isArray(d.jobs) ? d.jobs : typeof d.id === "string" ? [d] : [];
    for (const j of items) {
      if (typeof j?.id !== "string") continue;
      if (isActive(j.status)) this.remoteActiveJobs.add(j.id);
      else {
        this.remoteActiveJobs.delete(j.id);
        this.lostOwnerJobs.delete(j.id);
      }
    }
  }

  private promote(close: () => Promise<void>): void {
    this.promoted = true;
    this.serverClose = close;
    for (const id of this.remoteActiveJobs) this.lostOwnerJobs.add(id);
    this.remoteActiveJobs.clear();
  }

  private async call(method: keyof Core, args: unknown): Promise<unknown> {
    if (this.promoted && this.local) return (this.local[method] as (a: unknown) => Promise<unknown>)(args);
    let res: Response;
    try {
      res = await postToOwner(this.port, method, args);
    } catch (err) {
      const canRecover = isConnectionRefused(err) || READ_ONLY_METHODS.has(method);
      if (!this.local || !canRecover) throw err;
      this.promoting ??= startServerInstance(this.local, this.port).finally(() => {
        this.promoting = undefined;
      });
      const started = await this.promoting;
      if (started.role === "owner" || started.role === "none") {
        this.promote(started.close);
        return (this.local[method] as (a: unknown) => Promise<unknown>)(args);
      }
      if (!isConnectionRefused(err) && !READ_ONLY_METHODS.has(method)) throw err;
      res = await postToOwner(this.port, method, args);
    }
    const data = (await res.json()) as { error?: string };
    if (!res.ok) throw new Error(data.error ?? `flow-mcp owner process answered ${res.status}`);
    this.trackRemoteJobs(method, data);
    return data;
  }

  status = (a: unknown) => this.call("status", a);
  generate = (a: unknown) => this.call("generate", stageFiles(a));
  cancel = (a: unknown) => this.call("cancel", a);
  retry = (a: unknown) => this.call("retry", a);
  assets = (a: unknown) => this.call("assets", a);
  download = (a: unknown) => this.call("download", a);
  assemble = (a: unknown) => this.call("assemble", a);
  techniques = (a: unknown) => this.call("techniques", a);
  // Run here, not in the owner: they never touch Chrome, and the owner may be running older code.
  voices = voicesHere;
  narrate = narrateHere;
  new_project = (a: unknown) => this.call("new_project", a);
  character = (a: unknown) => this.call("character", stageFiles(a));
  characters = () => this.call("characters", {});
  character_edit = (a: unknown) => this.call("character_edit", a);
  edit = (a: unknown) => this.call("edit", a);
  extend = (a: unknown) => this.call("extend", a);
  trash = (a: unknown) => this.call("trash", a);
  discard = (a: unknown) => this.call("discard", a);
  set_key = (a: unknown) => this.call("set_key", a);
  continue_shot = (a: unknown) => this.call("continue_shot", stageFiles(a));
  agent = (a: unknown) => this.call("agent", stageFiles(a));
  outputs = () => this.call("outputs", {});
  // Captions, like narration, run here: they never touch the Flow Chrome.
  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Long waits are split up so no single HTTP request outlives fetch's header timeout.
  async wait(a: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
    const deadline = Date.now() + a.timeout_seconds * 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const out = (await this.call("wait", { ...a, timeout_seconds: Math.max(5, Math.min(120, left)) })) as {
        finished: boolean;
        unknown_job_ids?: string[];
        jobs?: { id?: string; status?: string }[];
      };
      if (a.job_ids?.length) {
        for (const j of out.jobs ?? []) {
          if (j.id && j.status !== "queued" && j.status !== "running") {
            this.remoteActiveJobs.delete(j.id);
            this.lostOwnerJobs.delete(j.id);
          }
        }
      } else if (this.remoteActiveJobs.size || this.lostOwnerJobs.size) {
        const returnedIds = new Set((out.jobs ?? []).map((j) => j.id).filter((id): id is string => Boolean(id)));
        const vanished = [...new Set([...this.lostOwnerJobs, ...this.remoteActiveJobs])].filter((id) => !returnedIds.has(id));
        if (vanished.length) {
          for (const id of vanished) {
            this.lostOwnerJobs.delete(id);
            this.remoteActiveJobs.delete(id);
          }
          const lostEntries = vanished.map((id) => ({
            id,
            status: "unknown" as const,
            files: [] as string[],
            note: "This flow-mcp owner has no record of this job (the previous owner may have exited). Stop polling flow_wait and check Flow (flow_assets / flow_download) before running it again.",
          }));
          return {
            ...out,
            finished: false,
            unknown_job_ids: [...(out.unknown_job_ids ?? []), ...vanished],
            jobs: [...(out.jobs ?? []), ...lostEntries],
          };
        }
      }
      const stillActive = out.jobs?.some((j) => j.status === "queued" || j.status === "running") ?? !out.finished;
      if (out.finished || !stillActive || left <= 120) return out;
    }
  }
}
