import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { redact, redactError } from "../../src/core/mask.js";
import { findProject, PathNotAllowedError, type Project } from "../../src/core/project.js";
import { collectSecrets, listEnv, listEnvWithNotes, readValues, type EnvEntry } from "../../src/core/status.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-status-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): Project {
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return findProject(dir);
}
const entry = (entries: EnvEntry[], key: string): EnvEntry => {
  const e = entries.find((x) => x.key === key);
  if (!e) throw new Error(`no entry ${key}`);
  return e;
};
const LONG = "abcdefghijklmnopqrstuvwxyz"; // 26 chars
const PLAIN = "# @sensitive=false\nPLAIN=\n\nSECRET=\n";

describe("listEnv", () => {
  it("listEnv never puts a sensitive full value anywhere in its result", () => {
    const secrets = [
      "SENTINEL-abc123XYZ-secret-9876", // plain, long
      `pa"ss'word-with-quotes-1234`, // written with escaped quotes
      "line one of secret\nline two of secret", // multiline, written in a triple-quoted block
      "pässwörd-日本語-🔑🔑🔑-end", // non-ASCII
      "short-12", // below the reveal threshold
      "back\\slash-secret-value-x", // escape sequence in the file
    ];
    const p = project({
      ".env.schema": "A=\nB=\nC=\nD=\nE=\nF=\nG=\n",
      ".env.local": "G=local-overridden-secret-zzzz\n",
      ".env": [
        `A=${secrets[0]}`,
        `B="pa\\"ss'word-with-quotes-1234"`,
        `C="""${secrets[2]}"""`,
        `D=${secrets[3]}`,
        `E=${secrets[4]}`,
        `F="back\\\\slash-secret-value-x"`,
        `G=base-secret-for-g-qqqq`,
        `UNDECLARED=zq-orphan-secret-value-9999`,
        "",
      ].join("\n"),
      ".env.bak": "A=stale-backup-secret-value-0000\n",
    });
    const { entries, notes } = listEnvWithNotes(p);
    const json = JSON.stringify({ entries, notes });
    const everything = [...secrets, "local-overridden-secret-zzzz", "base-secret-for-g-qqqq", "zq-orphan-secret-value-9999", "stale-backup-secret-value-0000"];
    for (const secret of everything) {
      const chars = Array.from(secret);
      for (let i = 0; i + 5 <= chars.length; i++) {
        const win = chars.slice(i, i + 5).join("");
        expect(json.includes(win), `window ${JSON.stringify(win)} of a secret appears`).toBe(false);
        expect(json.includes(JSON.stringify(win).slice(1, -1)), `escaped window ${JSON.stringify(win)} appears`).toBe(false);
      }
    }
    // sanity: the listing is not simply empty
    expect(entry(entries, "A").masked).toEqual({ state: "set", length: 30, last4: "9876" });
  });

  it("a key present in a value file but absent from the schema is treated as sensitive and appears in listEnv as an undeclared entry", () => {
    const p = project({ ".env.schema": "# @sensitive=false\nKNOWN=\n", ".env": "KNOWN=hello\nREMOVED=" + LONG + "\n" });
    const entries = listEnv(p);
    expect(entry(entries, "KNOWN")).toMatchObject({ undeclared: false, sensitive: false, masked: { state: "set", full: "hello" } });
    const removed = entry(entries, "REMOVED");
    expect(removed).toMatchObject({ undeclared: true, sensitive: true, description: "", required: false, valid: null });
    expect(removed.masked).toEqual({ state: "set", length: 26, last4: "wxyz" });
    expect(removed.masked.full).toBeUndefined();
  });

  it("a short undeclared value exposes only a length bucket", () => {
    const entries = listEnv(project({ ".env.schema": "A=\n", ".env": "OLD=tiny\n" }));
    expect(entry(entries, "OLD").masked).toEqual({ state: "set", lengthRange: "<8" });
  });

  it("valid is null for unknown types", () => {
    const p = project({
      ".env.schema": "# @type=string\nS=\n# @type=email\nE=\n# @type=string(minLength=3)\nM=\n",
      ".env": "S=abc\nE=not-an-email\nM=ab\n",
    });
    const entries = listEnv(p);
    for (const k of ["S", "E", "M"]) expect(entry(entries, k).valid, k).toBeNull();
  });

  it("validates enum, port, url, number, boolean and startsWith; an unset value is null", () => {
    const schema = [
      "# @type=enum(dev, prod)", "ENUM=",
      "# @type=port", "PORT=",
      "# @type=url", "URL=",
      "# @type=number", "NUM=",
      "# @type=boolean", "BOOL=",
      "# @type=startsWith(sk_)", "SW=",
      "# @type=port", "UNSET_PORT=",
      "# @type=number(min=1)", "NUM_MIN=",
      "",
    ].join("\n");
    const good = listEnv(project({ ".env.schema": schema, ".env": "ENUM=dev\nPORT=8080\nURL=https://a.example/x\nNUM=3.5\nBOOL=yes\nSW=sk_abc\nNUM_MIN=0\n" }));
    expect(["ENUM", "PORT", "URL", "NUM", "BOOL", "SW"].map((k) => entry(good, k).valid)).toEqual([true, true, true, true, true, true]);
    expect(entry(good, "UNSET_PORT").valid).toBeNull();
    expect(entry(good, "NUM_MIN").valid).toBeNull(); // options this tool does not evaluate
    fs.writeFileSync(path.join(dir, ".env"), "ENUM=staging\nPORT=70000\nURL=not a url\nNUM=abc\nBOOL=maybe\nSW=pk_abc\n");
    const bad = listEnv(findProject(dir));
    expect(["ENUM", "PORT", "URL", "NUM", "BOOL", "SW"].map((k) => entry(bad, k).valid)).toEqual([false, false, false, false, false, false]);
  });

  it("a managed value is reported as set without length or last4", () => {
    const p = project({ ".env.schema": "BASE=\nDERIVED=\n", ".env": `BASE=${LONG}\nDERIVED=\${BASE}\n` });
    const e = entry(listEnv(p), "DERIVED");
    expect(e.managed).toBe(true);
    expect(e.masked).toEqual({ state: "set" });
  });

  it("length and last4 come from the resolved value, not the raw text", () => {
    // raw `"12345678901234567\nab"` is 22 characters; it resolves to 20 (the \n is one newline)
    const p = project({ ".env.schema": "K=\nQ=\n", ".env": 'K="12345678901234567\\nab"\nQ="1234567890123456789"\n' });
    const entries = listEnv(p);
    expect(entry(entries, "K").masked).toEqual({ state: "set", length: 20, last4: "7\nab" });
    expect(entry(entries, "Q").masked).toEqual({ state: "set", lengthRange: "16-19" });
  });

  it("an empty value is unset", () => {
    const e = listEnv(project({ ".env.schema": "K=\n", ".env": "K=\n" }));
    expect(entry(e, "K").masked).toEqual({ state: "unset" });
  });
});

