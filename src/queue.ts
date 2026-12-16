import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface SceneParams {
  prompt: string;
  type: "video" | "image";
  max_credits: number;
  duration?: number;
  resolution?: "360p" | "720p";
  model?: string;
  aspect_ratio?: string;
  variants?: number;
  first_frame?: string;
  first_frame_at?: number;
  last_frame?: string;
  reference_images?: string[];
  chain_from?: string;
  reference_from?: string;
  edit_asset?: string;
  // Title of a video in the Flow project to lengthen with Flow's Extend; `duration` is the seconds to add (3-10).
  extend_asset?: string;
  agent_scenes?: string[];
  // The scene number each agent scene is saved as. A retry of scenes 7 and 12 keeps scene-07 and scene-12; without it
  // the numbers run on from file_stem.
  agent_numbers?: number[];
  // Reference images for an agent batch: attached once as ingredients in the agent composer (absolute paths, uploaded
  // once, or "asset:<title>"), with a short name each, plus which of them every scene uses (names, per scene).
  agent_refs?: { image: string; name: string }[];
  agent_scene_refs?: string[][];
  // Flow asset names of agent_refs after upload, so a retry round re-attaches without uploading again.
  agent_ref_assets?: string[];
  continue_from?: string;
  attach?: string[];
  continue_mode?: "exact" | "likeness";
  retries?: number;
  download_quality?: "original" | "upscaled";
  output_dir: string;
  file_stem: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  params: SceneParams;
  files: string[];
  attempts: number;
  credits?: number;
  progress?: string;
  note?: string;
  error?: string;
  // Scene numbers a batch still could not make after all its own retries; flow_retry redoes just these.
  failed_scenes?: number[];
  createdAt: string;
  finishedAt?: string;
}

// A runner either finishes the job itself (edits, extends, continuations, agent batches: they take the Flow tab for
// themselves) and returns the files, or it only SUBMITS the generation and returns a function that waits for Flow to
// render it and downloads the result. The queue moves on to the next job as soon as a submit returns.
export type Finish = () => Promise<string[]>;
export type JobRunner = (job: Job) => Promise<string[] | Finish>;

const envSeconds = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return (Number.isFinite(n) && n >= 0 ? n : fallback) * 1000;
};
// Flow renders several generations at once (press Start generation again and the tiles render side by side), so the
// queue keeps up to MAX_INFLIGHT of them going and leaves a short, randomised gap between two submits. The old rule -
// one at a time, then 25-70 s of rest - made 7 keyframes and 3 clips take about 40 minutes.
// FLOW_MCP_MAX_INFLIGHT=1 brings back one generation at a time.
const GAP_MIN_MS = envSeconds("FLOW_MCP_SUBMIT_GAP_MIN_S", 4);
const GAP_MAX_MS = Math.max(GAP_MIN_MS, envSeconds("FLOW_MCP_SUBMIT_GAP_MAX_S", 9));
export const MAX_INFLIGHT = Math.max(1, Math.floor(Number(process.env.FLOW_MCP_MAX_INFLIGHT) || 4));

// Jobs that leave the project grid (edit view, a saved frame, the agent panel) or need the composer for minutes. They
// start only once nothing else is rendering, and nothing else starts until they are finished.
export const isExclusive = (p: SceneParams) => Boolean(p.continue_from || p.agent_scenes || p.edit_asset || p.extend_asset);

const pathKey = (p: string) => {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
};

export class JobQueue {
  private jobs = new Map<string, Job>();
  private working = false;
  private changingProject = false;
  private inFlight = 0;
  private lastSubmit = 0;
  private gapMs = 0;
  private wake: (() => void) | null = null;
  pausedReason: string | null = null;

  constructor(private runner: JobRunner) {}

