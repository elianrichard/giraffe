import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

const MAX_TEMP_ATTEMPTS = 5;

function openExclusiveTemp(target: string, mode: number): { fd: number; tmp: string } {
  const dir = dirname(target);
  const base = basename(target);
  for (let attempt = 0; attempt < MAX_TEMP_ATTEMPTS; attempt++) {
    const tmp = join(dir, `.${base}.${crypto.randomBytes(8).toString("hex")}.tmp`);
    try {
      return { fd: fs.openSync(tmp, "wx", mode), tmp };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error(`could not create a unique temp file next to ${target}`);
}

// Opening a directory for fsync is not supported everywhere (e.g. Windows): treat these as "unsupported".
const DIR_OPEN_UNSUPPORTED = new Set(["EPERM", "EINVAL", "EACCES", "EISDIR"]);
// fsync on a directory fd may be rejected by the platform; real I/O errors (EIO, ENOSPC, ...) propagate.
const DIR_FSYNC_UNSUPPORTED = new Set(["EPERM", "EINVAL"]);

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

function fsyncDir(dir: string): void {
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch (err) {
    if (DIR_OPEN_UNSUPPORTED.has(codeOf(err) ?? "")) return;
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } catch (err) {
    if (!DIR_FSYNC_UNSUPPORTED.has(codeOf(err) ?? "")) throw err;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // The write is already complete; a failed close of the directory fd must not undo that.
    }
  }
}

/** Atomically replace `path` with `data`: exclusive temp file, fsync, rename. Never logs contents. */
/**
 * `beforeRename`, if given, runs immediately before the rename and can veto it by throwing (nothing is renamed, the
 * temp file is removed). rename(2) replaces the DIRECTORY ENTRY at `path`: a symlink or a hard link there is replaced,
 * never followed, so a link swapped in after the check cannot redirect the write into the file it points at.
 */
export function atomicWriteFile(path: string, data: Uint8Array, mode = 0o600, beforeRename?: () => void): void {
  const { fd, tmp } = openExclusiveTemp(path, mode);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    beforeRename?.();
    fs.renameSync(tmp, path);
    renamed = true;
  } finally {
    if (!renamed) fs.rmSync(tmp, { force: true });
  }
  fsyncDir(dirname(path));
}

/**
 * Create `path` with `data`, failing with EEXIST if anything (even a dangling symlink) is already there.
 * Exclusive AND atomic: the data goes to an exclusive temp file, which is hard-linked to `path`
 * (link(2) refuses to replace an existing name), then the temp name is removed.
 */
export function atomicCreateFile(path: string, data: Uint8Array, mode = 0o600): void {
  const { fd, tmp } = openExclusiveTemp(path, mode);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(tmp, path);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fsyncDir(dirname(path));
}
