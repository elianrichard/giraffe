import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const MAX_TEMP_ATTEMPTS = 5;

function openExclusiveTemp(target: string, mode: number): { fd: number; tmp: string } {
  const dir = path.dirname(target);
  const base = path.basename(target);
  for (let attempt = 0; attempt < MAX_TEMP_ATTEMPTS; attempt++) {
    const tmp = path.join(dir, `.${base}.${crypto.randomBytes(8).toString("hex")}.tmp`);
    try {
      return { fd: fs.openSync(tmp, "wx", mode), tmp };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error(`could not create a unique temp file next to ${target}`);
}

function fsyncDirBestEffort(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is unsupported on some platforms (e.g. Windows); the data is already durable.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Atomically replace `path` with `data`: exclusive temp file, fsync, rename. Never logs contents. */
export function atomicWriteFile(path_: string, data: Uint8Array, mode = 0o600): void {
  const { fd, tmp } = openExclusiveTemp(path_, mode);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path_);
    renamed = true;
  } finally {
    if (!renamed) fs.rmSync(tmp, { force: true });
  }
  fsyncDirBestEffort(path.dirname(path_));
}
