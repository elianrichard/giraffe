// The one value-write path shared by the UI route (POST /api/value) and `giraffe set`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { encodeValue } from "../../src/core/quoting.js";
import { submitAiChange, withStateLock } from "../../src/core/schema-edit.js";
import { findProject, projectAtRoot } from "../../src/core/project.js";
import { writeValue, type ValueWriteResult } from "../../src/core/value-write.js";

// Failure injection: guardedWrite observed / replaced per test (ESM: vi.mock with importActual).
const hook = vi.hoisted(() => ({
  guard: null as null | ((orig: (...a: never[]) => unknown, args: unknown[]) => unknown),
  atomic: [] as Array<() => void>,
}));
vi.mock("../../src/core/guarded-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/guarded-write.js")>();
  return {
    ...actual,
    guardedWrite: (...args: Parameters<typeof actual.guardedWrite>) =>
      hook.guard ? hook.guard(actual.guardedWrite as never, args) : actual.guardedWrite(...args),
  };
});
vi.mock("../../src/core/atomic-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/atomic-write.js")>();
  return {
    ...actual,
    atomicWriteFile: (p: string, d: Uint8Array, mode?: number) => {
      const h = hook.atomic.shift();
      if (h) return h();
      return actual.atomicWriteFile(p, d, mode);
    },
  };
});

const SENTINEL = "SENTINEL_zq9x_value";
const SCHEMA = [
  "# @defaultSensitive=false",
  "",
  "# API key",
  "# @sensitive",
  "API_KEY=",
  "",
  "# Port",
  "PORT=3000",
  "",
  "# Computed",
  "COMPUTED=concat(a, b)",
  "",
  "# Reference",
  "REFD=${PORT}",
  "",
  "NEW_ONE=",
  "",
].join("\n");

let dir: string;
const p = (n: string) => path.join(dir, n);
const read = (n: string) => fs.readFileSync(p(n), "utf8");
const snapshot = () =>
  Object.fromEntries(fs.readdirSync(dir).filter((n) => n.startsWith(".env")).map((n) => [n, fs.readFileSync(p(n)).toString("base64")]));

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-vw-")));
  fs.writeFileSync(p(".env.schema"), SCHEMA);
  hook.guard = null;
  hook.atomic = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (key: unknown, value: unknown, opts: { acknowledged?: boolean; wait?: boolean } = {}) => writeValue(dir, key, value, { wait: false, ...opts });
const refusal = (r: ValueWriteResult) => (r.status === "refused" ? r.code : r.status);

