// Task 14 fix round 2, Critical 1: the schema is read through ONE secure open (O_NOFOLLOW, fstat: regular file, one
// hard link), so a `.env.schema` swapped for a link AFTER project discovery is refused by every reader, and the write
// path can never land in a value file. Deterministic: the swap happens between findProject and the reader.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile } from "../../src/core/atomic-write.js";
import { runCheck } from "../../src/core/check.js";
import { guardedWrite, WriteGuardError } from "../../src/core/guarded-write.js";
import { findProject, NoSchemaError, resolveAllowedPath } from "../../src/core/project.js";
import { loadSchema } from "../../src/core/schema.js";
import { listPendingChanges, submitAiChange } from "../../src/core/schema-edit.js";
import { LinkedFileError, readRegularNoFollow } from "../../src/core/secure-read.js";
import { collectSecrets, listEnvWithNotes } from "../../src/core/status.js";

const SECRET = "Zq8Xv2Lm9Tr4Wp7Ks3Nd6Hy1Bf5Gc0";
const SCHEMA = "# Stripe key\n# @sensitive\nSTRIPE_KEY=\n\n# Port\n# @sensitive=false\nPORT=\n";
// the value file a hostile link points at: its comment would become an AiWritable description if read as the schema
const LOCAL = `# ${SECRET}\nPORT=${SECRET}\n`;
let dir: string;
const p = (n: string) => path.join(dir, n);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-secure-read-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  fs.writeFileSync(p(".env"), "PORT=8080\n");
  fs.writeFileSync(p(".env.local"), LOCAL);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const swaps = {
  symlink: () => {
    fs.rmSync(p(".env.schema"));
    fs.symlinkSync(".env.local", p(".env.schema"));
  },
  hardlink: () => {
    fs.rmSync(p(".env.schema"));
    fs.linkSync(p(".env.local"), p(".env.schema"));
  },
} as const;

describe("readRegularNoFollow", () => {
  it("reads a regular single-link file; refuses a symlink, a hard link, a directory and a FIFO", () => {
    expect(readRegularNoFollow(p(".env.schema")).bytes.toString()).toBe(SCHEMA);
    fs.symlinkSync(".env.schema", p("sym"));
    fs.linkSync(p(".env"), p("hard"));
    fs.mkdirSync(p("adir"));
    for (const n of ["sym", "hard", "adir"]) expect(() => readRegularNoFollow(p(n)), n).toThrow(LinkedFileError);
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [p("fifo")]);
      expect(() => readRegularNoFollow(p("fifo"))).toThrow(LinkedFileError); // never blocks on open
    }
  });
});

for (const [name, swap] of Object.entries(swaps)) {
  describe(`a .env.schema swapped for a ${name} to .env.local AFTER discovery`, () => {
    it("every reader refuses with the fixed NoSchemaError text (or fixed cannot-verify text); the secret never appears", () => {
      const project = findProject(dir);
      swap();
      expect(() => loadSchema(project)).toThrow(NoSchemaError);
      expect(() => listEnvWithNotes(project)).toThrow(NoSchemaError);
      try {
        listEnvWithNotes(project);
      } catch (e) {
        expect((e as Error).message).toBe("The .env.schema here is a link, has more than one hard link, resolves outside the project or is not a regular file, so giraffe will not use it.");
      }
      const r = runCheck(project, { gitignore: false });
      expect(r.cannotVerify).toEqual(["the schema could not be read or parsed"]);
      expect(JSON.stringify(r)).not.toContain(SECRET);
      expect(() => resolveAllowedPath(project, ".env.schema")).toThrow();
      expect(listPendingChanges(project)).toEqual([]);
      collectSecrets(project); // never throws
    });

    it("propose (add) writes nothing into the link target and no snapshot holds the target's bytes", () => {
      const project = findProject(dir);
      swap();
      expect(() => submitAiChange(project, { kind: "add", key: "NEW_KEY", description: "probe", sensitive: true })).toThrow();
      expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL);
      const snaps = p(".giraffe/snapshots");
      if (fs.existsSync(snaps)) for (const f of fs.readdirSync(snaps)) expect(fs.readFileSync(path.join(snaps, f), "utf8")).not.toContain(SECRET);
    });
  });
}

describe("the write path", () => {
  it("guardedWrite with an expected identity refuses when the file at the path is no longer that file", () => {
    const first = readRegularNoFollow(p(".env.schema"));
    // moved aside, not deleted: ext4 can give a deleted file's inode to the very next file, which would then be "the same"
    fs.renameSync(p(".env.schema"), p("moved-aside"));
    fs.writeFileSync(p(".env.schema"), SCHEMA); // same bytes, a different inode
    expect(fs.lstatSync(p(".env.schema")).ino).not.toBe(first.ino);
    let err: unknown;
    try {
      guardedWrite(p(".env.schema"), (o) => ({ bytes: new Uint8Array([...o, 0x0a]), span: { start: 7, oldLines: 0, newLines: 1 } }), {
        identity: { dev: first.dev, ino: first.ino },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WriteGuardError);
    expect((err as WriteGuardError).code).toBe("CONCURRENT_MODIFICATION");
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(SCHEMA);
  });

  it.skipIf(process.platform === "win32")("rename(2) replaces a link at the target name and never writes through it (the lstat->rename residual)", () => {
    fs.symlinkSync(".env.local", p("target"));
    atomicWriteFile(p("target"), new TextEncoder().encode("new\n"));
    expect(fs.lstatSync(p("target")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(p("target"), "utf8")).toBe("new\n");
    expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL); // the link's target is untouched
    fs.linkSync(p(".env.local"), p("hard"));
    atomicWriteFile(p("hard"), new TextEncoder().encode("new\n"));
    expect(fs.readFileSync(p(".env.local"), "utf8")).toBe(LOCAL); // the other hard link keeps the old inode
  });

  it("atomicWriteFile runs the caller's check immediately before the rename, and a failing check renames nothing", () => {
    expect(() =>
      atomicWriteFile(p(".env.schema"), new TextEncoder().encode("x\n"), 0o600, () => {
        throw new Error("changed");
      }),
    ).toThrow();
    expect(fs.readFileSync(p(".env.schema"), "utf8")).toBe(SCHEMA);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});
