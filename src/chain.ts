import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { FFMPEG_HINT } from "./platform.js";
import { promisify } from "node:util";

const run = promisify(execFile);
const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";
const FFPROBE = process.env.FLOW_MCP_FFPROBE ?? "ffprobe";

// Saves the final frame of a clip so the next scene can start exactly where this one ended.
export async function extractLastFrame(video: string): Promise<string> {
  const out = video.replace(/\.\w+$/, "") + "-lastframe.jpg";
  try {
    await run(FFMPEG, ["-y", "-sseof", "-0.2", "-i", video, "-update", "1", "-q:v", "2", out]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err);
    throw new Error(`chain_previous needs ffmpeg to grab the previous clip's last frame: ${reason}`);
  }
  return out;
}

// Saves the first frame of a clip, so a new clip can be made to end exactly where that one begins (redoing a middle
// clip with both of its cuts kept invisible).
export async function extractFirstFrame(video: string): Promise<string> {
  const out = video.replace(/\.\w+$/, "") + "-firstframe.jpg";
  try {
    await run(FFMPEG, ["-y", "-i", video, "-frames:v", "1", "-q:v", "2", out]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err);
    throw new Error(`last_frame needs ffmpeg to grab that clip's first frame: ${reason}`);
  }
  return out;
}

// Saves the frame at a chosen second of a clip - where the speech ends, say - so the next clip can start from there
// instead of from dead time at the end. flow_assemble's `trims` then cuts the earlier clip at the same second.
export async function extractFrameAt(video: string, seconds: number): Promise<string> {
  const out = `${video.replace(/\.\w+$/, "")}-frame-${seconds.toFixed(2)}s.jpg`;
  try {
    await run(FFMPEG, ["-y", "-ss", seconds.toFixed(3), "-i", video, "-frames:v", "1", "-q:v", "2", out]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err);
    throw new Error(`first_frame_at needs ffmpeg to grab that frame: ${reason}`);
  }
  return out;
}

// A clip's length in seconds, or undefined when it cannot be read (no ffprobe, not a video).
export async function clipSeconds(video: string): Promise<number | undefined> {
  try {
    const { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]);
    return Number(stdout.trim()) || undefined;
  } catch {
    return undefined;
  }
}

// Cuts [from, to] out of a video into a new .mp4, exact to the frame. Named after the source and the cut, so the same
// request gives the same file.
export async function cutClip(video: string, from: number, to: number, dir: string): Promise<string> {
  const { mtimeMs, size } = statSync(video);
  const key = createHash("sha256").update(`${video}|${mtimeMs}|${size}`).digest("hex").slice(0, 8);
  const out = join(dir, `cut-${key}-${from.toFixed(2)}-${to.toFixed(2)}.mp4`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  const part = out.replace(/\.mp4$/, ".part.mp4");
  try {
    await run(FFMPEG, ["-y", "-ss", from.toFixed(3), "-i", video, "-t", (to - from).toFixed(3), "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", part]);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT})` : String(err).slice(-300);
    throw new Error(`Cutting ${from}-${to} s out of the video failed: ${reason}`);
  }
  renameSync(part, out);
  return out;
}

// Puts the sound of `source` under the picture of `video`, in place. Flow writes a soundtrack of its own for an edited
// clip (a silent source came back with sound, 2026-12-29), which would replace a person's real voice. Returns what
// happened in words, or undefined when the source has no sound to keep.
export async function keepSound(video: string, source: string): Promise<string | undefined> {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", source]);
  if (!stdout.trim()) return undefined;
  const [a, b] = [await clipSeconds(video), await clipSeconds(source)];
  if (a && b && Math.abs(a - b) > 0.5) return `the edit is ${a.toFixed(1)} s and the original ${b.toFixed(1)} s, so Flow's own sound was kept`;
  const part = video.replace(/\.mp4$/, "") + ".part.mp4";
  await run(FFMPEG, ["-y", "-i", video, "-i", source, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", part]);
  renameSync(part, video);
  return "original sound kept";
}
