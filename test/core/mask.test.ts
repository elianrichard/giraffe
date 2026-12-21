import { describe, expect, it } from "vitest";
import { createRedactor, maskValue, redact, redactError } from "../../src/core/mask.js";

describe("maskValue", () => {
  it("undefined and empty string are unset", () => {
    expect(maskValue(undefined, true)).toEqual({ state: "unset" });
    expect(maskValue("", true)).toEqual({ state: "unset" });
    expect(maskValue("", false)).toEqual({ state: "unset" });
  });

  it("non-sensitive value is returned in full", () => {
    expect(maskValue("localhost:5432", false)).toMatchObject({ state: "set", full: "localhost:5432" });
  });

  it("sensitive value of 20 characters returns length and last4 only", () => {
    const m = maskValue("abcdefghijklmnopqrst", true);
    expect(m).toEqual({ state: "set", length: 20, last4: "qrst" });
    expect(m.full).toBeUndefined();
    expect(m.lengthRange).toBeUndefined();
  });

  it("sensitive value of 19 characters returns only lengthRange 16-19", () => {
    const m = maskValue("abcdefghijklmnopqrs", true);
    expect(m).toEqual({ state: "set", lengthRange: "16-19" });
  });

  it("buckets shorter sensitive values and never reveals characters", () => {
    expect(maskValue("1234567", true)).toEqual({ state: "set", lengthRange: "<8" });
    expect(maskValue("12345678", true)).toEqual({ state: "set", lengthRange: "8-15" });
    expect(maskValue("123456789012345", true)).toEqual({ state: "set", lengthRange: "8-15" });
    expect(maskValue("1234567890123456", true)).toEqual({ state: "set", lengthRange: "16-19" });
  });

  it("length counts characters, so 20 emoji is length 20 and last4 is 4 whole characters", () => {
    const m = maskValue("🔑".repeat(20), true);
    expect(m).toEqual({ state: "set", length: 20, last4: "🔑🔑🔑🔑" });
  });

  it("a 19-code-point value containing an emoji is not revealed (UTF-16 length would be 20)", () => {
    const v = "a".repeat(17) + "🔑" + "b"; // 19 code points, 20 UTF-16 units
    expect(v.length).toBe(20);
    expect(maskValue(v, true)).toEqual({ state: "set", lengthRange: "16-19" });
  });

  it("a value ending in an emoji gets a last4 tail with the whole emoji and no lone surrogate", () => {
    const m = maskValue("x".repeat(17) + "ab🔑", true);
    expect(m.last4).toBe("xab🔑");
    expect(() => encodeURIComponent(m.last4!)).not.toThrow(); // throws on a lone surrogate
  });
});

describe("redact", () => {
  it("redact replaces every occurrence, longest secret first", () => {
    expect(redact("a-secret-b-secret-c", ["secret"])).toBe("a-[redacted]-b-[redacted]-c");
    // the shorter secret is a prefix of the longer one: the longer must win whole, leaving no "-tail"
    expect(redact("x supersecret-tail y", ["super", "supersecret-tail"])).toBe("x [redacted] y");
  });

  it("an overlapping pair of secrets leaves no fragment of either", () => {
    expect(redact("xabcd", ["xab", "abcd"])).toBe("[redacted]");
  });

  it("redact ignores secrets shorter than the minimum length (3)", () => {
    expect(redact("ab and abc", ["ab", "abc", "", "a"])).toBe("ab and [redacted]");
  });

  it("counts the minimum secret length in code points, not UTF-16 units", () => {
    expect("🔑x".length).toBe(3);
    expect(redact("a 🔑x b", ["🔑x"])).toBe("a 🔑x b"); // 2 code points: ignored
    expect(redact("a 🔑xy b", ["🔑xy"])).toBe("a [redacted] b");
  });

  it("does not mangle its own marker when a secret appears inside it", () => {
    expect(redact("hunter2-xyz and act", ["hunter2-xyz", "act"])).toBe("[redacted] and [redacted]");
  });
});

describe("createRedactor", () => {
  const run = (chunks: string[], secrets: string[]) => {
    const r = createRedactor(secrets);
    return chunks.map((c) => r.push(c)).join("") + r.flush();
  };

  it("redact catches a secret split across two chunks via a streaming redactor", () => {
    const r = createRedactor(["hunter2-secret"]);
    const first = r.push("token=hunter2-");
    expect(first).toBe("token="); // the partial secret is held back, not emitted
    expect(first + r.push("secret ok") + r.flush()).toBe("token=[redacted] ok");
  });

  it("catches a secret split across many chunks, down to single characters", () => {
    const secret = "s3cr3t-value";
    const text = `before ${secret} after`;
    expect(run([...text], [secret])).toBe("before [redacted] after");
  });

  it("agrees with one-shot redact for every split point of a tricky input", () => {
    const secrets = ["abcd", "cdz", "abcdefgh"];
    const text = "..abcd.. abcdefgh abcdz cdz";
    for (let i = 0; i <= text.length; i++) {
      expect(run([text.slice(0, i), text.slice(i)], secrets)).toBe(redact(text, secrets));
    }
  });

  it("never splits a complete secret whose tail begins another secret", () => {
    // the "cd" ending "..abcd" begins "cdz", but "abcd" is a complete secret and must be replaced whole
    const text = "..abcd..";
    for (let i = 0; i <= text.length; i++) {
      expect(run([text.slice(0, i), text.slice(i)], ["abcd", "cdz"]), `split ${i}`).toBe("..[redacted]..");
    }
  });

  it("flush redacts a completed match that was held back for a longer secret", () => {
    const r = createRedactor(["abc", "abcdef"]);
    const out = r.push("x abc") + r.flush();
    expect(out).toBe("x [redacted]");
    expect(out).not.toContain("abc");
  });

  it("flush releases a held partial that never completed, and is reusable", () => {
    const r = createRedactor(["hunter2-secret"]);
    expect(r.push("hunter2-")).toBe("");
    expect(r.flush()).toBe("hunter2-");
    expect(r.flush()).toBe("");
  });

  it("passes everything through when there are no usable secrets", () => {
    expect(run(["a", "b"], ["ab"])).toBe("ab");
  });
});

