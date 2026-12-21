import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile } from "../../src/core/atomicWrite.js";

const rng = vi.hoisted(() => ({ first: undefined as number | undefined }));

vi.mock("node:crypto", async (orig) => {
  const actual = await orig<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (n: number) => {
      if (rng.first !== undefined) {
        const b = Buffer.alloc(n, rng.first);
        rng.first = undefined;
        return b;
      }
      return actual.randomBytes(n);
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
});
