import { cpSync, renameSync as fsRename, rmSync } from "node:fs";

// fs.renameSync fails with EXDEV when the output folder is on another drive than ~/.flow-mcp (e.g. an NTFS media
// disk). Fall back to copy-then-delete so downloads, captions and assembled films still land there.
export function renameSync(from: string, to: string): void {
  try {
    fsRename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    cpSync(from, to, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
}
