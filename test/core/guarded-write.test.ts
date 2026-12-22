import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  guardedWrite,
  parsedMapValidator,
  UnverifiableFileError,
  WriteGuardError,
} from "../../src/core/guarded-write.js";
import { appendKey, renameKey, setLiteralValue, type EditResult } from "../../src/core/line-editor.js";
import { encodeValue } from "../../src/core/quoting.js";

// Failure injection: by default atomicWriteFile is the real one. A hook may replace one call.
const hook = vi.hoisted(() => ({
  next: [] as Array<(path: string, data: Uint8Array) => void>,
  calls: [] as Array<{ path: string; data: Uint8Array }>,
  real: undefined as unknown as (path: string, data: Uint8Array) => void,
}));

vi.mock("../../src/core/atomic-write.js", async (orig) => {
  const actual = await orig<typeof import("../../src/core/atomic-write.js")>();
  hook.real = actual.atomicWriteFile;
  return {
    ...actual,
    atomicWriteFile: (p: string, data: Uint8Array, mode?: number) => {
      hook.calls.push({ path: p, data: new Uint8Array(data) });
      const h = hook.next.shift();
      if (h) return h(p, data);
      return actual.atomicWriteFile(p, data, mode);
    },
  };
});

const SECRET = "hunter2-PLANTED-SECRET";
let dir: string;
let file: string;

const bytes = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
const read = () => fs.readFileSync(file);
const put = (content: string | Uint8Array) => {
  fs.writeFileSync(file, content);
  return Buffer.from(fs.readFileSync(file));
};
/** The `code` of the error `fn` throws (fails the test when it does not throw). */
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  throw new Error("expected a throw");
};
const eio = () => Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-guard-"));
  file = path.join(dir, ".env");
  hook.next = [];
  hook.calls = [];
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("guardedWrite: span honesty", () => {
  it("writes when only the reported span changed", () => {
    put("A=old\nB=keep\nC=keep\n");
    const res = guardedWrite(file, (o) => setLiteralValue(o, "A", "new"));
    expect(res).toEqual({ durable: true });
    expect(read().toString()).toBe("A=new\nB=keep\nC=keep\n");
  });

  it("a 3-line value replaced by a 1-line value passes (line count changes)", () => {
    put('A="l1\nl2\nl3"\nB=keep\n');
    guardedWrite(file, (o) => setLiteralValue(o, "A", "one"));
    expect(read().toString()).toBe("A=one\nB=keep\n");
  });

  it("appendKey results pass", () => {
    put("A=1\nB=2\n");
    guardedWrite(file, (o) => appendKey(o, "C", "3"));
    expect(read().toString()).toBe("A=1\nB=2\nC=3\n");

    put("A=1\nB=2"); // no final newline: the previous last line is part of the span
    guardedWrite(file, (o) => appendKey(o, "C", "3"));
    expect(read().toString()).toBe("A=1\nB=2\nC=3\n");

    put("A=1\r\nB=2\r\n");
    guardedWrite(file, (o) => appendKey(o, "C", "3"));
    expect(read().toString()).toBe("A=1\r\nB=2\r\nC=3\r\n");
  });

  it("renameKey and a BOM-prefixed file pass", () => {
    const original = put(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("A=1\nB=2\n")]));
    guardedWrite(file, (o) => renameKey(o, "A", "Z"));
    expect(read().equals(Buffer.concat([original.subarray(0, 3), Buffer.from("Z=1\nB=2\n")]))).toBe(true);
  });

  it("throws WriteGuardError and leaves the file untouched when any byte outside the span differs", () => {
    const original = put("A=old\nB=keep\nC=keep\n");
    // Honest span for line 0, but line 2 is changed too.
    const sneaky = (): EditResult => ({
      bytes: bytes("A=new\nB=keep\nC=EVIL\n"),
      span: { start: 0, oldLines: 1, newLines: 1 },
    });
    expect(() => guardedWrite(file, sneaky)).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
    expect(hook.calls).toEqual([]);
  });

  it.each([
    ["span lies about its length", { start: 0, oldLines: 1, newLines: 2 }],
    ["span starts in the wrong place", { start: 1, oldLines: 1, newLines: 1 }],
    ["span is out of range", { start: 9, oldLines: 1, newLines: 1 }],
    ["span is negative", { start: -1, oldLines: 1, newLines: 1 }],
    ["span is not an integer", { start: 0.5, oldLines: 1, newLines: 1 }],
  ])("rejects a dishonest span: %s", (_name, span) => {
    const original = put("A=old\nB=keep\n");
    expect(() => guardedWrite(file, () => ({ bytes: bytes("A=new\nB=keep\n"), span }))).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
  });

  it("rejects a result that drops or adds a BOM", () => {
    const original = put(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("A=1\n")]));
    expect(() =>
      guardedWrite(file, () => ({ bytes: bytes("A=2\n"), span: { start: 0, oldLines: 1, newLines: 1 } })),
    ).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
  });

  it("an edit that throws its own typed error propagates and writes nothing", () => {
    const original = put("A=1\n");
    expect(() => guardedWrite(file, (o) => setLiteralValue(o, "MISSING", "x"))).toThrow(/key not found/);
    expect(read().equals(original)).toBe(true);
    expect(hook.calls).toEqual([]);
  });

  it("property: honest random edits are accepted, dishonest ones rejected", () => {
    let seed = 0x9e3779b9;
    const rnd = (n: number) => {
      // mulberry32
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const mkLines = () =>
      Array.from({ length: 1 + rnd(8) }, () => `K${rnd(50)}=${"x".repeat(rnd(4))}${rnd(100)}\n`);
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 300; i++) {
      const lines = mkLines();
      const original = put(lines.join(""));
      const start = rnd(lines.length + 1);
      const oldLines = rnd(Math.min(3, lines.length - start) + 1);
      const repl = Array.from({ length: rnd(3) }, () => `N${rnd(50)}=${rnd(100)}\n`);
      const out = [...lines.slice(0, start), ...repl, ...lines.slice(start + oldLines)];
      const honest = { start, oldLines, newLines: repl.length };
      const dishonest = rnd(2) === 1;
      const span = dishonest
        ? { ...honest, [(["start", "oldLines", "newLines"] as const)[rnd(3)]!]: 99 }
        : honest;
      // Dishonest variant 2: honest span but an extra change outside it.
      let result = out.join("");
      let truthfullyDishonest = dishonest;
      if (!dishonest && lines.length > 1 && rnd(3) === 0) {
        const outside = out.findIndex((_, idx) => idx < start || idx >= start + repl.length);
        if (outside >= 0) {
          const tweaked = [...out];
          tweaked[outside] = "TWEAKED=1\n";
          result = tweaked.join("");
          truthfullyDishonest = true;
        }
      }
      const attempt = () => guardedWrite(file, () => ({ bytes: bytes(result), span }));
      if (truthfullyDishonest) {
        expect(attempt).toThrow(WriteGuardError);
        expect(read().equals(original)).toBe(true);
        rejected++;
      } else {
        attempt();
        expect(read().toString()).toBe(result);
        accepted++;
      }
    }
    expect(accepted).toBeGreaterThan(50);
    expect(rejected).toBeGreaterThan(50);
  });
});

