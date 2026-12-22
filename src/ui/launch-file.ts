// The launch code never travels in a process argument: `ps` shows argv to every local user for as long as the opener
// runs, and a sandboxed agent that can run `ps` and reach 127.0.0.1 could exchange the code. Instead the tokenized URL
// goes into a redirect page (mode 0600) in a fresh mkdtemp directory (mode 0700, unguessable name) under the OS temp
// directory, OUTSIDE the project (the project directory is the one place a sandboxed agent shell can certainly read).
// Only the page's file:// URL is handed to the opener.
//
// Residual: a local shell of the same user can still read (or race for) the file while it exists; the agent sandbox's
// read-deny for the project cannot cover it because it lives outside the project. The file is removed after the first
// successful code exchange, after the code's 60 s lifetime, when another launch replaces it, and on close().

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync, writeSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

export interface LaunchFile {
  /** file:// URL of the redirect page: the ONLY thing given to the opener. */
  readonly fileUrl: string;
  /** Deletes the page and its directory. Idempotent; never throws. */
  remove(): void;
}

export class LaunchFileError extends Error {
  constructor() {
    super("could not create the launch page");
    this.name = "LaunchFileError";
  }
}

const escapeHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const inside = (root: string, p: string) => {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** The redirect page's HTML. No script: a meta refresh plus a link, and no Referer leaves the page. */
export function launchHtml(url: string): string {
  const u = escapeHtml(url);
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    `<meta http-equiv="refresh" content="0;url=${u}"><title>giraffe</title></head>` +
    `<body><p><a href="${u}">Open giraffe</a></p></body></html>\n`
  );
}

/**
 * Write the redirect page for `url`. Throws LaunchFileError (fixed text) when the page cannot be created safely,
 * including when the temp directory lies inside `projectRoot`. Never leaves a partial file behind.
 */
export function writeLaunchFile(url: string, projectRoot: string, baseDir: string = tmpdir()): LaunchFile {
  let dir: string | undefined;
  const cleanup = () => {
    if (dir === undefined) return;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  };
  try {
    const base = realpathSync.native(baseDir);
    let root: string;
    try {
      root = realpathSync.native(projectRoot);
    } catch {
      root = projectRoot;
    }
    if (inside(root, base)) throw new LaunchFileError();
    dir = mkdtempSync(join(base, `giraffe-${randomBytes(9).toString("base64url")}-`));
    chmodSync(dir, 0o700);
    const st = lstatSync(dir);
    if (!st.isDirectory() || (st.mode & 0o777) !== 0o700) throw new LaunchFileError();
    const path = join(dir, "open-giraffe.html");
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, launchHtml(url));
    } finally {
      closeSync(fd);
    }
    chmodSync(path, 0o600);
    const made = dir;
    let removed = false;
    return {
      fileUrl: pathToFileURL(path).href,
      remove() {
        if (removed) return;
        removed = true;
        try {
          rmSync(made, { recursive: true, force: true });
        } catch {
          // best effort: nothing the caller can do
        }
      },
    };
  } catch {
    cleanup();
    throw new LaunchFileError(); // fixed text: never a path or the URL
  }
}