describe("writes", () => {
  it("sets an existing line in place and touches nothing else (byte diff)", () => {
    const before = "# top\nAPI_KEY=old # keep\r\nPORT=1\n";
    fs.writeFileSync(p(".env"), before, { mode: 0o600 });
    const r = write("API_KEY", "newvalue");
    expect(r).toMatchObject({ status: "saved", durable: true, misreadBy: [], created: false, file: ".env" });
    expect(read(".env")).toBe("# top\nAPI_KEY=newvalue # keep\r\nPORT=1\n");
  });

  it("appends a key missing from the value file", () => {
    fs.writeFileSync(p(".env"), "PORT=1\n", { mode: 0o600 });
    expect(write("API_KEY", "abc")).toMatchObject({ status: "saved", created: false });
    expect(read(".env")).toBe("PORT=1\nAPI_KEY=abc\n");
  });

  it("a bare `KEY=` line is set in place, never duplicated", () => {
    fs.writeFileSync(p(".env"), "API_KEY=\nPORT=1\n", { mode: 0o600 });
    expect(write("API_KEY", "abc").status).toBe("saved");
    expect(read(".env")).toBe("API_KEY=abc\nPORT=1\n");
  });

  it("writes to the highest-precedence applied file that defines the key; otherwise appends to .env.local, else .env", () => {
    fs.writeFileSync(p(".env"), "API_KEY=a\nPORT=1\n", { mode: 0o600 });
    fs.writeFileSync(p(".env.local"), "API_KEY=b\n", { mode: 0o600 });
    expect(write("API_KEY", "c")).toMatchObject({ status: "saved", file: ".env.local" });
    expect(read(".env")).toBe("API_KEY=a\nPORT=1\n");
    expect(read(".env.local")).toBe("API_KEY=c\n");
    expect(write("PORT", "2")).toMatchObject({ file: ".env" }); // defined only in .env
    expect(write("NEW_ONE", "x")).toMatchObject({ file: ".env.local" }); // defined nowhere: .env.local
    expect(read(".env.local")).toBe("API_KEY=c\nNEW_ONE=x\n");
  });

  it("an applied environment-specific file that defines the key wins, and is named only by its label", () => {
    fs.writeFileSync(p(".env.schema"), `# @currentEnv=$APP_ENV\n${SCHEMA}APP_ENV=production\n`);
    fs.writeFileSync(p(".env"), "API_KEY=a\n", { mode: 0o600 });
    fs.writeFileSync(p(".env.production"), "API_KEY=p\n", { mode: 0o600 });
    const r = write("API_KEY", "z");
    expect(r).toMatchObject({ status: "saved", file: "an environment-specific value file" });
    expect(read(".env.production")).toBe("API_KEY=z\n");
    expect(read(".env")).toBe("API_KEY=a\n");
  });

  it("the first value with no value file creates .env (mode 0600) through resolveCreatablePath and warns when git does not ignore it", () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const r = write("API_KEY", "abc");
    expect(r).toMatchObject({ status: "saved", created: true, file: ".env" });
    expect(read(".env")).toBe("API_KEY=abc\n");
    expect(fs.statSync(p(".env")).mode & 0o777).toBe(0o600);
    if (r.status === "saved") expect(r.warnings).toEqual([".env is not ignored by git: it may hold secrets and could be committed."]);
    fs.rmSync(p(".env"));
    fs.writeFileSync(p(".gitignore"), ".env\n");
    const r2 = write("API_KEY", "abc");
    if (r2.status === "saved") expect(r2.warnings).toEqual([]);
  });

  it("refuses to create through a symlink or a directory named .env (nothing written)", () => {
    fs.symlinkSync(path.join(os.tmpdir(), "giraffe-nowhere-target"), p(".env"));
    expect(refusal(write("API_KEY", "abc"))).toBe("UNREADABLE"); // a dangling .env link is refused (fail closed)
    expect(fs.existsSync(path.join(os.tmpdir(), "giraffe-nowhere-target"))).toBe(false);
    fs.rmSync(p(".env"));
    fs.mkdirSync(p(".env"));
    expect(refusal(write("API_KEY", "abc"))).toBe("UNREADABLE");
  });

  it("a value needing quotes is not saved until acknowledged, then saved single-quoted", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    const r = write("API_KEY", "a b#c");
    expect(r).toEqual({ status: "needs-ack", misreadBy: ["docker-run"] });
    expect(read(".env")).toBe("API_KEY=old\n");
    expect(write("API_KEY", "a b#c", { acknowledged: true })).toMatchObject({ status: "saved", misreadBy: ["docker-run"] });
    expect(read(".env")).toBe("API_KEY='a b#c'\n");
  });

  it("a value encodeValue cannot represent is refused and the file stays byte-identical (the fallback text is never written)", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
    for (const v of ["line\nbreak", `it's "both" $x`]) {
      expect(encodeValue(v).representable).toBe(false);
      for (const acknowledged of [false, true]) {
        const r = write("API_KEY", v, { acknowledged });
        expect(r).toMatchObject({ status: "refused", code: "NOT_REPRESENTABLE", representable: false });
        expect(read(".env")).toBe("API_KEY=old\n");
      }
    }
  });
});

