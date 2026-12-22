// `giraffe set <KEY>`: hidden input from a terminal, the same core write path as the browser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readHidden, runSetCommand, type HiddenInput, type SetTerminal } from "../../src/cli/set.js";
import * as copy from "../../src/ui/copy.js";

const hook = vi.hoisted(() => ({ guard: null as null | (() => never), writes: 0 }));
vi.mock("../../src/core/guarded-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/guarded-write.js")>();
  return {
    ...actual,
    guardedWrite: (...a: Parameters<typeof actual.guardedWrite>) => (hook.writes++, hook.guard ? hook.guard() : actual.guardedWrite(...a)),
  };
});

const SENTINEL = "SENTINEL_cli_k3y_value";
let dir: string;
const p = (n: string) => path.join(dir, n);
const read = (n: string) => fs.readFileSync(p(n), "utf8");

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-set-")));
  fs.writeFileSync(p(".env.schema"), "# @defaultSensitive=false\n# @sensitive\nAPI_KEY=\nPORT=3000\nCOMPUTED=concat(a, b)\n");
  fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
  hook.guard = null;
  hook.writes = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function term(answers: Array<string | null | HiddenInput>, isTTY = true): SetTerminal & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    isTTY,
    prompts,
    readSecret: async (prompt): Promise<HiddenInput> => {
      prompts.push(prompt);
      const a = answers.shift() ?? null;
      return a === null ? { status: "cancelled" } : typeof a === "string" ? { status: "value", value: a } : a;
    },
    readLine: async (prompt): Promise<string | null> => {
      prompts.push(prompt);
      const a = answers.shift() ?? null;
      return typeof a === "string" ? a : null;
    },
  };
}
function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) }, out, err };
}