describe("load order", () => {
  it(".env.local overrides .env, and .env overrides the schema default", () => {
    const p = project({
      ".env.schema": "# @sensitive=false\nA=\n# @sensitive=false\nB=\n# @sensitive=false\nC=\n",
      ".env": "A=from-env\nB=from-env\n",
      ".env.local": "A=from-local\n",
    });
    // schema defaults live in the schema file itself
    fs.writeFileSync(p.schemaPath, "# @sensitive=false\nA=\n# @sensitive=false\nB=\n# @sensitive=false\nC=schema-default\n");
    const e = listEnv(findProject(dir));
    expect(entry(e, "A").masked.full).toBe("from-local");
    expect(entry(e, "B").masked.full).toBe("from-env");
    expect(entry(e, "C").masked.full).toBe("schema-default");
  });

  it("a stale .env.bak value never changes set/unset or last4", () => {
    const before = listEnv(project({ ".env.schema": "K=\nU=\n", ".env": `K=${LONG}\n` }));
    const after = listEnv(project({ ".env.bak": `K=${"x".repeat(25)}ZZZZ\nU=${LONG}\n`, ".env.sample": "U=sample-value-long-enough\n", ".env.swp": "U=swap-value-long-enough-zzz\n" }));
    expect(after).toEqual(before);
    expect(entry(after, "U").masked).toEqual({ state: "unset" });
    expect(entry(after, "K").masked.last4).toBe("wxyz");
    expect(after.some((e) => e.undeclared)).toBe(false);
  });

  it("an empty value in a later file overrides an earlier one (the later file wins)", () => {
    const e = listEnv(project({ ".env.schema": "K=\n", ".env": `K=${LONG}\n`, ".env.local": "K=\n" }));
    expect(entry(e, "K").masked).toEqual({ state: "unset" });
  });

  const ENV_SCHEMA = "# @currentEnv=$APP_ENV\n\n# @sensitive=false\nAPP_ENV=\n# @sensitive=false\nK=\n";

  it(".env.staging applies only when @currentEnv=$APP_ENV resolves to staging", () => {
    const files = { ".env.schema": ENV_SCHEMA, ".env.staging": "K=staging-value\n", ".env.staging.local": "K=staging-local\n", ".env.production": "K=prod-value\n" };
    const staging = listEnvWithNotes(project({ ...files, ".env": "APP_ENV=staging\nK=base\n" }));
    expect(entry(staging.entries, "K").masked.full).toBe("staging-local");
    expect(staging.notes).toEqual([]);

    fs.writeFileSync(path.join(dir, ".env"), "APP_ENV=production\nK=base\n");
    expect(entry(listEnv(findProject(dir)), "K").masked.full).toBe("prod-value");

    fs.writeFileSync(path.join(dir, ".env"), "APP_ENV=other\nK=base\n");
    expect(entry(listEnv(findProject(dir)), "K").masked.full).toBe("base");
  });

  it("unresolved currentEnv applies base layers only and yields a note", () => {
    const p = project({ ".env.schema": ENV_SCHEMA, ".env": "K=base\n", ".env.staging": "K=staging-value\n" });
    const r = listEnvWithNotes(p);
    expect(entry(r.entries, "K").masked.full).toBe("base");
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatch(/environment-specific files/);
  });

  it("process.env is never consulted for the current environment", () => {
    vi.stubEnv("APP_ENV", "staging");
    const p = project({ ".env.schema": ENV_SCHEMA, ".env": "K=base\n", ".env.staging": "K=staging-value\n" });
    const r = listEnvWithNotes(p);
    expect(entry(r.entries, "K").masked.full).toBe("base");
    expect(r.notes).toHaveLength(1);
  });

  it("an environment name that is not a plain token is not applied", () => {
    const p = project({ ".env.schema": ENV_SCHEMA, ".env": "APP_ENV=../x\nK=base\n" });
    const r = listEnvWithNotes(p);
    expect(entry(r.entries, "K").masked.full).toBe("base");
    expect(r.notes).toHaveLength(1);
  });

  it("a schema without @currentEnv needs no note", () => {
    expect(listEnvWithNotes(project({ ".env.schema": PLAIN, ".env": "PLAIN=x\n" })).notes).toEqual([]);
  });
});

