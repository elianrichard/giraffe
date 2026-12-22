// ONE secure open for a file that must be a plain, private regular file (the schema). Task 14 fix round 2.
//
// open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK): a symlink at the LAST path component fails the open (ELOOP), and a FIFO
// cannot block it. Then fstat of the OPENED fd: a regular file with exactly one hard link. The bytes are read from that
// same fd, so what is checked is what is read: there is no window between a check and a read.
//
// Platforms without O_NOFOLLOW (Windows): lstat first (no symlink), then open, then fstat, and the fd's dev/ino must
// equal the lstat's. Documented residual: a swap between lstat and open to a file with the same identity cannot happen,
// so the residual is only that a reparse point other than a symlink is not recognised by lstat there.
//
// Not covered: a DIRECTORY in the path swapped for a link (the project root is a real path resolved at discovery).

import * as fs from "node:fs";

/** The file is a link (symbolic, or more than one hard link), or not a regular file. Fixed text, no path. */
export class LinkedFileError extends Error {
  constructor() {
    super("not a single-link regular file");
    this.name = "LinkedFileError";
  }
}

export interface SecureRead {
  bytes: Buffer;
  dev: number;
  ino: number;
}

/**
 * TEST SEAM ONLY (Task 14 fix round 3): lets tests run the swap races deterministically at each step of the read.
 * Production code never sets these; every hook defaults to absent.
 */
export interface SecureReadHooks {
  beforeOpen?: (path: string) => void;
  afterOpen?: (path: string) => void;
  afterRead?: (path: string) => void;
  afterCheck?: (path: string) => void;
}
// No prototype (Task 14 fix round 4): an inherited property can never act as a hook.
export const secureReadHooks: SecureReadHooks = Object.create(null) as SecureReadHooks;

const NOFOLLOW = fs.constants.O_NOFOLLOW as number | undefined;
const NONBLOCK = (fs.constants.O_NONBLOCK as number | undefined) ?? 0;

/** Identity check for an already-opened fd: regular, one link (and, the second time, still the same inode). */
function checkFd(fd: number, same?: fs.Stats): fs.Stats {
  const st = fs.fstatSync(fd);
  if (!st.isFile() || st.nlink !== 1) throw new LinkedFileError();
  if (same && (same.dev !== st.dev || same.ino !== st.ino)) throw new LinkedFileError();
  return st;
}

/**
 * Read `path` through one fd that is proven to be a regular file with one hard link and not a symlink. Throws
 * LinkedFileError for a link, a hard link, a directory or anything not regular; an ENOENT and other errno errors
 * propagate as they are (callers map them to fixed text).
 */
export function readRegularNoFollow(path: string): SecureRead {
  let fd: number;
  let before: fs.Stats | undefined;
  secureReadHooks.beforeOpen?.(path);
  if (NOFOLLOW !== undefined) {
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new LinkedFileError();
      throw e;
    }
  } else {
    before = fs.lstatSync(path);
    if (before.isSymbolicLink() || !before.isFile()) throw new LinkedFileError();
    fd = fs.openSync(path, fs.constants.O_RDONLY);
  }
  try {
    secureReadHooks.afterOpen?.(path);
    const st = checkFd(fd);
    if (before && (before.dev !== st.dev || before.ino !== st.ino)) throw new LinkedFileError();
    const bytes = fs.readFileSync(fd);
    secureReadHooks.afterRead?.(path);
    // Task 14 fix round 3: nlink at the first fstat says nothing about the NAME that was opened. A hard link to a value
    // file renamed over the name before the open, then a regular file renamed over it after, leaves the opened inode
    // at nlink 1. So, AFTER the read: the fd must still be a single-link regular file, and the NAME must now be that
    // same inode (lstat: regular, one link, same dev/ino). If the fd was a value file's inode, then either the name
    // points elsewhere now (inode mismatch) or the inode still has 2 names; only renaming or unlinking the value file
    // itself defeats this, which is an operation on the value file and outside the threat model.
    checkFd(fd, st);
    assertSameFile(path, { dev: st.dev, ino: st.ino });
    const out = { bytes, dev: st.dev, ino: st.ino };
    secureReadHooks.afterCheck?.(path);
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/** lstat identity of `path` now: throws LinkedFileError unless it is the regular single-link file `id`. */
export function assertSameFile(path: string, id: { dev: number; ino: number }): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(path);
  } catch {
    throw new LinkedFileError();
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.dev !== id.dev || st.ino !== id.ino) throw new LinkedFileError();
}
