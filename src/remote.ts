import { readFileSync } from "node:fs";
import { LocalCore, captionPreviewHere, captionSetupHere, captionsHere, narrateHere, presenterHere, transcribeHere, voicesHere, type Core } from "./core.js";
import { PORT, TOKEN_FILE } from "./server.js";

class OwnerMissingRouteError extends Error {}

// Used when another flow-mcp process (Studio or a second Claude client) already owns the Flow tab and queue.
async function call(method: string, args: unknown): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() },
    body: JSON.stringify(args ?? {}),
  });
  const data = (await res.json()) as { error?: string };
  if (res.status === 404) throw new OwnerMissingRouteError(data.error ?? "Not found.");
  if (!res.ok) throw new Error(data.error ?? `flow-mcp owner process answered ${res.status}`);
  return data;
}

export class RemoteCore implements Core {
  private fallbackLocal?: LocalCore;
  private localJobIds = new Set<string>();

  private local(): LocalCore {
    return (this.fallbackLocal ??= new LocalCore());
  }

  private async callOrLocal<T>(method: string, args: unknown, runLocal: () => Promise<T>): Promise<unknown> {
    try {
      return await call(method, args);
    } catch (err) {
      if (err instanceof OwnerMissingRouteError) return runLocal();
      throw err;
    }
  }

  async status(a: Parameters<Core["status"]>[0]) {
    const out = (await call("status", a)) as Record<string, unknown>;
    if (!this.fallbackLocal) return out;
    const existing = Array.isArray(out.jobs) ? out.jobs : [];
    return { ...out, jobs: [...existing, ...this.fallbackLocal.listJobs()] };
  }

  generate = (a: unknown) => call("generate", a);

  async cancel(a: { job_id: string }) {
    if (this.localJobIds.has(a.job_id)) return this.local().cancel(a);
    return call("cancel", a);
  }

  async retry(a: { job_ids?: string[] }) {
    if (a.job_ids?.some((id) => this.localJobIds.has(id))) {
      const localIds = a.job_ids.filter((id) => this.localJobIds.has(id));
      const remoteIds = a.job_ids.filter((id) => !this.localJobIds.has(id));
      const localRes = (await this.local().retry({ job_ids: localIds })) as { jobs: unknown[] };
      if (!remoteIds.length) return localRes;
      const remoteRes = (await call("retry", { job_ids: remoteIds })) as { jobs: unknown[] };
      return { jobs: [...remoteRes.jobs, ...localRes.jobs] };
    }
    return call("retry", a);
  }

  assets = (a: unknown) => call("assets", a);
  download = (a: unknown) => call("download", a);
  assemble = (a: unknown) => call("assemble", a);
  techniques = (a: unknown) => call("techniques", a);
  // Run here, not in the owner: they never touch Chrome, and the owner may be running older code.
  voices = voicesHere;
  narrate = narrateHere;
  new_project = (a: unknown) => call("new_project", a);
  character = (a: unknown) => call("character", a);
  characters = () => call("characters", {});
  character_edit = (a: unknown) => call("character_edit", a);
  edit = (a: unknown) => call("edit", a);
  trash = (a: unknown) => call("trash", a);
  discard = (a: unknown) => call("discard", a);
  set_key = (a: unknown) => call("set_key", a);
  continue_shot = (a: unknown) => call("continue_shot", a);
  agent = (a: unknown) => call("agent", a);
  outputs = () => call("outputs", {});
  // Captions, like narration, run here: they never touch the Flow Chrome.
  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Flow Music: prefer the owner when it supports music_* routes, and fall back to running in-process on the
  // dedicated flowmusic.app tab when an older owner process holds port 8787.
  music_status = (a: Parameters<Core["music_status"]>[0]) => this.callOrLocal("music_status", a, () => this.local().music_status(a));
  music_songs = (a: Parameters<Core["music_songs"]>[0]) => this.callOrLocal("music_songs", a, () => this.local().music_songs(a));
  music_song = (a: Parameters<Core["music_song"]>[0]) => this.callOrLocal("music_song", a, () => this.local().music_song(a));
  music_download = (a: Parameters<Core["music_download"]>[0]) => this.callOrLocal("music_download", a, () => this.local().music_download(a));

  async music_generate(a: Parameters<Core["music_generate"]>[0]) {
    return this.callOrLocal("music_generate", a, async () => {
      const res = (await this.local().music_generate(a)) as { output_dir: string; jobs: { id: string }[] };
      for (const j of res.jobs) this.localJobIds.add(j.id);
      return res;
    });
  }

  // Long waits are split up so no single HTTP request outlives fetch's header timeout.
  async wait(a: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
    const localIds = a.job_ids?.filter((id) => this.localJobIds.has(id)) ?? [];
    const remoteIds = a.job_ids?.filter((id) => !this.localJobIds.has(id));
    if (localIds.length && !remoteIds?.length) {
      return this.local().wait({ job_ids: localIds, timeout_seconds: a.timeout_seconds });
    }
    const deadline = Date.now() + a.timeout_seconds * 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const out = (await call("wait", {
        ...a,
        ...(remoteIds !== undefined ? { job_ids: remoteIds } : {}),
        timeout_seconds: Math.max(5, Math.min(120, left)),
      })) as { finished: boolean; jobs?: unknown[] };
      if (out.finished || left <= 120) {
        if (!this.fallbackLocal || (!localIds.length && a.job_ids?.length)) return out;
        const localOut = (await this.local().wait({
          job_ids: localIds.length ? localIds : undefined,
          timeout_seconds: 5,
        })) as { finished: boolean; jobs?: unknown[] };
        return {
          ...out,
          finished: out.finished && localOut.finished,
          jobs: [...(out.jobs ?? []), ...(localOut.jobs ?? [])],
        };
      }
    }
  }
}
