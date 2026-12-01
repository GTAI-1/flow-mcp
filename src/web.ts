#!/usr/bin/env node
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { LocalCore, OUTPUT_ROOT, shapes, type Core } from "./core.js";
import { isKeptOriginal } from "./flow.js";
import { RemoteCore } from "./remote.js";
import { startServer } from "./server.js";
import { createPairingCode, PairingProvider, signOutAll } from "./web-auth.js";
import {
  clearStaged, config, confirmOnComputer, factsOf, GREEN, jobMeta, jobMetas, listReferences, onGreen, preview, recentResults, record, rememberResults,
  resolveId, saveConfig, saveJobMeta, settle, spentToday, stageUpload, takeStaged, titleOfFile, UPLOAD_MAX, videoCost, type JobMeta,
} from "./web-policy.js";

// The web connector: a deliberately small set of Flow tools over Streamable HTTP, for Claude on the web (Claude Design
// included). It listens on this computer only; a tunnel such as Tailscale Funnel gives it its public https address.

const WEB_PORT = Number(process.env.FLOW_WEB_PORT ?? 8790);

const [command, ...rest] = process.argv.slice(2);
if (command === "pair") {
  console.log(`\nAccess code (valid for 10 minutes, one use):\n\n    ${createPairingCode()}\n`);
  process.exit(0);
}
if (command === "logout") {
  signOutAll();
  console.log("Every connector sign-in has been removed.");
  process.exit(0);
}
if (command === "setup") {
  const c = config();
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (flag === "--url" && value) c.public_url = new URL(value).origin;
    else if (flag === "--folder" && value && existsSync(value)) c.folders = [...new Set([...c.folders, value])];
    else throw new Error(`Unknown option or missing folder: ${flag} ${value ?? ""}`);
  }
  saveConfig(c);
  console.log(JSON.stringify(c, null, 2));
  process.exit(0);
}

const publicUrl = new URL(process.env.FLOW_WEB_URL ?? config().public_url ?? `http://127.0.0.1:${WEB_PORT}`);
const resourceUrl = new URL("/mcp", publicUrl);
const provider = new PairingProvider(resourceUrl.href);

let core: Core | undefined;
const flow = async (): Promise<Core> => {
  if (!core) {
    const local = new LocalCore();
    core = (await startServer(local)) === "client" ? new RemoteCore() : local;
  }
  return core;
};