  add(params: SceneParams): Job {
    if (this.changingProject) throw new Error("Flow is changing projects. Wait for the project tool to finish, then retry.");
    const job: Job = {
      id: randomUUID().slice(0, 8),
      status: "queued",
      params,
      files: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.kick();
    return job;
  }

  get busy(): boolean {
    return this.changingProject || this.list().some((j) => j.status === "running");
  }

  // Generations submitted to Flow and still rendering or downloading.
  get rendering(): { in_flight: number; max_in_flight: number } {
    return { in_flight: this.inFlight, max_in_flight: MAX_INFLIGHT };
  }

  async changeProject<T>(change: () => Promise<T>): Promise<T> {
    if (this.changingProject || this.list().some((job) => job.status === "queued" || job.status === "running")) {
      throw new Error("Flow has pending work. Wait for it to finish before changing projects.");
    }
    this.changingProject = true;
    try {
      return await change();
    } finally {
      this.changingProject = false;
    }
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  // Puts a failed or cancelled job back in line with the same settings and file name.
  retry(id: string): Job | undefined {
    if (this.changingProject) throw new Error("Flow is changing projects. Wait for the project tool to finish, then retry.");
    const job = this.jobs.get(id);
    if (job && (job.status === "failed" || job.status === "cancelled")) {
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      this.kick();
    }
    return job;
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      this.kick();
    }
    return job;
  }

  // The jobs this one needs the output of: the scene it chains from or takes its reference still from, and any job
  // still to make the clip or still named as its first or last frame (a path under that job's output_dir/file_stem).
  private waitsFor(job: Job): Job[] {
    const p = job.params;
    const deps = [p.chain_from, p.reference_from].map((id) => (id ? this.jobs.get(id) : undefined)).filter((j): j is Job => !!j);
    const frames = [p.first_frame, p.last_frame].filter((f): f is string => !!f && !f.startsWith("asset:")).map(pathKey);
    if (frames.length) {
      for (const other of this.jobs.values()) {
        if (other === job || (other.status !== "queued" && other.status !== "running")) continue;
        const stem = pathKey(join(other.params.output_dir, other.params.file_stem));
        if (frames.some((f) => f.startsWith(stem))) deps.push(other);
      }
    }
    return deps.filter((d) => d.status === "queued" || d.status === "running");
  }

  // The next job that may start now, or why none can.
  private next(): { job?: Job; wait?: string } {
    let blocked: string | undefined;
    for (const job of this.list()) {
      if (job.status !== "queued") continue;
      const deps = this.waitsFor(job);
      if (deps.length) {
        blocked ??= `waiting for ${deps.map((d) => d.params.file_stem).join(", ")} before ${job.params.file_stem}`;
        continue;
      }
      // An exclusive job waits for everything in Flow to finish, and holds back the jobs behind it so it cannot starve.
      if (isExclusive(job.params)) {
        return this.inFlight ? { wait: `${this.inFlight} generation(s) still rendering; ${job.params.file_stem} needs the Flow tab to itself` } : { job };
      }
      if (this.inFlight >= MAX_INFLIGHT) return { wait: `${this.inFlight} generations rendering in Flow (max ${MAX_INFLIGHT})` };
      return { job };
    }
    return { wait: blocked };
  }

  private kick(): void {
    this.wake?.();
    void this.work();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((r) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        r();
      }
      this.wake = done;
    }).then(() => {
      this.wake = null;
    });
  }

  private settle(job: Job, files: string[] | undefined, err?: unknown): void {
    if (files) {
      job.files = files;
      job.status = "done";
      job.error = undefined;
    } else {
      job.error = err instanceof Error ? err.message : String(err);
      // Failed tiles are already retried inside Flow (its own Retry button); only an agent that produced nothing
      // is re-queued here. Timeouts are never retried automatically: they may still have spent credits.
      const retryable = /agent finished without creating/i.test(job.error);
      job.status = retryable && job.attempts <= (job.params.retries ?? 1) ? "queued" : "failed";
    }
    job.progress = undefined;
    job.finishedAt = new Date().toISOString();
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const { job, wait } = this.next();
        if (!job) {
          this.pausedReason = wait ?? null;
          if (!wait) return;
          // Woken by a job finishing, a new job or a cancel; the timeout is only a safety net.
          await this.sleep(30_000);
          continue;
        }
        const remaining = this.lastSubmit + this.gapMs - Date.now();
        if (remaining > 0) {
          this.pausedReason = `pacing: next submit in ${Math.ceil(remaining / 1000)}s`;
          await this.sleep(remaining);
          continue;
        }
        this.pausedReason = null;
        job.status = "running";
        job.attempts++;
        let result: string[] | Finish;
        try {
          result = await this.runner(job);
        } catch (err) {
          this.settle(job, undefined, err);
          this.markSubmit();
          continue;
        }
        this.markSubmit();
        if (Array.isArray(result)) {
          this.settle(job, result);
          continue;
        }
        this.inFlight++;
        job.progress ??= "rendering in Flow";
        result()
          .then(
            (files) => this.settle(job, files),
            (err) => this.settle(job, undefined, err),
          )
          .finally(() => {
            this.inFlight--;
            this.kick();
          });
      }
    } finally {
      this.working = false;
      this.pausedReason = null;
    }
  }

  private markSubmit(): void {
    this.lastSubmit = Date.now();
    this.gapMs = GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS);
  }
}