describe("unreadable value files", () => {
  it("an unparseable file does not crash the listing; a note names the file, never its content", () => {
    const secret = "unterminated-secret-value-abcdefghij";
    const p = project({ ".env.schema": "K=\nJ=\n", ".env": `J=${LONG}\n`, ".env.local": `K="${secret}\nZ=1\n` });
    const { entries, notes } = listEnvWithNotes(p);
    expect(entry(entries, "J").masked).toEqual({ state: "set", length: 26, last4: "wxyz" });
    expect(entry(entries, "K").masked).toEqual({ state: "unset" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(".env.local");
    expect(JSON.stringify({ entries, notes })).not.toContain(secret);
  });

  it("readValues on an unparseable file throws a fixed message with the name only", () => {
    const secret = "unterminated-secret-value-abcdefghij";
    const p = project({ ".env.schema": "K=\n", ".env": `K="${secret}\n` });
    let err: Error | undefined;
    try {
      readValues(p, ".env");
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toBe("Could not parse value file: .env");
    expect(err!.cause).toBeUndefined();
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(secret);
  });
});

describe("readValues", () => {
  it("returns one file's resolved values, or the effective merge without a file", () => {
    const p = project({ ".env.schema": "A=\nB=\n", ".env": 'A="x\\ny"\nB=1\n', ".env.local": "B=2\n", ".env.bak": "B=stale\n" });
    expect([...readValues(p, ".env")]).toEqual([["A", "x\ny"], ["B", "1"]]);
    expect([...readValues(p, ".env.local")]).toEqual([["B", "2"]]);
    expect(Object.fromEntries(readValues(p))).toEqual({ A: "x\ny", B: "2" });
  });

  it("only reads allowlisted names", () => {
    const p = project({ ".env.schema": "A=\n", ".env": "A=1\n", "other.txt": "A=1\n" });
    for (const name of ["other.txt", "../x", "./.env/../other.txt", ".env.missing"]) {
      expect(() => readValues(p, name), name).toThrow(PathNotAllowedError);
    }
  });

  it("does not follow a value-file symlink that leaves the project", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-status-out-"));
    try {
      fs.writeFileSync(path.join(outside, "target"), `K=${LONG}\n`);
      fs.symlinkSync(path.join(outside, "target"), path.join(dir, ".env"));
      const p = project({ ".env.schema": "K=\n" });
      expect(listEnv(p).find((e) => e.key === "K")!.masked).toEqual({ state: "unset" });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("collectSecrets", () => {
  it("registers the resolved text and the text as written, for sensitive keys of every file", () => {
    const p = project({
      ".env.schema": "# @sensitive=false\nPUB=\nS=\n",
      ".env": 'S="he said \\"hi\\"-secret"\nPUB=public-value\nGONE=undeclared-secret\n',
      ".env.bak": "S=stale-backup-secret\n",
    });
    const secrets = collectSecrets(p);
    expect(secrets).toContain('he said "hi"-secret'); // resolved
    expect(secrets).toContain('"he said \\"hi\\"-secret"'); // as written, with quotes
    expect(secrets).toContain('he said \\"hi\\"-secret'); // as written, without quotes
    expect(secrets).toContain("undeclared-secret");
    expect(secrets).toContain("stale-backup-secret");
    expect(secrets).not.toContain("public-value");
  });

  it("redacts a parser error that quotes the raw file text", () => {
    const p = project({ ".env.schema": "S=\n", ".env": 'S="p@ss \\"quoted\\" word"\n' });
    const err = Object.assign(new Error("parse failed"), { found: '"p@ss \\"quoted\\" word"' });
    const out = redactError(err, collectSecrets(p));
    expect((out as unknown as { found: string }).found).toBe("[redacted]");
    expect(redact('p@ss "quoted" word', collectSecrets(p))).toBe("[redacted]");
  });

  it("falls back to a raw scan for a file the parser rejects, so its values are still redacted", () => {
    const p = project({ ".env.schema": "K=\n", ".env": 'K="unterminated-secret-value\nJ=other-raw-secret\n' });
    const secrets = collectSecrets(p);
    expect(redact("x unterminated-secret-value y", secrets)).not.toContain("unterminated-secret-value");
    expect(redact("x other-raw-secret y", secrets)).not.toContain("other-raw-secret");
  });
});