// Links to a result's file: signed, for one id, and short-lived. The key changes on every restart.
const linkKey = randomBytes(32).toString("hex");
const sign = (id: string, exp: number) => createHmac("sha256", linkKey).update(`${id}|${exp}`).digest("base64url");
const linkFor = (id: string) => {
  const exp = Date.now() + 60 * 60_000;
  return new URL(`/files?${new URLSearchParams({ id, exp: String(exp), sig: sign(id, exp) })}`, publicUrl).href;
};
const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };
const text = (data: unknown): Content => ({ type: "text", text: JSON.stringify(data, null, 2) });
const answer = async (work: () => Promise<Content[]>) => {
  try {
    return { content: await work() };
  } catch (err) {
    return { content: [text({ error: err instanceof Error ? err.message : String(err) })], isError: true };
  }
};
const hide = (s?: string) => s?.replace(/(\/Users|\/home|[A-Z]:\\)[^\s"']+/g, "<local file>");

type JobView = {
  id: string;
  status: string;
  credits?: number;
  files: string[];
  error?: string;
  note?: string;
  progress?: string;
  prompt: string;
  project: string;
  cancel_requested?: boolean;
  request?: { type?: string; model?: string; aspect_ratio?: string; duration?: number; resolution?: string; variants?: number; max_credits?: number; reference_images?: string[]; first_frame?: string; last_frame?: string };
};

// What Claude gets to see of a job: ids instead of paths, the request as it was made, and the day's spending brought up
// to date. Finished jobs also say which Flow titles their results ended up with.
const publicJob = (j: JobView) => {
  const { id, status, credits, files, error, note, progress } = j;
  if (status === "done" && credits !== undefined) settle(id, credits);
  if (status === "cancelled" || (status === "failed" && /Nothing was generated/i.test(error ?? ""))) settle(id, 0);
  const meta = jobMeta(id);
  const done = status === "done" && files.length > 0;
  const results = done ? rememberResults(id, files) : [];
  const titles = done ? files.map((f) => titleOfFile(j.project, f)) : [];
  if (meta && done && !meta.titles) saveJobMeta({ ...meta, titles, result_ids: results });
  const r = j.request;
  return {
    id,
    status,
    kind: meta?.tool ?? r?.type,
    prompt: meta?.prompt ?? j.prompt,
    references: meta?.references ?? (r?.reference_images?.length ? r.reference_images.map((x) => (x.startsWith("asset:") ? x : "<local file>")) : []),
    ...(meta?.start_image ? { start_image: meta.start_image, loop: meta.loop } : {}),
    settings: {
      aspect_ratio: meta?.aspect_ratio ?? r?.aspect_ratio,
      green_screen: meta?.green_screen,
      variants: meta?.variants ?? r?.variants,
      duration: meta?.duration ?? r?.duration,
      resolution: meta?.resolution ?? r?.resolution,
      model: r?.model,
      max_credits: r?.max_credits,
    },
    credits,
    progress,
    note: hide(note),
    error: hide(error),
    cancel_requested: j.cancel_requested,
    results,
    assets: titles.map((t) => `asset:${t}`),
  };
};

const project = z.string().regex(/^[\w .-]{1,60}$/).describe("Short folder name for the results, e.g. 'RippyPoses'.");
const refs = z.array(z.string()).max(3).optional().describe("Reference pictures: 'ref:...' or 'result:...' ids from flow_library, or 'asset:<title>' for something already in the Flow project (for instance a picture you sent with flow_upload).");
const reference = (r: string) => (r.startsWith("asset:") ? r : resolveId(r));
const assetTitle = (id: string): string => {
  if (!id.startsWith("asset:")) throw new Error(`"${id}" is not a Flow project item. Items in the Flow project are written asset:<title>.`);
  const title = id.slice(6).trim();
  if (!title || title.length > 120) throw new Error(`"${id}" is not a valid asset id.`);
  return title;
};
const greenRule = `The background is one flat, solid, uniform chroma green (${GREEN}) filling the whole frame, with no floor, shadow, gradient, scenery or props that are not asked for, and no green anywhere on the character.`;

// Over-limit requests are asked one at a time, and the budget is checked and taken in one step.
let turn: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
  const next = turn.then(work, work);
  turn = next.catch(() => {});
  return next;
};

// A file for an id: a reference or result already on this computer, or an item in the Flow project, downloaded now.
async function fileFor(id: string): Promise<{ file: string; title?: string }> {
  if (!id.startsWith("asset:")) return { file: resolveId(id) };
  const title = assetTitle(id);
  const out = (await (await flow()).download({ project: "web-assets", assets: [title], quality: "original", exact: true })) as { files: string[] };
  const file = out.files[0];
  if (!file) throw new Error(`Flow gave no file for "${title}".`);
  const [resultId] = rememberResults(`dl-${basename(file, extname(file))}-${randomBytes(3).toString("hex")}`, [file]);
  return { file, title: `${title} (as ${resultId})` };
}

const MAX_INLINE = 8 * 1024 * 1024;

// Upload slots: a signed, single-use, short-lived address Claude's own sandbox can PUT raw bytes to, so a picture does
// not have to travel as base64 text inside the tool call.
const slots = new Map<string, number>();
const slotSig = (slot: string, exp: number) => sign(`upload:${slot}`, exp);

// Deletes need two steps: a dry run that lists what would go and hands back a token, then the real call with that token.
const pendingDeletes = new Map<string, { titles: string; exp: number }>();

function build(): McpServer {
  const server = new McpServer({ name: "flow", version: "0.2.0" });

  server.registerTool(
    "flow_status",
    {
      title: "Flow status",
      description: "Check that Google Flow is signed in with a project open, and see the queue (each job with its full prompt, references, settings and result ids) and the credit limits. Call this first.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      answer(async () => {
        const s = (await (await flow()).status({ detailed: false })) as { flow: unknown; pacing: string | null; jobs: JobView[] };
        const c = config();
        return [text({ flow: s.flow, pacing: s.pacing, jobs: s.jobs.slice(-15).map(publicJob), credits: { per_clip_limit: c.max_per_clip, daily_limit: c.max_per_day, used_today_through_this_connector: spentToday() } })];
      }),
  );

  server.registerTool(
    "flow_library",
    {
      title: "Reference pictures and results",
      description: "List the reference pictures the owner shared with this connector (ids starting 'ref:', e.g. the canonical mascot stills) and the most recent results ('result:'). Use these ids as references and start images. Items inside the Flow project itself are listed by flow_assets.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => answer(async () => [text({ references: listReferences(), recent_results: recentResults() })]),
  );

  server.registerTool(
    "flow_image",
    {
      title: "Make an image (free)",
      description:
        "Generate a still with Google Flow's Nano Banana (0 credits). To draw an existing character, pass its still in `references` and say in the prompt to keep it identical. Set green_screen for cut-outs. Returns a job id: call flow_wait, then flow_get or flow_download for the picture.",
      inputSchema: {
        project,
        prompt: z.string().min(1).max(4000).describe("In English."),
        references: refs,
        aspect_ratio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]).default("1:1"),
        green_screen: z.boolean().default(false).describe("Flat chroma-green background, for removing it afterwards."),
        variants: z.number().int().min(1).max(4).default(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    ({ project, prompt, references, aspect_ratio, green_screen, variants }) =>
      answer(async () => {
        const args = z.object(shapes.generate).parse({
          project,
          scenes: [{ type: "image", prompt: green_screen ? `${prompt}\n\n${greenRule}` : prompt, aspect_ratio, variants, max_credits: 0, retries: 0, reference_images: references?.map(reference) }],
        });
        const out = (await (await flow()).generate(args)) as { jobs: JobView[] };
        for (const j of out.jobs) {
          saveJobMeta({ job_id: j.id, tool: "flow_image", created: new Date().toISOString(), project, prompt, references: references ?? [], green_screen, aspect_ratio, variants });
        }
        return [text({ jobs: out.jobs.map(publicJob) })];
      }),
  );

  server.registerTool(
    "flow_video",
    {
      title: "Animate or make a video (spends credits)",
      description:
        "Generate a clip with Omni 1.2 Flash. Costs Google AI credits: 720p is 3 a second up to 10 s and 6 a second after; 360p is a third (use it for drafts). Tell the user the cost and get their OK before calling. Above the per-clip or daily limit, a dialog on the owner's computer must be approved. To animate a character, pass its still as start_image with green_screen and loop. A clip with a start image cannot also take references. Returns a job id: call flow_wait until finished.",
      inputSchema: {
        project,
        prompt: z.string().min(1).max(4000).describe("In English. Describe the motion as one continuous sentence, and say what you want to see rather than what to avoid."),
        start_image: z.string().optional().describe("'ref:' or 'result:' id of the first frame."),
        loop: z.boolean().default(false).describe("End on the start image too, for a looping animation."),
        references: refs,
        green_screen: z.boolean().default(false).describe("Lays the start image on flat chroma green first (its transparency is kept as drawn) and asks for a green background."),
        duration: z.number().int().min(3).max(15).default(4),
        resolution: z.enum(["360p", "720p"]).default("720p"),
        aspect_ratio: z.enum(["16:9", "9:16"]).default("9:16"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) =>
      answer(async () => {
        if (a.loop && !a.start_image) throw new Error("loop needs a start_image.");
        if (a.start_image && a.references?.length) throw new Error("Flow takes a start image or references on one clip, not both.");
        let first = a.start_image ? resolveId(a.start_image) : undefined;
        if (first && !/\.(png|jpe?g|webp)$/i.test(first)) throw new Error("start_image must be a picture.");
        if (first && a.green_screen) first = await onGreen(first, a.aspect_ratio);
        const cost = videoCost(a.duration, a.resolution);
        const scene = {
          type: "video" as const,
          model: "Omni 1.2 Flash",
          prompt: a.green_screen ? `${a.prompt}\n\n${greenRule}` : a.prompt,
          duration: a.duration,
          resolution: a.resolution,
          aspect_ratio: a.aspect_ratio,
          max_credits: cost,
          retries: 0,
          first_frame: first,
          last_frame: a.loop ? first : undefined,
          reference_images: a.references?.map(reference),
        };
        const args = z.object(shapes.generate).parse({ project: a.project, scenes: [scene] });
        const target = await flow();
        return oneAtATime(async () => {
          const c = config();
          const used = spentToday();
          const over = [cost > c.max_per_clip && `above the limit of ${c.max_per_clip} per clip`, used + cost > c.max_per_day && `over the limit of ${c.max_per_day} per day (already used: ${used})`].filter(Boolean);
          if (over.length && !(await confirmOnComputer(`Claude (web connector) wants to spend ${cost} Flow credits, ${over.join(" and ")}.\n\n${a.duration} s, ${a.resolution}:\n${a.prompt.slice(0, 300)}`))) {
            throw new Error(`Not generated, nothing spent: ${cost} credits is over the limit (${c.max_per_clip} per clip, ${c.max_per_day} per day, ${used} used today) and it was not approved on the owner's computer. Offer a shorter or 360p clip, or ask the owner to click Allow when the dialog appears and call again.`);
          }
          const out = (await target.generate(args)) as { jobs: JobView[] };
          for (const j of out.jobs) {
            record(j.id, cost);
            saveJobMeta({
              job_id: j.id, tool: "flow_video", created: new Date().toISOString(), project: a.project, prompt: a.prompt, references: a.references ?? [], start_image: a.start_image, loop: a.loop,
              green_screen: a.green_screen, aspect_ratio: a.aspect_ratio, duration: a.duration, resolution: a.resolution, expected_credits: cost,
            });
          }
          return [text({ expected_credits: cost, jobs: out.jobs.map(publicJob) })];
        });
      }),
  );

  server.registerTool(
    "flow_wait",
    { title: "Wait for a job", description: "Wait up to 40 s for jobs and report them. Call again until finished is true. Never start the same generation again because a job is slow.", inputSchema: { job_ids: z.array(z.string()).min(1) }, annotations: { readOnlyHint: true } },
    ({ job_ids }) =>
      answer(async () => {
        const out = (await (await flow()).wait({ job_ids, timeout_seconds: 40 })) as { finished: boolean; pacing: string | null; jobs: JobView[] };
        const missing = job_ids.filter((id) => !out.jobs.some((j) => j.id === id));
        return [text({ finished: out.finished && !missing.length, pacing: out.pacing, jobs: out.jobs.map(publicJob), ...(missing.length ? { unknown_jobs: missing, warning: "These jobs are not in the queue (it may have restarted). They may still have run and spent credits: check flow_assets before generating again." } : {}) })];
      }),
  );

  server.registerTool(
    "flow_cancel",
    {
      title: "Cancel a job",
      description:
        "Cancel a job and report its final state. A queued job is simply dropped. A job that is already running cannot be stopped inside Flow: the connector stops waiting for it, nothing is downloaded, and Flow may still finish it in the project (and charge credits if it is a video). Check flow_assets before generating again.",
      inputSchema: { job_id: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ job_id }) =>
      answer(async () => {
        const c = await flow();
        const first = (await c.cancel({ job_id })) as JobView & { note?: string };
        // A running job notices at its next check, a couple of seconds later.
        const out = (await c.wait({ job_ids: [job_id], timeout_seconds: 15 })) as { jobs: JobView[] };
        const job = out.jobs.find((j) => j.id === job_id) ?? first;
        return [text({ job: publicJob({ ...job, note: job.note ?? first.note }), final: !["queued", "running"].includes(job.status) })];
      }),
  );

  server.registerTool(
    "flow_get",
    {
      title: "Fetch a picture or video",
      description:
        "Get a reference, a result or a Flow project item by id. as='preview' (default) is a small picture to look at: for a video, nine frames in a grid. as='file' returns the original file itself, to save as a design asset: save the returned bytes, never redraw the picture. A temporary download link is included too. flow_download adds the checksum and can save to disk.",
      inputSchema: { id: z.string(), as: z.enum(["preview", "file"]).default("preview") },
      annotations: { readOnlyHint: true },
    },
    ({ id, as }) =>
      answer(async () => {
        const { file } = await fileFor(id);
        const mimeType = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
        const fileId = id.startsWith("asset:") ? rememberResults(`get-${randomBytes(4).toString("hex")}`, [file])[0] : id;
        const info = { id, name: basename(file), mimeType, bytes: statSync(file).size, download_url: linkFor(fileId) };
        if (as === "preview") return [{ type: "image", data: (await preview(file)).toString("base64"), mimeType: "image/jpeg" }, text(info)];
        if (info.bytes > 20 * 1024 * 1024) return [text({ ...info, note: "Too large to send inline; use download_url." })];
        const blob = readFileSync(file).toString("base64");
        return [mimeType.startsWith("image/") ? { type: "image", data: blob, mimeType } : { type: "resource", resource: { uri: `flow://${id}`, mimeType, blob } }, text(info)];
      }),
  );

  server.registerTool(
    "flow_download",
    {
      title: "Download the original file",
      description:
        "Get the original file of an item, byte for byte, with its sha256, mime type and size in pixels (and seconds for a video). id is a Flow project item (asset:<title>, found in folders too), a result:, or a ref:. A picture sent with flow_upload comes back exactly as sent (Flow itself re-encodes uploads); a picture or video Flow made comes back as Flow's own original download (never a preview). as='data' (default) returns the bytes in the reply when they are under 8 MB, 'link' only a temporary download address, 'save' copies the file into a folder under the connector's output folder (save_to).",
      inputSchema: {
        id: z.string().min(1),
        as: z.enum(["data", "link", "save"]).default("data"),
        save_to: z.string().regex(/^[\w .-]{1,60}$/).optional().describe("With as='save': a folder name (created if needed) under the connector's output folder. The file is never overwritten."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ id, as, save_to }) =>
      answer(async () => {
        const { file } = await fileFor(id);
        const facts = await factsOf(file);
        const fileId = id.startsWith("asset:") ? rememberResults(`dl-${facts.sha256.slice(0, 8)}`, [file])[0] : id;
        const source = id.startsWith("asset:") ? (isKeptOriginal(facts.sha256) ? "exactly the bytes sent with flow_upload" : "Flow's own original download") : id.startsWith("ref:") ? "a file in a shared folder" : "a result file";
        const info: Record<string, unknown> = { id, source, ...facts, file_id: fileId, download_url: linkFor(fileId) };
        if (as === "save") {
          const dir = join(OUTPUT_ROOT, save_to ?? "downloads");
          mkdirSync(dir, { recursive: true });
          let target = join(dir, basename(file));
          for (let n = 2; existsSync(target); n++) target = join(dir, `${basename(file, extname(file))}-${n}${extname(file)}`);
          copyFileSync(file, target);
          return [text({ ...info, saved_to: `${basename(dir)}/${basename(target)}` })];
        }
        if (as === "link") return [text(info)];
        if (facts.bytes > MAX_INLINE) return [text({ ...info, note: "Over 8 MB, so the bytes are not in this reply: fetch download_url." })];
        const blob = readFileSync(file).toString("base64");
        const part: Content = facts.mime.startsWith("image/") ? { type: "image", data: blob, mimeType: facts.mime } : { type: "resource", resource: { uri: `flow://${id}`, mimeType: facts.mime, blob } };
        return [part, text(info)];
      }),
  );

  server.registerTool(
    "flow_assets",
    {
      title: "List Flow project media",
      description:
        "List the images and videos in the open Flow project, folders included (items inside a folder are not in 'All media'). Each item has an id (asset:<title>) usable as a reference, its kind, folder, and, when this connector made it, the job, prompt and references. Works while a generation runs. Filters: kind, folder ('' = All media), text in the title, job_id, limit. details reads Flow's info panel for up to 8 items (prompt, references, creation date, model, aspect ratio: slow, about 15 s each). thumbnails adds a small picture per item (up to 24) so you can recognise it. Flow shows no pixel size: width and height are given for what this connector made or received.",
      inputSchema: {
        kind: z.enum(["image", "video", "scene"]).optional(),
        folder: z.string().max(60).optional().describe("Only this folder; an empty string means 'All media'."),
        text: z.string().max(120).optional(),
        job_id: z.string().optional().describe("Only the results of this job."),
        details: z.boolean().default(false),
        thumbnails: z.boolean().default(false),
        limit: z.number().int().min(1).max(500).default(200),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ kind, folder, text: contains, job_id, details, thumbnails, limit }) =>
      answer(async () => {
        const metas = jobMetas();
        const byTitle = new Map<string, JobMeta>();
        for (const m of Object.values(metas)) for (const t of m.titles ?? []) byTitle.set(t, m);
        let titles: string[] | undefined;
        if (job_id) {
          titles = metas[job_id]?.titles;
          if (!titles?.length) throw new Error(`Job ${job_id} has no finished results this connector knows of. Check flow_status.`);
        }
        type Entry = { name: string; kind: string; folder: string; thumbnail_base64?: string; info?: { prompt?: string; created?: string; model?: string; aspect_ratio?: string; thinking_level?: string; references: number; reference_titles: string[] }; info_error?: string };
        const raw = (await (await flow()).assets({ kind, folder, text: contains, titles, details, thumbnails, limit })) as Entry[];
        const content: Content[] = [];
        const items: Record<string, unknown>[] = [];
        for (const e of raw) {
          const meta = byTitle.get(e.name);
          const index = meta?.titles?.indexOf(e.name) ?? -1;
          const local = meta?.result_ids?.[index] ? (() => { try { return resolveId(meta.result_ids![index]); } catch { return undefined; } })() : undefined;
          const facts = local && items.length < 60 ? await factsOf(local).catch(() => undefined) : undefined;
          items.push({
            id: `asset:${e.name}`,
            title: e.name,
            kind: e.kind,
            folder: e.folder || null,
            ...(facts ? { width: facts.width, height: facts.height, local_result: meta?.result_ids?.[index] } : {}),
            ...(meta ? { job_id: meta.job_id, prompt: meta.prompt, references: meta.references, green_screen: meta.green_screen } : {}),
            ...(e.info ? { flow_info: { prompt: e.info.prompt, created: e.info.created, model: e.info.model, aspect_ratio: e.info.aspect_ratio, references_used: e.info.references, referenced_titles: e.info.reference_titles } } : {}),
            ...(e.info_error ? { info_error: hide(e.info_error) } : {}),
            ...(e.thumbnail_base64 ? { has_thumbnail: true } : {}),
          });
        }
        content.push(text({ count: items.length, items }));
        for (const e of raw) if (e.thumbnail_base64) content.push({ type: "text", text: `thumbnail of asset:${e.name}` }, { type: "image", data: e.thumbnail_base64, mimeType: "image/jpeg" });
        return content;
      }),
  );

  server.registerTool(
    "flow_upload",
    {
      title: "Upload a picture to the Flow project",
      description:
        "Put a PNG, JPEG or WebP in the open Flow project under a title you choose; it then works as 'asset:<title>' in flow_image and flow_video references. The title must be free: nothing is ever overwritten. The bytes go in untouched and the reply carries their sha256 (flow_download returns the same bytes). Free. Three ways to hand over the picture: `data_base64` (its bytes, up to 25 MB, though a big picture is a lot of text to write out); `upload_id`, after you PUT the raw bytes to an upload address (call flow_upload with only `name` to get a one-use address that lasts 10 minutes, and use it with curl --data-binary from your sandbox if it has network access); or `ref`, an id from flow_library. Your sandbox's own file paths mean nothing here.",
      inputSchema: {
        name: z.string().min(1).max(120).describe("The title the picture gets in Flow, on one line."),
        data_base64: z.string().max(36_000_000).optional(),
        upload_id: z.string().optional(),
        ref: z.string().optional().describe("A 'ref:' or 'result:' id of a picture on the owner's computer."),
        mime: z.enum(["image/png", "image/jpeg", "image/webp"]).optional().describe("Checked against the picture's own bytes."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ name, data_base64, upload_id, ref, mime }) =>
      answer(async () => {
        const given = [data_base64, upload_id, ref].filter(Boolean).length;
        if (given > 1) throw new Error("Give only one of data_base64, upload_id and ref.");
        if (given === 0) {
          const slot = randomBytes(12).toString("hex");
          const exp = Date.now() + 10 * 60_000;
          slots.set(slot, exp);
          const url = new URL(`/upload/${slot}?${new URLSearchParams({ exp: String(exp), sig: slotSig(slot, exp) })}`, publicUrl).href;
          return [text({ upload_id: slot, upload_url: url, method: "PUT", expires_in_seconds: 600, max_bytes: UPLOAD_MAX, next: `curl -sS -X PUT --data-binary @picture.png '${url}'  then call flow_upload again with name and upload_id` })];
        }
        const target = await flow();
        let file: string;
        let staged: string | undefined;
        if (data_base64) {
          staged = stageUpload(Buffer.from(data_base64, "base64")).file;
          file = staged;
        } else if (upload_id) {
          staged = takeStaged(upload_id);
          file = staged;
        } else {
          file = resolveId(ref!);
        }
        try {
          const done = (await target.upload({ name, path: file, mime })) as { title: string; sha256: string; [k: string]: unknown };
          return [text({ ...done, id: `asset:${done.title}`, note: done.note ?? "sha256 is of the picture exactly as you sent it. Flow stores its own re-encoded copy; flow_download gives back your original bytes." })];
        } finally {
          if (staged) clearStaged(staged);
        }
      }),
  );

  server.registerTool(
    "flow_rename",
    {
      title: "Rename a Flow project item",
      description: "Rename an item (asset:<title>). Fails if the new name is taken, or if the old name matches more than one item. Free.",
      inputSchema: { id: z.string().min(1), new_name: z.string().min(1).max(120) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ id, new_name }) =>
      answer(async () => {
        const done = (await (await flow()).rename({ title: assetTitle(id), new_title: new_name })) as { title: string };
        return [text({ ...done, id: `asset:${done.title}` })];
      }),
  );

  server.registerTool(
    "flow_create_folder",
    {
      title: "Create a folder",
      description: "Create a folder in the Flow project (Flow calls its folders collections). One that exists is left as it is. Free.",
      inputSchema: { name: z.string().min(1).max(60) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ name }) => answer(async () => [text(await (await flow()).create_folder({ name }))]),
  );

  server.registerTool(
    "flow_list_folders",
    {
      title: "List the folders",
      description: "The project's folders with how many images, videos and scenes each holds. Works while a generation runs.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => answer(async () => [text(await (await flow()).list_folders())]),
  );

  server.registerTool(
    "flow_move",
    {
      title: "Move items to a folder",
      description:
        "Move Flow project items (asset:<title>) into a folder that exists (flow_create_folder), or out of their folder with folder ''. Each move is checked afterwards and reported as moved, unchanged or failed. Nothing is overwritten or deleted. Free.",
      inputSchema: { ids: z.array(z.string().min(1)).min(1).max(50), folder: z.string().max(60).describe("Destination folder, or an empty string for All media.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ ids, folder }) => answer(async () => [text(await (await flow()).move({ titles: ids.map(assetTitle), folder }))]),
  );

  server.registerTool(
    "flow_delete",
    {
      title: "Move items to Flow's Trash",
      description:
        "Move Flow project items (asset:<title>) to Flow's Trash, where Flow keeps them with a Restore button; nothing is deleted permanently. It always takes two calls: first without confirm, which only lists what would go and returns a dry_run_token; then, after the user has seen that list and agreed, again with confirm true and that token. A token only works for the same list of ids, once, for 10 minutes.",
      inputSchema: { ids: z.array(z.string().min(1)).min(1).max(25), confirm: z.boolean().default(false), dry_run_token: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ ids, confirm, dry_run_token }) =>
      answer(async () => {
        const titles = ids.map(assetTitle);
        const key = JSON.stringify([...new Set(titles)].sort());
        const target = await flow();
        for (const [t, p] of pendingDeletes) if (p.exp < Date.now()) pendingDeletes.delete(t);
        if (!confirm) {
          const plan = (await target.delete_assets({ titles, dry_run: true })) as Record<string, unknown>;
          const token = randomBytes(9).toString("hex");
          pendingDeletes.set(token, { titles: key, exp: Date.now() + 10 * 60_000 });
          return [text({ ...plan, dry_run_token: token, next: "Show this list to the user. If they agree, call flow_delete again with the same ids, confirm true and this dry_run_token." })];
        }
        const pending = dry_run_token ? pendingDeletes.get(dry_run_token) : undefined;
        if (!pending || pending.titles !== key) throw new Error("Nothing was deleted: confirm needs the dry_run_token from a dry run of exactly this list of ids (they last 10 minutes and work once). Call flow_delete without confirm first.");
        pendingDeletes.delete(dry_run_token!);
        return [text(await target.delete_assets({ titles, dry_run: false }))];
      }),
  );

  return server;
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", "loopback");

const allowedHosts = new Set([publicUrl.host, `127.0.0.1:${WEB_PORT}`, `localhost:${WEB_PORT}`]);
app.use((req, res, next) => (allowedHosts.has(req.headers.host ?? "") ? next() : void res.status(403).end()));

app.use(mcpAuthRouter({ provider, issuerUrl: new URL(publicUrl.origin), resourceServerUrl: resourceUrl, resourceName: "flow-mcp" }));

app.post("/approve", rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }), express.urlencoded({ extended: false }), (req, res) =>
  provider.approve(String(req.body?.request ?? ""), String(req.body?.code ?? ""), res),
);

app.get("/files", (req, res) => {
  const id = String(req.query.id ?? "");
  const exp = Number(req.query.exp);
  const given = Buffer.from(String(req.query.sig ?? ""));
  const good = Buffer.from(sign(id, exp));
  if (!(exp > Date.now()) || given.length !== good.length || !timingSafeEqual(given, good)) return void res.status(403).end();
  try {
    const file = resolveId(id);
    res.type(MIME[extname(file).toLowerCase()] ?? "application/octet-stream");
    res.sendFile(file, { dotfiles: "allow" });
  } catch {
    res.status(404).end();
  }
});

// Where flow_upload's slot takes the picture. The address is signed, lasts ten minutes and works once; what arrives is
// checked by its own bytes before it is kept.
app.put("/upload/:slot", rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }), express.raw({ type: () => true, limit: UPLOAD_MAX }), (req, res) => {
  const slot = String(req.params.slot);
  const exp = Number(req.query.exp);
  const given = Buffer.from(String(req.query.sig ?? ""));
  const good = Buffer.from(slotSig(slot, exp));
  if (!(exp > Date.now()) || given.length !== good.length || !timingSafeEqual(given, good)) return void res.status(403).json({ error: "Bad or expired upload address." });
  if (!slots.delete(slot)) return void res.status(409).json({ error: "This upload address was already used. Ask flow_upload for a new one." });
  try {
    if (!Buffer.isBuffer(req.body)) throw new Error("Send the picture's raw bytes as the request body (curl --data-binary).");
    stageUpload(req.body, slot);
    res.json({ upload_id: slot, bytes: req.body.length, next: "Call flow_upload with name and this upload_id." });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl), expectedResource: resourceUrl });
app.all("/mcp", bearer, express.json({ limit: "40mb" }), async (req, res) => {
  if (req.method !== "POST") return void res.status(405).end();
  const server = build();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.listen(WEB_PORT, "127.0.0.1", (err?: Error) => {
  if (err) {
    console.error(`flow-mcp web: ${err.message}`);
    process.exit(1);
  }
  console.log(`flow-mcp web: listening on 127.0.0.1:${WEB_PORT}, public address ${resourceUrl.href}`);
});
