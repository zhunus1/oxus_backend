import { lstatSync, mkdirSync } from "node:fs";
import { lstat, opendir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Multer spools large uploads to disk. Reuse a private directory so a restart can reclaim abandoned bodies.
export function taskUploadDirectory() {
  const uid = process.getuid?.();
  const dir = join(tmpdir(), "oxus-crm-task-uploads-" + (uid ?? "service"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))) throw new Error("Unsafe task upload directory");
  return dir;
}
export async function cleanupUploadDirectory(now: Date) {
  const dir = taskUploadDirectory();
  for await (const entry of await opendir(dir)) {
    if (!entry.isFile() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    try {
      const info = await lstat(path);
      if (info.isFile() && info.mtimeMs < now.getTime() - 86400000) await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