describe("giraffe set", () => {
  it("giraffe set refuses when stdin is not a TTY", async () => {
    const o = io();
    const t = term([SENTINEL], false);
    expect(await runSetCommand(dir, ["API_KEY"], o.io, t)).toBe(2);
    expect(t.prompts).toEqual([]);
    expect(o.err.join("\n")).toMatch(/terminal/);
    expect(read(".env")).toBe("API_KEY=old\n");
  });

  it("saves through the shared core path and prints fixed text naming only the key", async () => {
    const o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, term([SENTINEL]))).toBe(0);
    expect(read(".env")).toBe(`API_KEY=${SENTINEL}\n`);
    expect(o.out).toEqual(["Saved API_KEY."]);
    expect([...o.out, ...o.err].join("\n")).not.toContain(SENTINEL);
    expect(hook.writes).toBe(1);
  });

  it("a value needing quotes asks for confirmation (visible y/N), saved only on yes", async () => {
    let o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, term(["a b", "n"]))).toBe(1);
    expect(read(".env")).toBe("API_KEY=old\n");
    expect(o.out.join("\n")).toContain(copy.QUOTING_WARNING);
    o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, term(["a b", "y"]))).toBe(0);
    expect(read(".env")).toBe("API_KEY='a b'\n");
    expect([...o.out, ...o.err].join("\n")).not.toContain("a b");
  });

  it("refusals print fixed copy and exit 1; err.message never shown; value never shown", async () => {
    const { WriteGuardError } = await vi.importActual<typeof import("../../src/core/guarded-write.js")>("../../src/core/guarded-write.js");
    const cases: Array<[string[], Array<string | null>, string]> = [
      [["COMPUTED"], [SENTINEL], copy.MANAGED],
      [["NOPE"], [SENTINEL], copy.UNKNOWN_KEY],
      [["API_KEY"], [`${SENTINEL}\nx`], copy.NOT_REPRESENTABLE],
    ];
    for (const [args, answers, text] of cases) {
      const o = io();
      expect(await runSetCommand(dir, args, o.io, term(answers))).toBe(1);
      expect(o.err).toEqual([text]);
      expect([...o.out, ...o.err].join("\n")).not.toContain(SENTINEL);
    }
    for (const [code, text] of [
      ["CONCURRENT_MODIFICATION", copy.CONCURRENT],
      ["WRITE_RESTORED", copy.WRITE_RESTORED],
      ["SPAN_DISHONEST", copy.CANT_SAFELY_EDIT],
      ["RESTORE_FAILED", copy.RESTORE_FAILED],
      ["SYMLINK_TARGET", copy.SYMLINK_TARGET],
      ["VALIDATION_FAILED", copy.CANT_SAFELY_EDIT],
    ] as const) {
      hook.guard = () => {
        throw new WriteGuardError(`/x/${SENTINEL}`, SENTINEL, code);
      };
      const o = io();
      expect(await runSetCommand(dir, ["API_KEY"], o.io, term([SENTINEL]))).toBe(1);
      expect(o.err).toEqual([text]);
      expect(o.err.join("")).not.toMatch(/save failed/i);
    }
    const { UnverifiableFileError } = await vi.importActual<typeof import("../../src/core/guarded-write.js")>("../../src/core/guarded-write.js");
    hook.guard = () => {
      throw new UnverifiableFileError(`/x/${SENTINEL}`); // ORIGINAL_UNPARSEABLE
    };
    const o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, term([SENTINEL]))).toBe(1);
    expect(o.err).toEqual([copy.CANT_SAFELY_EDIT]);
    expect(o.err.join("")).not.toContain(SENTINEL);
    expect(read(".env")).toBe("API_KEY=old\n");
  });

  it("a multi-line or control-character input is refused with fixed copy and nothing is written", async () => {
    for (const [answer, text] of [
      [{ status: "multiline" }, copy.MULTILINE_INPUT],
      [{ status: "control" }, copy.INVALID_VALUE],
    ] as const) {
      const o = io();
      expect(await runSetCommand(dir, ["API_KEY"], o.io, term([answer]))).toBe(1);
      expect(o.err).toEqual([text]);
    }
    expect(read(".env")).toBe("API_KEY=old\n");
  });

  it("an unknown or managed key is refused BEFORE prompting (no value is ever read for it)", async () => {
    for (const k of ["NOPE", "COMPUTED"]) {
      const t = term([SENTINEL]);
      expect(await runSetCommand(dir, [k], io().io, t)).toBe(1);
      expect(t.prompts).toEqual([]);
    }
  });

  it("an unreadable layer fails closed (never assumes the key is unset)", async () => {
    fs.writeFileSync(p(".env.local"), "API_KEY=x\n");
    fs.chmodSync(p(".env.local"), 0o000);
    try {
      const o = io();
      expect(await runSetCommand(dir, ["API_KEY"], o.io, term(["v"]))).toBe(1);
      expect(o.err).toEqual([copy.UNREADABLE]);
    } finally {
      fs.chmodSync(p(".env.local"), 0o600);
    }
    expect(read(".env")).toBe("API_KEY=old\n");
  });

  it("bad arguments exit 2; cancelling exits 130 with nothing saved; no schema prints its copy", async () => {
    for (const args of [[], ["A", "B"], ["1BAD"], ["--value=x"]]) expect(await runSetCommand(dir, args, io().io, term(["v"]))).toBe(2);
    const o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, term([null]))).toBe(130);
    expect(read(".env")).toBe("API_KEY=old\n");
    fs.rmSync(p(".env.schema"));
    const n = io();
    expect(await runSetCommand(dir, ["API_KEY"], n.io, term(["v"]))).toBe(1);
    expect(n.err).toEqual([copy.NO_SCHEMA]);
  });

  it("source: the value is never placed in argv or env, never printed", () => {
    const src = fs.readFileSync(path.resolve("src/cli/set.ts"), "utf8");
    expect(src).toMatch(/writeValue\(/);
    expect(src).not.toMatch(/process\.env\[|process\.argv|spawn|exec/);
    expect(src).not.toMatch(/node:readline|from ["']readline/); // no readline, so no history
  });
});

/** A fake TTY stdin: records raw-mode changes; chunks are pushed by the test. */
class FakeTty extends EventEmitter {
  isTTY = true;
  raw: boolean[] = [];
  setRawMode(v: boolean) {
    this.raw.push(v);
    return this;
  }
  setEncoding() {
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
}

describe("readHidden", () => {
  const run = async (chunks: Array<string | number>, quietMs = 30) => {
    const input = new FakeTty();
    const written: string[] = [];
    const output = { write: (s: string) => (written.push(s), true) };
    const pending = readHidden(input as never, output, "Value for API_KEY: ", { quietMs });
    for (const c of chunks) {
      if (typeof c === "number") await new Promise((r) => setTimeout(r, c));
      else input.emit("data", c);
    }
    const result = await pending;
    return { result, written: written.join(""), raw: input.raw, listeners: input.listenerCount("data"), input };
  };

  it("reads without echo, handles backspace, stops at Enter, restores raw mode; bracketed paste on and off", async () => {
    const r = await run(["abc", "\x7f", "d", "\r"]);
    expect(r.result).toEqual({ status: "value", value: "abd" });
    expect(r.written).toBe("\x1b[?2004hValue for API_KEY: \x1b[?2004l\n");
    expect(r.raw).toEqual([true, false]);
    expect(r.listeners).toBe(0);
  });

  it("text after the first Enter (a multi-line paste in one chunk) is REFUSED, never truncated", async () => {
    expect((await run(["line1-secret\nline2-secret\n"])).result).toEqual({ status: "multiline" });
    expect((await run(["\x1b[200~line1\r\nline2\x1b[201~"])).result).toEqual({ status: "multiline" });
  });

  it("input arriving after Enter within the quiet period is drained (never reaches the shell) and refuses", async () => {
    const r = await run(["part1-secret\n", 10, "part2-secret-LEAK\n"], 80);
    expect(r.result).toEqual({ status: "multiline" });
    expect(r.raw).toEqual([true, false]); // cooked mode only after the drain
    expect(r.listeners).toBe(0);
  });

  it("trailing whitespace after Enter (CRLF, a pasted trailing newline) is fine", async () => {
    expect((await run(["secret\r\n"])).result).toEqual({ status: "value", value: "secret" });
    expect((await run(["\x1b[200~secret\n\x1b[201~"])).result).toEqual({ status: "value", value: "secret" });
  });

  it("a pasted value inside bracketed-paste markers is kept exactly", async () => {
    expect((await run(["\x1b[200~s3cr#t $x\x1b[201~\r"])).result).toEqual({ status: "value", value: "s3cr#t $x" });
  });

  it("TAB and other control characters are refused, never silently dropped", async () => {
    expect((await run(["a\tb\r"])).result).toEqual({ status: "control" });
    expect((await run(["a\x01c\r"])).result).toEqual({ status: "control" });
  });

  it("Ctrl-C cancels and still restores raw mode", async () => {
    const r = await run(["abc", "\x03"]);
    expect(r.result).toEqual({ status: "cancelled" });
    expect(r.raw).toEqual([true, false]);
    expect(r.written).not.toContain("abc");
  });

  it("Ctrl-U clears; Ctrl-D on an empty line cancels", async () => {
    expect((await run(["abc\x15xy\n"])).result).toEqual({ status: "value", value: "xy" });
    expect((await run(["\x04"])).result).toEqual({ status: "cancelled" });
  });
});