describe("refusals (nothing written)", () => {
  beforeEach(() => fs.writeFileSync(p(".env"), "API_KEY=old\nPORT=1\n", { mode: 0o600 }));

  it("a key defined twice names both line numbers", () => {
    fs.writeFileSync(p(".env"), "API_KEY=a\nPORT=1\nAPI_KEY=b\n", { mode: 0o600 });
    const before = snapshot();
    expect(write("API_KEY", "x")).toMatchObject({ status: "refused", code: "DUPLICATE", lines: [1, 3], file: ".env" });
    expect(snapshot()).toEqual(before);
  });

  it("managed (function or reference) items are refused", () => {
    const before = snapshot();
    for (const k of ["COMPUTED", "REFD"]) expect(refusal(write(k, "x"))).toBe("MANAGED");
    fs.writeFileSync(p(".env"), "API_KEY=old\nPORT=concat(a,b)\n", { mode: 0o600 });
    expect(refusal(write("PORT", "x"))).toBe("MANAGED"); // managed by its effective value
    expect(read(".env")).toBe("API_KEY=old\nPORT=concat(a,b)\n");
    expect(Object.keys(before)).toContain(".env");
  });

  it("unknown, withheld and malformed keys; invalid values", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\nc2VjcmV0dG9rZW5zZWNyZXR0b2tlbnNlY3JldA==\n", { mode: 0o600 });
    const before = snapshot();
    expect(refusal(write("NOPE", "x"))).toBe("UNKNOWN_KEY");
    expect(refusal(write("c2VjcmV0dG9rZW5zZWNyZXR0b2tlbnNlY3JldA", "x"))).toBe("UNKNOWN_KEY"); // withheld: same as unknown
    for (const k of ["", "1A", "A-B", "a b", "A".repeat(129), 5, null, undefined, ["A"]]) expect(refusal(write(k, "x"))).toBe("INVALID_KEY");
    for (const v of [5, null, undefined, {}, "a\0b", "x".repeat(64 * 1024 + 1)]) expect(refusal(write("API_KEY", v))).toBe("INVALID_VALUE");
    expect(snapshot()).toEqual(before);
  });

  it("no schema, and a refused schema, have their own codes", () => {
    fs.rmSync(p(".env.schema"));
    expect(refusal(write("API_KEY", "x"))).toBe("NO_SCHEMA");
    fs.symlinkSync("/etc/hosts", p(".env.schema"));
    expect(refusal(write("API_KEY", "x"))).toBe("NO_SCHEMA_REFUSED");
  });

  it("fails closed when a layer cannot be read or parsed: never assumes unset, never falls back to an older layer", () => {
    fs.writeFileSync(p(".env.local"), 'API_KEY="unterminated\n', { mode: 0o600 });
    const before = snapshot();
    const r = write("API_KEY", "x");
    expect(["CANT_SAFELY_EDIT", "UNREADABLE"]).toContain(refusal(r));
    expect(snapshot()).toEqual(before);
    fs.writeFileSync(p(".env.local"), "OTHER=1\n");
    fs.chmodSync(p(".env.local"), 0o000);
    expect(refusal(write("API_KEY", "x"))).toBe("UNREADABLE");
    fs.chmodSync(p(".env.local"), 0o600);
  });

  it("a value file that is a link leaving the project fails closed", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-out-"));
    try {
      fs.writeFileSync(path.join(outside, "x"), "API_KEY=zzz\n");
      fs.symlinkSync(path.join(outside, "x"), p(".env.local"));
      expect(refusal(write("API_KEY", "x"))).toBe("UNREADABLE");
      expect(read(".env")).toBe("API_KEY=old\nPORT=1\n");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("an unparseable original maps to ORIGINAL_UNPARSEABLE / CANT_SAFELY_EDIT, never a write", () => {
    hook.guard = () => {
      throw new (class UnverifiableFileError extends Error {
        readonly code = "ORIGINAL_UNPARSEABLE";
      })("giraffe can't safely edit this file: /x");
    };
    // the mock throws a look-alike: it must still be mapped to fixed text, never forwarded
    const r = write("API_KEY", "x");
    expect(r.status).toBe("refused");
    expect(JSON.stringify(r)).not.toContain("/x");
  });

  it("maps every guard error code to its own refusal code, never err.message", async () => {
    const { WriteGuardError, UnverifiableFileError } = await vi.importActual<typeof import("../../src/core/guarded-write.js")>("../../src/core/guarded-write.js");
    const cases: Array<[() => never, string]> = [
      [() => { throw new WriteGuardError(`/p/${SENTINEL}`, SENTINEL, "SPAN_DISHONEST"); }, "SPAN_DISHONEST"],
      [() => { throw new WriteGuardError(`/p/${SENTINEL}`, SENTINEL, "VALIDATION_FAILED"); }, "VALIDATION_FAILED"],
      [() => { throw new WriteGuardError(`/p/${SENTINEL}`, SENTINEL, "CONCURRENT_MODIFICATION"); }, "CONCURRENT_MODIFICATION"],
      [() => { throw new WriteGuardError(`/p/${SENTINEL}`, SENTINEL, "WRITE_RESTORED"); }, "WRITE_RESTORED"],
      [() => { throw new WriteGuardError(`/p/${SENTINEL}`, SENTINEL, "RESTORE_FAILED"); }, "RESTORE_FAILED"],
      [() => { throw new WriteGuardError(`/p/${SENTINEL}`, SENTINEL, "SYMLINK_TARGET"); }, "SYMLINK_TARGET"],
      [() => { throw new WriteGuardError(`/p/${SENTINEL}`, SENTINEL, "READ_FAILED"); }, "READ_FAILED"],
      [() => { throw new UnverifiableFileError(`/p/${SENTINEL}`); }, "ORIGINAL_UNPARSEABLE"],
      [() => { throw Object.assign(new Error(`EIO ${SENTINEL}`), { code: "EIO" }); }, "WRITE_FAILED"],
      [() => { throw new TypeError(SENTINEL); }, "FAILED"],
    ];
    for (const [thrower, code] of cases) {
      hook.guard = thrower;
      const r = write("API_KEY", SENTINEL);
      expect(refusal(r), code).toBe(code);
      expect(JSON.stringify(r)).not.toContain(SENTINEL);
    }
    expect(read(".env")).toBe("API_KEY=old\nPORT=1\n");
  });

  it("a real failed write that the guard restores reports WRITE_RESTORED; durable:false is reported as saved but not durable", () => {
    // first atomic write lands something else then throws; the guard restores the original
    hook.atomic.push(() => {
      fs.writeFileSync(p(".env"), "garbage\n");
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    expect(refusal(write("API_KEY", "new1"))).toBe("WRITE_RESTORED");
    expect(read(".env")).toBe("API_KEY=old\nPORT=1\n");
    hook.atomic.push(() => {
      fs.writeFileSync(p(".env"), "API_KEY=new2\nPORT=1\n");
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    expect(write("API_KEY", "new2")).toMatchObject({ status: "saved", durable: false });
  });
});

describe("the lock", () => {
  beforeEach(() => fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 }));

  it("the read-classify-write runs holding .giraffe/lock", () => {
    let heldDuringWrite = false;
    hook.guard = (orig, args) => {
      heldDuringWrite = fs.existsSync(p(".giraffe/lock"));
      return orig(...(args as never[]));
    };
    expect(write("API_KEY", "new").status).toBe("saved");
    expect(heldDuringWrite).toBe(true);
    expect(fs.existsSync(p(".giraffe/lock"))).toBe(false);
  });

  it("interleaving: while a schema edit holds the lock a value write is BUSY at once (wait:false) and writes nothing", () => {
    const project = findProject(dir);
    let inner: ValueWriteResult | undefined;
    const t0 = Date.now();
    withStateLock(project, () => {
      inner = write("API_KEY", "new");
    });
    expect(Date.now() - t0).toBeLessThan(300);
    expect(inner && refusal(inner)).toBe("BUSY");
    expect(read(".env")).toBe("API_KEY=old\n");
  });

  it("interleaving: a value write and an AI schema edit never overlap (the AI's classification sees the value)", () => {
    // The AI edit runs with the value-write holding the lock: it must wait, then fail LOCKED, rather than classify
    // against a value file that is about to change.
    let aiOutcome = "";
    hook.guard = (orig, args) => {
      try {
        submitAiChange(projectAtRoot(dir), { kind: "set-sensitive", key: "API_KEY", sensitive: false });
        aiOutcome = "ran";
      } catch (e) {
        aiOutcome = (e as { code?: string }).code ?? "other";
      }
      return orig(...(args as never[]));
    };
    expect(write("API_KEY", "new").status).toBe("saved");
    expect(aiOutcome).toBe("LOCKED");
  });

  it("wait:true (giraffe set) waits for the lock, then reports BUSY", () => {
    fs.mkdirSync(p(".giraffe"), { mode: 0o700 });
    fs.writeFileSync(p(".giraffe/lock"), `${process.pid} ${Date.now()} other`, { mode: 0o600 });
    const t0 = Date.now();
    expect(refusal(writeValue(dir, "API_KEY", "x", { wait: true }))).toBe("BUSY");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_400);
    expect(read(".env")).toBe("API_KEY=old\n");
  });
});

describe("prototype-named keys", () => {
  it("__proto__ and constructor are ordinary keys", () => {
    fs.writeFileSync(p(".env.schema"), "# @defaultSensitive=false\n__proto__=\nconstructor=\n");
    expect(write("__proto__", "pv")).toMatchObject({ status: "saved", created: true });
    expect(write("constructor", "cv").status).toBe("saved");
    expect(read(".env")).toBe("__proto__=pv\nconstructor=cv\n");
    expect(refusal(write("toString", "x"))).toBe("UNKNOWN_KEY");
    expect(refusal(write("hasOwnProperty", "x"))).toBe("UNKNOWN_KEY");
  });
});

describe("hygiene", () => {
  it("no result ever carries the submitted value", () => {
    fs.writeFileSync(p(".env"), "API_KEY=old\nAPI_KEY=dup\n", { mode: 0o600 });
    const outs = [
      write("API_KEY", SENTINEL),
      write("NOPE", SENTINEL),
      write("COMPUTED", SENTINEL),
      write("API_KEY", `${SENTINEL}\n`),
      write("PORT", `${SENTINEL} x`),
    ];
    for (const r of outs) expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  it("the module writes only through guardedWrite (no fs writes of its own)", () => {
    const src = fs.readFileSync(path.resolve("src/core/value-write.ts"), "utf8");
    expect(src).not.toMatch(/writeFile|appendFile|atomicWriteFile|atomicCreateFile|createWriteStream|rename\(|unlink|rmSync/);
    expect(src).toMatch(/guardedWrite\(/);
    expect(src).toMatch(/resolveCreatablePath\(/);
  });
});