describe("guardedWrite: opts.validate", () => {
  it("throws when opts.validate rejects the result (for example it no longer parses as a schema/value file)", () => {
    const original = put("A=old\nB=keep\n");
    const validate = vi.fn((_bytes: Uint8Array) => {
      throw new Error(`no longer parses ${SECRET}`);
    });
    expect(() => guardedWrite(file, (o) => setLiteralValue(o, "A", "new"), { validate })).toThrow(WriteGuardError);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(Buffer.from(validate.mock.calls[0]![0] as unknown as Uint8Array).toString()).toBe("A=new\nB=keep\n");
    expect(read().equals(original)).toBe(true);
  });

  it("a validator that passes lets the write through", () => {
    put("A=old\n");
    guardedWrite(file, (o) => setLiteralValue(o, "A", "new"), { validate: () => {} });
    expect(read().toString()).toBe("A=new\n");
  });
});

describe("parsedMapValidator", () => {
  const run = (key: string, text: string, value: string) => {
    const edit = (o: Uint8Array) => setLiteralValue(o, key, text);
    const o = new Uint8Array(read());
    guardedWrite(file, edit, { validate: parsedMapValidator(o, { set: key, value }) });
  };

  it("accepts a plain set", () => {
    put("A=old\nB=secret\n# note\nC=1\n");
    run("A", "new", "new");
    expect(read().toString()).toBe("A=new\nB=secret\n# note\nC=1\n");
  });

  it("writing 007, true and 1.0 through guardedWrite with the validator on succeeds", () => {
    for (const v of ["007", "true", "1.0", "null", "0x1F", "1e3"]) {
      put("A=old\nB=keep\n");
      const enc = encodeValue(v);
      expect(enc.representable).toBe(true);
      run("A", enc.text, v);
      expect(read().toString()).toBe(`A=${enc.text}\nB=keep\n`);
    }
  });

  it("the encoder and the guard agree on every value the encoder calls representable", () => {
    const samples = ["007", "true", "1.0", "a b", "it's", "x#y", "$HOME", "a\\b", "'q'", '"dq"', "", " lead", "=", "a=b"];
    for (const v of samples) {
      const enc = encodeValue(v);
      if (!enc.representable) continue;
      put("A=old\nB=keep\n");
      run("A", enc.text, v);
    }
  });

  it("repro: a value the editor accepts but varlock reads as swallowing B throws WriteGuardError and changes nothing", () => {
    const original = put("A=old\nB=secret\n# it' \nC=1\n");
    const bad = "'abc\\'";
    // The editor alone accepts it...
    expect(() => setLiteralValue(original, "A", bad)).not.toThrow();
    // ...the guard does not.
    expect(() => run("A", bad, "abc'")).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
  });

  it('a value that makes the whole file unparseable ("\\"\\\\") throws WriteGuardError', () => {
    const original = put("A=old\nB=keep\n");
    expect(() => run("A", '"\\"\\\\"', '"\\')).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
  });

  it("existing file where editor and parser disagree on quote extent (A='x\\' + more keys): fails closed", () => {
    // Parser rejects the original outright: the guard cannot verify, so it refuses distinctly.
    const original = put("A='x\\'\nB=secret\nC=1\n");
    expect(() => run("A", "new", "new")).toThrow(UnverifiableFileError);
    expect(read().equals(original)).toBe(true);
    expect(hook.calls).toEqual([]);
  });

  it("existing file the parser DOES read differently from the editor: the set fails closed", () => {
    // Parser reads A as "x'\nB=secret\n# it" and C=1; the editor thinks A, B, C are separate lines.
    const original = put("A='x\\'\nB=secret\n# it' \nC=1\n");
    expect(() => run("A", "new", "new")).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
  });

  it("original unparseable: distinct refusal error, never skips the check, file byte-identical", () => {
    const original = put("A='x\\'\nB=1\n"); // the editor sees a closed quote, the parser rejects the file
    let caught: unknown;
    try {
      guardedWrite(file, (o) => appendKey(o, "C", "3"), {
        validate: parsedMapValidator(new Uint8Array(read()), { added: "C", value: "3" }),
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnverifiableFileError);
    expect(caught).not.toBeInstanceOf(WriteGuardError);
    expect((caught as UnverifiableFileError).code).toBe("ORIGINAL_UNPARSEABLE");
    expect((caught as WriteGuardError).message).toContain(file);
    expect(read().equals(original)).toBe(true);
  });

  it("duplicated B: editing A while one B is swallowed throws WriteGuardError", () => {
    const original = put("A=old\nB=1\nB=2\nC=3\n");
    // Force a swallow: the new A value opens a quote the editor thinks is closed (apostrophe on
    // the comment line later closes it for the parser), so the parser loses one B.
    const o = new Uint8Array(original);
    const swallow = () =>
      ({
        bytes: bytes("A='x\nB=1\n# it'\nB=2\nC=3\n"),
        span: { start: 0, oldLines: 2, newLines: 3 }, // honest: lines A and B=1 become three lines
      }) satisfies EditResult;
    // The key set {A,B,C} is unchanged (and a Map would show B=2 as before): only the ordered list reveals the swallow.
    expect(codeOf(() => guardedWrite(file, swallow, { validate: parsedMapValidator(o, { set: "A", value: "x\nB=1\n# it" }) }))).toBe("VALIDATION_FAILED");
    expect(read().equals(original)).toBe(true);

    // And the honest edit of a file with duplicates passes.
    guardedWrite(file, (b) => setLiteralValue(b, "A", "new"), {
      validate: parsedMapValidator(o, { set: "A", value: "new" }),
    });
    expect(read().toString()).toBe("A=new\nB=1\nB=2\nC=3\n");
  });

  it("duplicate swallow where only a duplicate vanishes (key set identical) is caught", () => {
    const original = put("A=old\nB=1\nB=2\n");
    const o = new Uint8Array(original);
    // Drop the FIRST B: a Map (last wins) would still see B=2 and call it equal.
    const dropsFirstB = () => ({ bytes: bytes("A=old\nB=2\n"), span: { start: 1, oldLines: 1, newLines: 0 } });
    expect(codeOf(() => guardedWrite(file, dropsFirstB, { validate: parsedMapValidator(o, { set: "A", value: "old" }) }))).toBe("VALIDATION_FAILED");
    expect(read().equals(original)).toBe(true);
  });

  it("add and rename: the key set changes by exactly the intended change", () => {
    const original = put("A=1\nB=2\n");
    const o = new Uint8Array(original);
    guardedWrite(file, (b) => appendKey(b, "C", "3"), { validate: parsedMapValidator(o, { added: "C", value: "3" }) });
    expect(read().toString()).toBe("A=1\nB=2\nC=3\n");

    const o2 = new Uint8Array(read());
    guardedWrite(file, (b) => renameKey(b, "A", "Z"), { validate: parsedMapValidator(o2, { renamed: ["A", "Z"] }) });
    expect(read().toString()).toBe("Z=1\nB=2\nC=3\n");

    // unintended extra key
    const o3 = new Uint8Array(read());
    expect(() =>
      guardedWrite(file, (b) => appendKey(b, "D", "4"), { validate: parsedMapValidator(o3, { added: "E", value: "4" }) }),
    ).toThrow(WriteGuardError);
    // wrong value for the added key
    expect(() =>
      guardedWrite(file, (b) => appendKey(b, "D", "4"), { validate: parsedMapValidator(o3, { added: "D", value: "5" }) }),
    ).toThrow(WriteGuardError);
    expect(read().toString()).toBe("Z=1\nB=2\nC=3\n");
  });

  it("removed: only the intended entry may disappear", () => {
    put("A=1\nB=2\nC=3\n");
    const o = new Uint8Array(read());
    const drop = (line: number) => () => {
      const lines = ["A=1\n", "B=2\n", "C=3\n"];
      lines.splice(line, 1);
      return { bytes: bytes(lines.join("")), span: { start: line, oldLines: 1, newLines: 0 } };
    };
    expect(() => guardedWrite(file, drop(0), { validate: parsedMapValidator(o, { removed: "B" }) })).toThrow(WriteGuardError);
    guardedWrite(file, drop(1), { validate: parsedMapValidator(o, { removed: "B" }) });
    expect(read().toString()).toBe("A=1\nC=3\n");
  });

  it("a set whose parsed value differs from the intended plaintext is rejected", () => {
    const original = put("A=old\n");
    expect(() => run("A", "'new'", "something else")).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
  });

  it("non-static values are compared structurally, never skipped", () => {
    const base = "A=old\nB=exec('echo hi')\nC=${X}/p\nD=concat(a,ref(E))\nE=1\n";
    const original = put(base);
    const o = new Uint8Array(original);
    const v = parsedMapValidator(o, { set: "A", value: "new" });

    // honest edit with function-call values around passes
    guardedWrite(file, (b) => setLiteralValue(b, "A", "new"), { validate: v });
    expect(read().toString()).toBe(base.replace("A=old", "A=new"));

    for (const [name, line, replacement] of [
      ["exec argument changed", 1, "B=exec('echo EVIL')\n"],
      ["function name changed", 1, "B=ref('echo hi')\n"],
      ["function replaced by static text", 1, "B=exec\n"],
      ["interpolation target changed", 2, "C=${Y}/p\n"],
      ["nested ref changed", 3, "D=concat(a,ref(F))\n"],
    ] as const) {
      put(base.replace("A=old", "A=new"));
      const lines = read().toString().split(/(?<=\n)/);
      lines[line] = replacement;
      const bad = () => ({ bytes: bytes(lines.join("")), span: { start: line, oldLines: 1, newLines: 1 } });
      const before = read();
      expect(codeOf(() => guardedWrite(file, bad, { validate: parsedMapValidator(o, { set: "A", value: "new" }) })), name).toBe(
        "VALIDATION_FAILED",
      );
      expect(read().equals(before), name).toBe(true);
    }
  });

  it("covers decorators and descriptions, not just values", () => {
    const base = "# the A key\n# @sensitive=false @type=string(minLength=3)\nA=old\nB=1\n";
    put(base);
    const o = new Uint8Array(read());
    const cases: Array<[string, string]> = [
      ["decorator dropped", "# the A key\nA=old\nB=1\n"],
      ["decorator value changed", "# the A key\n# @sensitive=true @type=string(minLength=3)\nA=old\nB=1\n"],
      ["decorator args changed", "# the A key\n# @sensitive=false @type=string(minLength=4)\nA=old\nB=1\n"],
      ["description changed", "# other\n# @sensitive=false @type=string(minLength=3)\nA=old\nB=1\n"],
    ];
    for (const [name, text] of cases) {
      put(base);
      const bad = () => ({ bytes: bytes(text), span: { start: 0, oldLines: 3, newLines: text.split("\n").length - 2 } });
      expect(
        () => guardedWrite(file, bad, { validate: parsedMapValidator(o, { set: "A", value: "old" }) }),
        name,
      ).toThrow(WriteGuardError);
      expect(read().toString(), name).toBe(base);
    }
  });

  it("a BOM on the original or the result does not confuse the parse", () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    put(Buffer.concat([bom, Buffer.from("A=old\nB=1\n")]));
    const o = new Uint8Array(read());
    guardedWrite(file, (b) => setLiteralValue(b, "A", "new"), { validate: parsedMapValidator(o, { set: "A", value: "new" }) });
    expect(read().subarray(3).toString()).toBe("A=new\nB=1\n");
  });

  it("an extra entry appended next to the intended set is rejected (length check)", () => {
    const original = put("A=old\n");
    const extra = () => ({ bytes: bytes("A=new\nEVIL=1\n"), span: { start: 0, oldLines: 1, newLines: 2 } });
    const v = parsedMapValidator(new Uint8Array(original), { set: "A", value: "new" });
    expect(codeOf(() => guardedWrite(file, extra, { validate: v }))).toBe("VALIDATION_FAILED");
    expect(read().equals(original)).toBe(true);
  });

  it("the bare word `undefined` is not the text \"undefined\": the encoder quotes it and the guard compares it as text", () => {
    const enc = encodeValue("undefined");
    expect(enc.representable).toBe(true);
    expect(enc.text).not.toBe("undefined");
    put("A=old\nB=1\n");
    run("A", enc.text, "undefined");
    expect(read().toString()).toBe(`A=${enc.text}\nB=1\n`);

    // Writing the bare word would lose the value (the parser reads JS undefined): refused.
    const original = put("A=old\nB=1\n");
    expect(codeOf(() => run("A", "undefined", "undefined"))).toBe("VALIDATION_FAILED");
    expect(read().equals(original)).toBe(true);
  });

  it("a decorator rewritten from the string \"false\" to the boolean false is rejected (types are compared)", () => {
    const base = '# @sensitive="false" @required="true"\nA=1\nB=2\n';
    for (const rewritten of ["# @sensitive=false @required=\"true\"\n", "# @sensitive=\"false\" @required=true\n"]) {
      const original = put(base);
      const o = new Uint8Array(original);
      const bad = () => ({ bytes: bytes(rewritten + "A=1\nB=2\n"), span: { start: 0, oldLines: 1, newLines: 1 } });
      expect(codeOf(() => guardedWrite(file, bad, { validate: parsedMapValidator(o, { set: "B", value: "2" }) }))).toBe("VALIDATION_FAILED");
      expect(read().equals(original)).toBe(true);
    }
  });

  it("an appended key cannot inherit a trailing decorator comment", () => {
    for (const tail of ["# @sensitive=false\n", "# @sensitive=false\n# OLD=x\n", "\n# @sensitive=false\n"]) {
      const original = put(`A=1\n${tail}`);
      const o = new Uint8Array(original);
      const v = parsedMapValidator(o, { added: "NEW_SECRET", value: "s3cr3t" });
      // The editor now separates the key from the comment, so the honest edit passes...
      guardedWrite(file, (b) => appendKey(b, "NEW_SECRET", "s3cr3t"), { validate: v });
      expect(read().toString()).toBe(`A=1\n${tail}${tail.endsWith("\n\n") ? "" : "\n"}NEW_SECRET=s3cr3t\n`);
      // ...while the old glued-on result is refused by the guard itself.
      put(`A=1\n${tail}`);
      const glued = () => ({ bytes: bytes(`A=1\n${tail}NEW_SECRET=s3cr3t\n`), span: { start: 1 + tail.split("\n").length - 1, oldLines: 0, newLines: 1 } });
      expect(codeOf(() => guardedWrite(file, glued, { validate: v }))).toBe("VALIDATION_FAILED");
      expect(read().toString()).toBe(`A=1\n${tail}`);
    }
  });

  it("added needs a value and a new key; renamed cannot land on an existing key", () => {
    const original = put("A=1\nB=2\n");
    const o = new Uint8Array(original);
    expect(codeOf(() => guardedWrite(file, (b) => appendKey(b, "C", "3"), { validate: parsedMapValidator(o, { added: "C" }) }))).toBe("VALIDATION_FAILED");
    const dupA = () => ({ bytes: bytes("A=1\nB=2\nA=9\n"), span: { start: 2, oldLines: 0, newLines: 1 } });
    expect(codeOf(() => guardedWrite(file, dupA, { validate: parsedMapValidator(o, { added: "A", value: "9" }) }))).toBe("VALIDATION_FAILED");
    const renameOnto = () => ({ bytes: bytes("B=1\nB=2\n"), span: { start: 0, oldLines: 1, newLines: 1 } });
    expect(codeOf(() => guardedWrite(file, renameOnto, { validate: parsedMapValidator(o, { renamed: ["A", "B"] }) }))).toBe("VALIDATION_FAILED");
    expect(read().equals(original)).toBe(true);
  });

  it.each([
    ["single to double quotes with a backslash-n", "B='a\\nb'", 'B="a\\nb"'],
    ["single to double quotes with an escaped dollar", "B='p\\$HOME'", 'B="p\\$HOME"'],
    ["plain to double quotes", "B=a\\nb", 'B="a\\nb"'],
    ["decorator quote kind", "# @type='a\\nb'", '# @type="a\\nb"'],
    ["quote kind alone (same resolved value) is still a change to an unrelated line", "B='x'", 'B="x"'],
  ])("a quote-kind rewrite of an unrelated line is rejected: %s", (_name, before, after) => {
    const original = put(`A=old\n${before}\nC=1\n`);
    const o = new Uint8Array(original);
    const rewrite = () => ({
      bytes: bytes(`A=new\n${after}\nC=1\n`),
      span: { start: 0, oldLines: 2, newLines: 2 },
    });
    expect(codeOf(() => guardedWrite(file, rewrite, { validate: parsedMapValidator(o, { set: "A", value: "new" }) }))).toBe(
      "VALIDATION_FAILED",
    );
    expect(read().equals(original)).toBe(true);
    // The same edit leaving the unrelated line byte-identical passes.
    guardedWrite(file, (b) => setLiteralValue(b, "A", "new"), { validate: parsedMapValidator(o, { set: "A", value: "new" }) });
    expect(read().toString()).toBe(`A=new\n${before}\nC=1\n`);
  });

  it("a set whose written text resolves to something other than the intended plaintext is rejected", () => {
    const original = put("A=old\nB=1\n");
    // `"a\nb"` resolves to a real newline, not the intended backslash-n text.
    expect(codeOf(() => run("A", '"a\\nb"', "a\\nb"))).toBe("VALIDATION_FAILED");
    expect(read().equals(original)).toBe(true);
  });

  it("changing a file-level header decorator is rejected", () => {
    const original = put("# @defaultSensitive=true\n\nA=1\n");
    const o = new Uint8Array(original);
    const flip = () => ({ bytes: bytes("# @defaultSensitive=false\n\nA=2\n"), span: { start: 0, oldLines: 3, newLines: 3 } });
    expect(codeOf(() => guardedWrite(file, flip, { validate: parsedMapValidator(o, { set: "A", value: "2" }) }))).toBe(
      "VALIDATION_FAILED",
    );
    expect(read().equals(original)).toBe(true);
  });

  it("fuzz: thousands of honest set/append/rename edits are never falsely rejected", () => {
    let seed = 0x1234abcd;
    const rnd = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const values = ["007", "true", "1.0", "a b", "it's", "$x", "undefined", "\\", "é", "null", "x#y", "a\\nb", "p\\$HOME", "", "'q'", '"dq"', "0x1F"];
    const pick = <T,>(xs: T[]) => xs[rnd(xs.length)]!;
    let ran = 0;
    for (let i = 0; i < 2500; i++) {
      // Build a file whose existing values are themselves encoded by the encoder.
      const keys = ["A", "B", "C", "D"].slice(0, 2 + rnd(3));
      const trailer = pick(["", "# note\n", "\n"]);
      const base =
        keys
          .map((k) => {
            const e = encodeValue(pick(values));
            return `${k}=${e.representable ? e.text : "plain"}\n`;
          })
          .join("") + trailer;
      const o = bytes(base);
      const v = pick(values);
      const enc = encodeValue(v);
      if (!enc.representable) continue;
      const op = rnd(3);
      let res: EditResult;
      let validate: (b: Uint8Array) => void;
      if (op === 0) {
        const k = pick(keys);
        res = setLiteralValue(o, k, enc.text);
        validate = parsedMapValidator(o, { set: k, value: v });
      } else if (op === 1) {
        res = appendKey(o, "NEWKEY", enc.text);
        validate = parsedMapValidator(o, { added: "NEWKEY", value: v });
      } else {
        const k = pick(keys);
        res = renameKey(o, k, "RENAMED");
        validate = parsedMapValidator(o, { renamed: [k, "RENAMED"] });
      }
      expect(() => validate(res.bytes), `${JSON.stringify(base)} op${op} ${JSON.stringify(enc.text)}`).not.toThrow();
      ran++;
    }
    expect(ran).toBeGreaterThan(1500);
  });

  it("never calls the parser's toString", async () => {
    const parser = await import("@env-spec/parser");
    type Ctor = { prototype: { toString(): string } };
    const spies = Object.entries(parser as Record<string, unknown>)
      .filter(([, v]) => typeof v === "function" && Object.hasOwn((v as Ctor).prototype ?? {}, "toString"))
      .map(([name, v]) => ({ name, spy: vi.spyOn((v as Ctor).prototype, "toString") }));
    expect(spies.length).toBeGreaterThan(5);
    try {
      put("A=old\nB=exec('x')\nC=${X}\n");
      run("A", "new", "new");
      expect(() => run("A", "'abc\\'", "abc'")).toThrow(WriteGuardError);
    } finally {
      const called = spies.filter((s) => s.spy.mock.calls.length > 0).map((s) => s.name);
      for (const s of spies) s.spy.mockRestore();
      expect(called).toEqual([]);
    }
  });
});

describe("guardedWrite: atomicWriteFile failures are read back", () => {
  it("when atomicWriteFile throws, the file is read back: if it equals the intended bytes the result is {durable:false} and nothing is restored or rewritten", () => {
    put("A=old\nB=keep\n");
    // The rename lands, then the directory fsync fails.
    hook.next.push((p, d) => {
      hook.real(p, d);
      throw eio();
    });
    const res = guardedWrite(file, (o) => setLiteralValue(o, "A", "new"));
    expect(res).toEqual({ durable: false });
    expect(read().toString()).toBe("A=new\nB=keep\n");
    expect(hook.calls).toHaveLength(1); // no restore, no rewrite
  });

  it("if it equals the original nothing was written and the original error is rethrown", () => {
    const original = put("A=old\nB=keep\n");
    const err = eio();
    hook.next.push(() => {
      throw err;
    });
    let caught: unknown;
    try {
      guardedWrite(file, (o) => setLiteralValue(o, "A", "new"));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(err);
    expect(read().equals(original)).toBe(true);
    expect(hook.calls).toHaveLength(1);
  });

  it("anything else restores the original and throws a WriteGuardError that names the path only", () => {
    const original = put("A=old\nB=keep\n");
    hook.next.push((p) => {
      fs.writeFileSync(p, `A=${SECRET}-half-written`); // neither original nor intended
      throw eio();
    });
    let caught: unknown;
    try {
      guardedWrite(file, (o) => setLiteralValue(o, "A", "new"));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(WriteGuardError);
    expect((caught as Error).message).toContain(file);
    expect((caught as Error).message).not.toContain(SECRET);
    expect(read().equals(original)).toBe(true);
    expect(hook.calls).toHaveLength(2); // the attempt and the restore
    expect(Buffer.from(hook.calls[1]!.data).equals(original)).toBe(true);
  });

  it("if the restore itself fails, the error is still a path-only WriteGuardError", () => {
    put("A=old\n");
    hook.next.push((p) => {
      fs.writeFileSync(p, `A=${SECRET}`);
      throw eio();
    });
    hook.next.push(() => {
      throw new Error(`restore failed ${SECRET}`);
    });
    let caught: unknown;
    try {
      guardedWrite(file, (o) => setLiteralValue(o, "A", "new"));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(WriteGuardError);
    expect((caught as Error).message).toContain(file);
    expect((caught as Error).message).not.toContain(SECRET);
    expect((caught as Error).message).not.toContain("restore failed");
  });

  it("if the target cannot be read back after a failure, it still tries to restore and throws path-only", () => {
    const original = put("A=old\n");
    hook.next.push((p) => {
      fs.rmSync(p);
      throw eio();
    });
    expect(() => guardedWrite(file, (o) => setLiteralValue(o, "A", "new"))).toThrow(WriteGuardError);
    expect(read().equals(original)).toBe(true);
  });
});

describe("guardedWrite: concurrency, no-ops and restore read-back", () => {
  it("refuses to overwrite a change another writer made while the edit was computed", () => {
    put("A=old\nB=keep\n");
    const theirs = "A=old\nB=THEIRS\n";
    expect(
      codeOf(() =>
        guardedWrite(file, (o) => {
          fs.writeFileSync(file, theirs); // another process writes mid-edit
          return setLiteralValue(o, "A", "new");
        }),
      ),
    ).toBe("CONCURRENT_MODIFICATION");
    expect(read().toString()).toBe(theirs);
    expect(hook.calls).toEqual([]);
  });

  it("an unchanged file is written normally (control for the concurrency test)", () => {
    put("A=old\n");
    guardedWrite(file, (o) => setLiteralValue(o, "A", "new"));
    expect(hook.calls).toHaveLength(1);
  });

  it("a no-op edit skips the write and reports durable even if writing would fail", () => {
    const original = put("A=same\nB=1\n");
    hook.next.push(() => {
      throw eio();
    });
    expect(guardedWrite(file, (o) => setLiteralValue(o, "A", "same"))).toEqual({ durable: true });
    expect(hook.calls).toEqual([]);
    expect(hook.next).toHaveLength(1); // the injected failure was never consumed
    expect(read().equals(original)).toBe(true);
  });

  it("if the restore throws but landed, the original guard failure is reported, not RESTORE_FAILED", () => {
    const original = put("A=old\n");
    hook.next.push((p) => {
      fs.writeFileSync(p, "half");
      throw eio();
    });
    hook.next.push((p, d) => {
      hook.real(p, d); // restore lands, then the directory fsync fails
      throw eio();
    });
    expect(codeOf(() => guardedWrite(file, (o) => setLiteralValue(o, "A", "new")))).toBe("WRITE_RESTORED");
    expect(read().equals(original)).toBe(true);
  });

  it("if the restore throws and did not land, the code is RESTORE_FAILED", () => {
    put("A=old\n");
    hook.next.push((p) => {
      fs.writeFileSync(p, "half");
      throw eio();
    });
    hook.next.push(() => {
      throw eio();
    });
    expect(codeOf(() => guardedWrite(file, (o) => setLiteralValue(o, "A", "new")))).toBe("RESTORE_FAILED");
  });
});

describe("error hygiene", () => {
  it("error messages never contain file contents", () => {
    const content = `A=old\nTOKEN=${SECRET}\n# it' \nC=1\n`;
    const original = put(content);
    const messages: string[] = [];
    const collect = (fn: () => unknown) => {
      try {
        fn();
        throw new Error("expected a throw");
      } catch (e) {
        if ((e as Error).message === "expected a throw") throw e;
        messages.push(String((e as Error).message), String((e as Error).stack ?? ""));
        expect((e as { cause?: unknown }).cause).toBeUndefined();
      }
    };
    const v = (key: string, value: string) => ({ validate: parsedMapValidator(original, { set: key, value }) });

    // swallow repro (result differs), including the secret in the intended value
    collect(() =>
      guardedWrite(file, (o) => setLiteralValue(o, "A", "'abc\\'"), v("A", `abc'${SECRET}`)),
    );
    // dishonest span
    collect(() =>
      guardedWrite(file, () => ({
        bytes: bytes(`A=${SECRET}\nTOKEN=x\n# it' \nC=1\n`),
        span: { start: 0, oldLines: 1, newLines: 1 },
      })),
    );
    // validator that itself throws with the secret
    collect(() =>
      guardedWrite(file, (o) => setLiteralValue(o, "A", "new"), {
        validate: () => {
          throw new Error(SECRET);
        },
      }),
    );
    // unparseable original
    const unparseable = put(`A='x\\'\nTOKEN=${SECRET}\nC=1\n`);
    expect(codeOf(() => guardedWrite(file, (o) => setLiteralValue(o, "A", "new"), { validate: parsedMapValidator(unparseable, { set: "A", value: "new" }) }))).toBe("ORIGINAL_UNPARSEABLE");
    collect(() => guardedWrite(file, (o) => setLiteralValue(o, "A", "new"), { validate: parsedMapValidator(unparseable, { set: "A", value: "new" }) }));
    // read-back: neither
    put(content);
    hook.next.push((p) => {
      fs.writeFileSync(p, `junk ${SECRET}`);
      throw new Error(`boom ${SECRET}`);
    });
    collect(() => guardedWrite(file, (o) => setLiteralValue(o, "A", "new")));

    expect(messages).toHaveLength(10);
    for (const m of messages) {
      expect(m).not.toContain(SECRET);
      expect(m).not.toContain("TOKEN");
    }
    expect(messages.filter((_, i) => i % 2 === 0).every((m) => m.includes(file))).toBe(true);
  });
});

describe("guardedWrite: symlink targets and createIfMissing", () => {
  const newFile = (content: string) => (): EditResult => ({
    bytes: bytes(content),
    span: { start: 0, oldLines: 0, newLines: content.split("\n").length - 1 },
  });

  it("guardedWrite refuses (path-only WriteGuardError, code SYMLINK_TARGET) a target that lstat reports as a symlink, leaving the link and its target untouched", () => {
    const real = path.join(dir, "real.env");
    fs.writeFileSync(real, `A=${SECRET}\n`);
    fs.symlinkSync("real.env", file);
    let err: unknown;
    try {
      guardedWrite(file, (o) => setLiteralValue(o, "A", "new"));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WriteGuardError);
    expect((err as WriteGuardError).code).toBe("SYMLINK_TARGET");
    expect((err as Error).message).toContain(file);
    expect((err as Error).message).not.toContain(SECRET);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(file)).toBe("real.env");
    expect(fs.readFileSync(real, "utf8")).toBe(`A=${SECRET}\n`);
  });

  it("refuses a dangling symlink even with createIfMissing, and creates nothing behind it", () => {
    fs.symlinkSync("nowhere.env", file);
    expect(codeOf(() => guardedWrite(file, newFile("A=1\n"), { createIfMissing: true }))).toBe("SYMLINK_TARGET");
    expect(fs.existsSync(path.join(dir, "nowhere.env"))).toBe(false);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it("guardedWrite with opts.createIfMissing:true treats a missing file as empty, creates it exclusively (wx semantics via exclusive link, so a concurrent creator is never clobbered) with mode 0600, and the TOCTOU re-read treats still-absent as unchanged; without the option a missing file still throws READ_FAILED", () => {
    expect(codeOf(() => guardedWrite(file, newFile("A=1\n")))).toBe("READ_FAILED");
    expect(fs.existsSync(file)).toBe(false);

    let seen: Uint8Array | undefined;
    const res = guardedWrite(
      file,
      (o) => {
        seen = o;
        return newFile("A=1\n")();
      },
      { createIfMissing: true },
    );
    expect(res).toEqual({ durable: true });
    expect(seen?.length).toBe(0);
    expect(read().toString()).toBe("A=1\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual([".env"]); // no temp file left behind
  });

  it("createIfMissing never clobbers a file that appears while the edit runs (the still-absent re-read)", () => {
    const err = codeOf(() =>
      guardedWrite(
        file,
        () => {
          fs.writeFileSync(file, `X=${SECRET}\n`); // a concurrent creator
          return newFile("A=1\n")();
        },
        { createIfMissing: true },
      ),
    );
    expect(err).toBe("CONCURRENT_MODIFICATION");
    expect(read().toString()).toBe(`X=${SECRET}\n`);
  });

  it("createIfMissing: an unchanged (empty) result creates nothing; an existing file is edited as usual", () => {
    const empty = () => ({ bytes: bytes(""), span: { start: 0, oldLines: 0, newLines: 0 } });
    expect(guardedWrite(file, empty, { createIfMissing: true })).toEqual({ durable: true });
    expect(fs.existsSync(file)).toBe(false);

    put("A=old\n");
    guardedWrite(file, (o) => setLiteralValue(o, "A", "new"), { createIfMissing: true });
    expect(read().toString()).toBe("A=new\n");
  });

  it("a file with IDENTICAL bytes appearing during the edit is still CONCURRENT_MODIFICATION, never durable:false", () => {
    expect(
      codeOf(() =>
        guardedWrite(
          file,
          () => {
            fs.writeFileSync(file, "A=1\n");
            return newFile("A=1\n")();
          },
          { createIfMissing: true },
        ),
      ),
    ).toBe("CONCURRENT_MODIFICATION");
    expect(read().toString()).toBe("A=1\n");
  });

  it("an unreadable (non-ENOENT) target at the re-read is CONCURRENT_MODIFICATION, path-only", () => {
    let err: unknown;
    try {
      guardedWrite(
        file,
        () => {
          fs.mkdirSync(file); // appears as a directory
          return newFile("A=1\n")();
        },
        { createIfMissing: true },
      );
    } catch (e) {
      err = e;
    }
    expect((err as WriteGuardError).code).toBe("CONCURRENT_MODIFICATION");
    expect((err as Error).message).toBe(`refusing to write ${file}: the file changed while it was being edited`);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });
});

describe("parsedMapValidator: schema metadata intents", () => {
  const B = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
  const SCHEMA = "# @defaultSensitive=false\n\n# port\n# @sensitive=false\nPORT=3000\n\n# key\n# @sensitive\nAPI_KEY=\n";
  const check = (after: string, intent: Parameters<typeof parsedMapValidator>[1]) => () =>
    parsedMapValidator(B(SCHEMA), intent)(B(after));

  it("added with meta: the new item must carry exactly the declared description and decorators", () => {
    const good = `${SCHEMA}\n# new one\n# @sensitive\nNEW=\n`;
    expect(check(good, { added: "NEW", value: "", meta: { description: "new one", decorators: ["@sensitive"] } })).not.toThrow();
    // missing or extra decorators / other description: refused
    expect(codeOf(check(good, { added: "NEW", value: "", meta: { description: "new one", decorators: [] } }))).toBe("VALIDATION_FAILED");
    expect(codeOf(check(good, { added: "NEW", value: "", meta: { description: "other", decorators: ["@sensitive"] } }))).toBe("VALIDATION_FAILED");
    const leaked = `${SCHEMA}# new one\n# @sensitive=false\nNEW=\n`;
    expect(codeOf(check(leaked, { added: "NEW", value: "", meta: { description: "new one", decorators: ["@sensitive"] } }))).toBe("VALIDATION_FAILED");
  });

  it("added without meta still requires empty metadata (Task 6 behaviour)", () => {
    expect(codeOf(check(`${SCHEMA}\n# d\nNEW=\n`, { added: "NEW", value: "" }))).toBe("VALIDATION_FAILED");
    expect(check(`${SCHEMA}\nNEW=\n`, { added: "NEW", value: "" })).not.toThrow();
  });

  it("metaOf: only the declared description may change", () => {
    const after = SCHEMA.replace("# key\n", "# the api key\n");
    expect(check(after, { metaOf: "API_KEY", meta: { description: "the api key" } })).not.toThrow();
    expect(codeOf(check(after, { metaOf: "API_KEY", meta: { description: "other" } }))).toBe("VALIDATION_FAILED");
    // the description of ANOTHER item changing as well is refused
    const extra = after.replace("# port\n", "# PORT!\n");
    expect(codeOf(check(extra, { metaOf: "API_KEY", meta: { description: "the api key" } }))).toBe("VALIDATION_FAILED");
  });

  it("metaOf: a declared decorator replaces every decorator of that name; nothing else may change", () => {
    const after = SCHEMA.replace("# @sensitive\nAPI_KEY", "# @type=string\nAPI_KEY").replace("API_KEY=", "# @sensitive\nAPI_KEY=");
    // `after` puts the new @type ABOVE @sensitive: order matters (varlock takes the first sensitive/public), so refused
    const ok = SCHEMA.replace("# @sensitive\nAPI_KEY=", "# @sensitive\n# @type=string\nAPI_KEY=");
    expect(check(ok, { metaOf: "API_KEY", meta: { decorators: ["@type=string"] } })).not.toThrow();
    expect(codeOf(check(after, { metaOf: "API_KEY", meta: { decorators: ["@type=string"] } }))).toBe("VALIDATION_FAILED");
    const flipped = SCHEMA.replace("# @sensitive\nAPI_KEY=", "# @sensitive=false\nAPI_KEY=");
    expect(check(flipped, { metaOf: "API_KEY", meta: { decorators: ["@sensitive=false"] } })).not.toThrow();
    expect(codeOf(check(flipped, { metaOf: "API_KEY", meta: { decorators: ["@type=string"] } }))).toBe("VALIDATION_FAILED");
    // another item's decorator changing too: refused
    const both = flipped.replace("# @sensitive=false\nPORT", "# @sensitive\nPORT");
    expect(codeOf(check(both, { metaOf: "API_KEY", meta: { decorators: ["@sensitive=false"] } }))).toBe("VALIDATION_FAILED");
    // a header change: refused
    const hdr = flipped.replace("@defaultSensitive=false", "@defaultSensitive=true");
    expect(codeOf(check(hdr, { metaOf: "API_KEY", meta: { decorators: ["@sensitive=false"] } }))).toBe("VALIDATION_FAILED");
  });

  it("metaOf refuses a declared decorator text that is not exactly one decorator", () => {
    const after = SCHEMA.replace("# @sensitive\nAPI_KEY=", "# @sensitive\n# @type=string @sensitive=false\nAPI_KEY=");
    expect(codeOf(check(after, { metaOf: "API_KEY", meta: { decorators: ["@type=string @sensitive=false"] } }))).toBe("VALIDATION_FAILED");
  });

  it("removed and renamed keep every other item's metadata equal", () => {
    const removed = "# @defaultSensitive=false\n\n# port\n# @sensitive=false\nPORT=3000\n";
    expect(check(removed, { removed: "API_KEY" })).not.toThrow();
    expect(codeOf(check(removed.replace("# port", "# p"), { removed: "API_KEY" }))).toBe("VALIDATION_FAILED");
    const renamed = SCHEMA.replace("API_KEY=", "TOKEN=");
    expect(check(renamed, { renamed: ["API_KEY", "TOKEN"] })).not.toThrow();
    expect(codeOf(check(renamed.replace("# key", "# k"), { renamed: ["API_KEY", "TOKEN"] }))).toBe("VALIDATION_FAILED");
  });
});