describe("redactError", () => {
  const SECRET = "p@ss-w0rd-xyz";
  const RAW = String.raw`"p@ss-\"w0rd\"-xyz"`;

  it("redact scrubs an Error's message, stack and cause", () => {
    const err = new Error(`bad value ${SECRET}`, { cause: new Error(`inner ${SECRET}`) });
    err.stack = `Error: bad value ${SECRET}\n    at f (${SECRET}.js:1:1)`;
    const out = redactError(err, [SECRET]);
    expect(out).toBeInstanceOf(Error);
    expect(out.message).toBe("bad value [redacted]");
    expect(out.stack).not.toContain(SECRET);
    expect((out.cause as Error).message).toBe("inner [redacted]");
  });

  it("an Error whose enumerable found field and cause.cause.message hold the raw quoted form is fully scrubbed", () => {
    const deepest = new Error(`at ${RAW} here`);
    const err = Object.assign(new Error("parse failed", { cause: new Error("mid", { cause: deepest }) }), {
      found: `KEY=${RAW}\nOTHER=1`,
      nested: { list: [`x ${RAW}`] },
    });
    const out = redactError(err, [RAW]);
    const text = JSON.stringify(out, Object.getOwnPropertyNames(out)) + String(((out.cause as Error).cause as Error).message);
    expect(text).not.toContain("p@ss-");
    expect((out as unknown as { found: string }).found).toBe("KEY=[redacted]\nOTHER=1");
    expect(((out.cause as Error).cause as Error).message).toBe("at [redacted] here");
    expect((out as unknown as { nested: { list: string[] } }).nested.list[0]).toBe("x [redacted]");
  });

  it("scrubs the error name", () => {
    const err = new Error("m");
    err.name = `Err-${SECRET}`;
    expect(redactError(err, [SECRET]).name).toBe("Err-[redacted]");
  });

  it("scrubs a name inherited from the prototype (not an own field)", () => {
    class Custom extends Error {}
    Custom.prototype.name = `Proto-${SECRET}`;
    expect(Object.hasOwn(new Custom("m"), "name")).toBe(false);
    expect(redactError(new Custom("m"), [SECRET]).name).toBe("Proto-[redacted]");
  });

  it("scrubs the keys of own enumerable fields", () => {
    const err = Object.assign(new Error("m"), { [`key-${SECRET}`]: 1 });
    const out = redactError(err, [SECRET]);
    expect(Object.keys(out).join(",")).not.toContain(SECRET);
    expect(Object.keys(out)).toContain("key-[redacted]");
  });

  it("does not mutate the original", () => {
    const err = Object.assign(new Error(`m ${SECRET}`), { found: SECRET });
    const out = redactError(err, [SECRET]);
    expect(out).not.toBe(err);
    expect(err.message).toBe(`m ${SECRET}`);
    expect((err as unknown as { found: string }).found).toBe(SECRET);
  });

  it("survives cyclic errors and cyclic fields", () => {
    const a: Error & { self?: unknown; other?: unknown } = new Error(`a ${SECRET}`);
    const b = new Error(`b ${SECRET}`, { cause: a });
    a.cause = b;
    a.self = a;
    a.other = { back: a };
    const out = redactError(a, [SECRET]);
    expect(out.message).toBe("a [redacted]");
    expect(((out.cause as Error).cause as Error).message).toBe("a [redacted]");
  });

  it("does not throw on exotic throwables and scrubs them", () => {
    expect(redactError(`plain ${SECRET}`, [SECRET]).message).toBe("plain [redacted]");
    expect(redactError({ found: SECRET, n: 1 }, [SECRET]).message).not.toContain(SECRET);
    expect(redactError(undefined, [SECRET])).toBeInstanceOf(Error);
    expect(redactError(null, [SECRET])).toBeInstanceOf(Error);
    expect(redactError(Symbol("x"), [SECRET])).toBeInstanceOf(Error);
    const cyc: Record<string, unknown> = {};
    cyc.me = cyc;
    expect(redactError(cyc, [SECRET])).toBeInstanceOf(Error);
    const bomb = new Error("x");
    Object.defineProperty(bomb, "boom", { enumerable: true, get: () => { throw new Error(SECRET); } });
    const out = redactError(bomb, [SECRET]);
    expect(JSON.stringify(out, Object.getOwnPropertyNames(out))).not.toContain(SECRET);
  });

  it("a numeric field equal to a numeric secret is scrubbed too", () => {
    const out = redactError(Object.assign(new Error("e"), { code: 123456 }), ["123456"]);
    expect((out as unknown as { code: unknown }).code).toBe("[redacted]");
  });

  it("scrubs the error name and AggregateError members", () => {
    const agg = new AggregateError([new Error(`one ${SECRET}`)], `agg ${SECRET}`);
    const out = redactError(agg, [SECRET]) as Error & { errors: Error[] };
    expect(out.message).toBe("agg [redacted]");
    expect(out.errors[0]!.message).toBe("one [redacted]");
  });
});
