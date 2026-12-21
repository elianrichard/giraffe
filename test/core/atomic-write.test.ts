import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicCreateFile, atomicWriteFile } from "../../src/core/atomic-write.js";

const rng = vi.hoisted(() => ({ first: undefined as number | undefined }));

vi.mock("node:crypto", async (orig) => {
  const actual = await orig<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (n: number) => {
      if (rng.first !== undefined) {
        const b = Buffer.alloc(n, rng.first);
        rng.first = undefined;
  fsHook.dirFsyncCode = undefined;
        return b;
      }
      return actual.randomBytes(n);
    },
  };
});

const fsHook = vi.hoisted(() => ({ dirFsyncCode: undefined as string | undefined }));

vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      if (fsHook.dirFsyncCode !== undefined && actual.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error("injected"), { code: fsHook.dirFsyncCode });
      }
      return actual.fsyncSync(fd);
    },
  };
});

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-atomic-"));
});

afterEach(() => {
  rng.first = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("atomicWriteFile", () => {
  it("writes data and sets mode 0600", () => {
    const target = path.join(dir, ".env");
    atomicWriteFile(target, new TextEncoder().encode("A=1\n"));
    expect(fs.readFileSync(target, "utf8")).toBe("A=1\n");
    if (process.platform !== "win32") {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  it("leaves no temp file after success", () => {
    const target = path.join(dir, ".env");
    atomicWriteFile(target, new TextEncoder().encode("A=1\n"));
    expect(fs.readdirSync(dir)).toEqual([".env"]);
  });

  it("existing file untouched and temp removed when rename fails", () => {
    const target = path.join(dir, "victim");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "keep"), "x");
    expect(() => atomicWriteFile(target, new TextEncoder().encode("SECRET=1"))).toThrow();
    expect(fs.readdirSync(dir)).toEqual(["victim"]);
    expect(fs.readdirSync(target)).toEqual(["keep"]);
  });

  it("refuses to follow an existing temp path", () => {
    const target = path.join(dir, ".env");
    rng.first = 0xab;
    const planted = path.join(dir, `.${path.basename(target)}.${"ab".repeat(8)}.tmp`);
    const outside = path.join(dir, "outside");
    fs.writeFileSync(outside, "untouched");
    fs.symlinkSync(outside, planted);
    atomicWriteFile(target, new TextEncoder().encode("A=1\n"));
    expect(fs.readFileSync(target, "utf8")).toBe("A=1\n");
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
    expect(fs.lstatSync(planted).isSymbolicLink()).toBe(true);
  });

  it("propagates a real I/O error from the directory fsync", () => {
    fsHook.dirFsyncCode = "EIO";
    expect(() => atomicWriteFile(path.join(dir, ".env"), new TextEncoder().encode("A=1\n"))).toThrow(/injected/);
  });

  it("ignores EPERM from the directory fsync", () => {
    fsHook.dirFsyncCode = "EPERM";
    const target = path.join(dir, ".env");
    atomicWriteFile(target, new TextEncoder().encode("A=1\n"));
    expect(fs.readFileSync(target, "utf8")).toBe("A=1\n");
  });
});

describe("atomicCreateFile", () => {
  let d: string;
  beforeEach(() => {
    d = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-create-"));
  });
  afterEach(() => {
    fs.rmSync(d, { recursive: true, force: true });
  });

  it("creates a new file with mode 0600 and leaves no temp file", () => {
    const f = path.join(d, ".env");
    atomicCreateFile(f, new Uint8Array(Buffer.from("A=1\n")));
    expect(fs.readFileSync(f, "utf8")).toBe("A=1\n");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(d)).toEqual([".env"]);
  });

  it("refuses (EEXIST) an existing file and leaves it and the directory untouched", () => {
    const f = path.join(d, ".env");
    fs.writeFileSync(f, "KEEP=1\n");
    expect(() => atomicCreateFile(f, new Uint8Array(Buffer.from("A=1\n")))).toThrow(/EEXIST/);
    expect(fs.readFileSync(f, "utf8")).toBe("KEEP=1\n");
    expect(fs.readdirSync(d)).toEqual([".env"]);
  });
});
