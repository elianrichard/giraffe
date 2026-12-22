import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { redact, redactError } from "../../src/core/mask.js";
import { findProject, PathNotAllowedError, type Project } from "../../src/core/project.js";
import { collectSecrets, listEnv, listEnvWithNotes, readValues, ValueFileError, type EnvEntry } from "../../src/core/status.js";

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
      "# @sensitive=false", "# @type=enum(dev, prod)", "ENUM=",
      "# @sensitive=false", "# @type=port", "PORT=",
      "# @sensitive=false", "# @type=url", "URL=",
      "# @sensitive=false", "# @type=number", "NUM=",
      "# @sensitive=false", "# @type=boolean", "BOOL=",
      "# @sensitive=false", "# @type=startsWith(sk_)", "SW=",
      "# @sensitive=false", "# @type=port", "UNSET_PORT=",
      "# @sensitive=false", "# @type=number(min=1)", "NUM_MIN=",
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

  it("a bare KEY= in a later file sets no value and does not override a lower layer; KEY=\"\" does", () => {
    const bare = listEnv(project({ ".env.schema": "K=\n", ".env": `K=${LONG}\n`, ".env.local": "K=\n" }));
    expect(entry(bare, "K").masked).toEqual({ state: "set", length: 26, last4: "wxyz" });
    fs.writeFileSync(path.join(dir, ".env.local"), 'K=""\n');
    expect(entry(listEnv(findProject(dir)), "K").masked).toEqual({ state: "unset" });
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

  it("a bare APP_ENV= in .env.local does not hide the value from a lower layer (no note)", () => {
    const p = project({ ".env.schema": ENV_SCHEMA, ".env": "APP_ENV=staging\nK=base\n", ".env.local": "APP_ENV=\n", ".env.staging": "K=staging-value\n" });
    const r = listEnvWithNotes(p);
    expect(entry(r.entries, "K").masked.full).toBe("staging-value");
    expect(r.notes).toEqual([]);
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
    expect(entry(entries, "K").masked).toEqual({ state: "set" }); // the broken file names K: unknown, never a lower value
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

describe("validity never describes a sensitive value", () => {
  const CASES: Array<[string, string, string]> = [
    ["enum", "enum(dev, production)", "production"],
    ["single-option enum", "enum(hunter2)", "hunter2"],
    ["string(startsWith)", "string(startsWith=sk_live_)", "sk_live_9f8e7"],
    ["startsWith", "startsWith(sk_live_)", "sk_live_9f8e7"],
    ["url", "url", "https://a.example/x"],
    ["number", "number", "123456"],
    ["port", "port", "8080"],
    ["boolean", "boolean", "true"],
  ];
  for (const [label, type, value] of CASES) {
    it(`${label}: valid is null when sensitive, a boolean when explicitly non-sensitive`, () => {
      const sensitive = listEnv(project({ ".env.schema": `# @type=${type}\nV=\n`, ".env": `V=${value}\n` }));
      expect(entry(sensitive, "V").valid).toBeNull();
      fs.writeFileSync(path.join(dir, ".env.schema"), `# @sensitive=false\n# @type=${type}\nV=\n`);
      expect(entry(listEnv(findProject(dir)), "V").valid).toBe(true);
    });
  }

  it("a string(startsWith=) mismatch is false for a non-sensitive key; other options give null", () => {
    const p = project({
      ".env.schema": "# @sensitive=false\n# @type=string(startsWith=sk_)\nA=\n# @sensitive=false\n# @type=string(startsWith=sk_, minLength=3)\nB=\n",
      ".env": "A=pk_x\nB=sk_x\n",
    });
    expect(entry(listEnv(p), "A").valid).toBe(false);
    expect(entry(listEnv(p), "B").valid).toBeNull();
  });

  it("an undeclared key has valid null", () => {
    expect(entry(listEnv(project({ ".env.schema": "A=\n", ".env": "X=8080\n" })), "X").valid).toBeNull();
  });
});

describe("sensitivity across layers", () => {
  const URL = "postgres://admin:hunter2-very-secret@db/prod";
  const schema = "# @sensitive=false\nDB_URL=\n";

  it("a @sensitive decorator in a value file makes the key sensitive although the schema says false", () => {
    const p = project({ ".env.schema": schema, ".env.local": `# @sensitive\nDB_URL=${URL}\n` });
    const e = entry(listEnv(p), "DB_URL");
    expect(e.sensitive).toBe(true);
    expect(e.masked.full).toBeUndefined();
    expect(JSON.stringify(e)).not.toContain("hunter2");
    expect(collectSecrets(p)).toContain(URL);
  });

  it("@proxy in a value file forces sensitive", () => {
    const p = project({ ".env.schema": schema, ".env": `# @proxy\nDB_URL=${URL}\n` });
    expect(entry(listEnv(p), "DB_URL")).toMatchObject({ sensitive: true, masked: { state: "set" } });
    expect(entry(listEnv(p), "DB_URL").masked.full).toBeUndefined();
    expect(collectSecrets(p)).toContain(URL);
  });

  it("a literal @sensitive=false in a value file cannot make a schema-sensitive key readable", () => {
    const p = project({ ".env.schema": "DB_URL=\n", ".env": `# @sensitive=false\nDB_URL=${URL}\n` });
    expect(entry(listEnv(p), "DB_URL").sensitive).toBe(true);
  });

  it("explicit false everywhere keeps the key readable", () => {
    const p = project({ ".env.schema": schema, ".env": "# @sensitive=false\nDB_URL=plain-value\n" });
    expect(entry(listEnv(p), "DB_URL")).toMatchObject({ sensitive: false, masked: { full: "plain-value" } });
    expect(collectSecrets(p)).not.toContain("plain-value");
  });
});

describe("a broken higher layer fails closed", () => {
  const OLD = "OLD-value-aaaaaaaaaaaaaaaa-OLD1";
  const NEW = "NEW-value-bbbbbbbbbbbbbbbb-NEW2";
  const files = () => ({ ".env.schema": "K=\nJ=\nU=\n", ".env": `K=${OLD}\nJ=${OLD}\n`, ".env.local": `K=${NEW}\nU=${NEW}\nBAD="unterminated\n` });

  it("keys named in an unparseable applied layer report set with no length, last4 or validity", () => {
    const p = project(files());
    const { entries, notes } = listEnvWithNotes(p);
    expect(entry(entries, "K").masked).toEqual({ state: "set" });
    expect(entry(entries, "K").valid).toBeNull();
    expect(entry(entries, "U").masked).toEqual({ state: "set" });
    expect(entry(entries, "J").masked).toMatchObject({ last4: "OLD1" }); // untouched by the broken file
    expect(entries.some((e) => e.key === "BAD")).toBe(false); // names from a raw scan never create entries
    expect(JSON.stringify(entry(entries, "K"))).not.toContain("OLD1");
    expect(JSON.stringify({ entries, notes })).not.toContain("NEW2");
  });

  it("readValues without a file throws ValueFileError naming only the file; per-file reads still work", () => {
    const p = project(files());
    let err: Error | undefined;
    try {
      readValues(p);
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(ValueFileError);
    expect(err!.message).toBe("Could not parse value file: .env.local");
    expect(readValues(p, ".env").get("K")).toBe(OLD);
    expect(() => readValues(p, ".env.local")).toThrow(ValueFileError);
  });

  it.skipIf(process.getuid?.() === 0)("an unreadable applied layer hides lower-layer details and makes readValues throw", () => {
    const p = project({ ".env.schema": "K=\n", ".env": `K=${OLD}\n`, ".env.local": `K=${NEW}\n` });
    fs.chmodSync(path.join(dir, ".env.local"), 0o000);
    try {
      const { entries, notes } = listEnvWithNotes(p);
      expect(entry(entries, "K").masked).toEqual({ state: "set" });
      expect(notes.length).toBeGreaterThan(0);
      expect(() => readValues(p)).toThrow(ValueFileError);
    } finally {
      fs.chmodSync(path.join(dir, ".env.local"), 0o600);
    }
  });
});

describe("notes never carry a value-derived file name", () => {
  it("an environment-specific file that fails is labelled generically, not by its name", () => {
    const p = project({
      ".env.schema": "# @currentEnv=$APP_ENV\n\nAPP_ENV=\nK=\n",
      ".env": "APP_ENV=prod-eu-7\n",
      ".env.prod-eu-7": 'K="unterminated\n',
    });
    const { entries, notes } = listEnvWithNotes(p);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/environment-specific/);
    const json = JSON.stringify({ entries, notes });
    for (const win of ["prod-", "od-eu", "d-eu-", "-eu-7"]) expect(json.includes(win), win).toBe(false);
    expect(entry(entries, "K").masked).toEqual({ state: "set" });
    expect(() => readValues(p)).toThrow(/environment-specific/);
    try {
      readValues(p);
    } catch (e) {
      expect((e as Error).message).not.toContain("prod-eu-7");
    }
  });
});

describe("collectSecrets registers values, never key names", () => {
  it("a reference's key name is not a secret; redact leaves it alone", () => {
    const p = project({ ".env.schema": "BASE=\nDERIVED=\n", ".env": `BASE=base-secret-value\nDERIVED=\${BASE}\n` });
    const secrets = collectSecrets(p);
    expect(secrets).toContain("base-secret-value");
    expect(secrets).not.toContain("BASE");
    expect(redact("key BASE is missing", secrets)).toBe("key BASE is missing");
  });

  it("literal arguments of an opaque call are registered", () => {
    const p = project({ ".env.schema": "X=\n", ".env": 'X=exec("echo literal-arg-secret")\n' });
    expect(collectSecrets(p).some((s) => s.includes("literal-arg-secret"))).toBe(true);
  });
});

describe("raw-scan fallback for a file the parser rejects", () => {
  const scan = (body: string): string[] => collectSecrets(project({ ".env.schema": "K=\n", ".env": body }));
  const BREAK = 'BREAK="unterminated\n';

  it("registers a bare value written before a trailing comment", () => {
    const s = scan(`K=sk-inline-secret-value-123 # rotate me\n${BREAK}`);
    expect(redact("x sk-inline-secret-value-123 y", s)).toBe("x [redacted] y");
  });

  it("registers a quoted value before a trailing comment", () => {
    const s = scan(`K="quoted-secret-value-123" # rotate me\n${BREAK}`);
    expect(redact("x quoted-secret-value-123 y", s)).toBe("x [redacted] y");
  });

  it("registers a token on its own line (no =)", () => {
    const s = scan(`pasted-token-no-equals-456\n${BREAK}`);
    expect(redact("x pasted-token-no-equals-456 y", s)).toBe("x [redacted] y");
  });

  it("registers each continuation line of a triple-quoted block, and the whole block", () => {
    const s = scan(`K="""first-secret-line-aaa\nsecond-secret-line-bbb\nthird-secret-line-ccc"""\n${BREAK}`);
    for (const part of ["first-secret-line-aaa", "second-secret-line-bbb", "third-secret-line-ccc"]) {
      expect(redact(`x ${part} y`, s), part).toBe("x [redacted] y");
    }
    expect(redact("a first-secret-line-aaa\nsecond-secret-line-bbb\nthird-secret-line-ccc b", s)).toBe("a [redacted] b");
  });

  it("registers continuation lines of an unterminated quote", () => {
    const s = scan('K="open-secret-first-line\nopen-secret-second-line\n');
    expect(redact("x open-secret-second-line y", s)).toBe("x [redacted] y");
  });
});

describe("names recovered by the raw scan never create entries", () => {
  const BROKEN = 'BROKEN="unterminated\n';
  const everything = (p: Project) => JSON.stringify(listEnvWithNotes(p));

  it("continuation lines of a multi-line value are not listed as keys", () => {
    const p = project({
      ".env.schema": "CERT=\n",
      ".env.local": `CERT="""-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nQmFzZTY0VGFpbE9mQVByaXZhdGVLZXlNYXRlcmlhbA==\n-----END PRIVATE KEY-----"""\n${BROKEN}`,
    });
    const json = everything(p);
    expect(json).not.toContain("QmFzZTY0");
    expect(json).not.toContain("MIIEvQ");
    expect(entry(listEnv(p), "CERT").masked).toEqual({ state: "set" }); // declared key in the broken layer: set, no details
    expect(listEnv(p).map((e) => e.key)).toEqual(["CERT"]);
  });

  it("a key-shaped continuation line (sk_live_…=) is not listed", () => {
    const p = project({ ".env.schema": "DSN=\n", ".env": `DSN="""first line\nsk_live_51Habcdefghijklmnop=\n"""\n${BROKEN}` });
    expect(everything(p)).not.toContain("sk_live_51H");
  });

  it("a key-shaped line inside a quote block does not hide the detail of a declared key", () => {
    const p = project({ ".env.schema": "K=\nX=\n", ".env": `K=${LONG}\n`, ".env.local": `X="""a\nK=inner\n"""\n${BROKEN}` });
    expect(entry(listEnv(p), "K").masked).toEqual({ state: "set", length: 26, last4: "wxyz" });
    expect(entry(listEnv(p), "X").masked).toEqual({ state: "set" });
  });

  it("the note counts unreadable entries without naming them", () => {
    const p = project({ ".env.schema": "A=\n", ".env": `A=1\nSECRET_NAME_X=2\n${BROKEN}` });
    const { notes } = listEnvWithNotes(p);
    expect(notes.join(" ")).toMatch(/\d+ value-file entr/);
    expect(JSON.stringify(notes)).not.toContain("SECRET_NAME_X");
  });
});

describe("@public in a value file can only tighten", () => {
  const URL = "postgres://admin:hunter2-very-secret@db/prod";
  const schema = "# @sensitive=false\nDB_URL=\n";
  for (const deco of ["@public=false", "@public=forEnv(development)", '@public="true"']) {
    it(`${deco} above the key makes it sensitive`, () => {
      const p = project({ ".env.schema": schema, ".env.local": `# ${deco}\nDB_URL=${URL}\n` });
      const e = entry(listEnv(p), "DB_URL");
      expect(e.sensitive).toBe(true);
      expect(JSON.stringify(e)).not.toContain("hunter2");
      expect(collectSecrets(p)).toContain(URL);
    });
  }
  for (const deco of ["@public", "@public=true"]) {
    it(`${deco} does not loosen a schema-sensitive key`, () => {
      const p = project({ ".env.schema": "DB_URL=\n", ".env.local": `# ${deco}\nDB_URL=${URL}\n` });
      expect(entry(listEnv(p), "DB_URL").sensitive).toBe(true);
    });
  }
  it("a literal @public in a value file leaves an otherwise non-sensitive key readable", () => {
    const p = project({ ".env.schema": schema, ".env.local": "# @public\nDB_URL=plain\n" });
    expect(entry(listEnv(p), "DB_URL")).toMatchObject({ sensitive: false, masked: { full: "plain" } });
  });
});

describe("raw-scan: every line gets the normal handling", () => {
  for (const [label, nl] of [["LF", "\n"], ["CRLF", "\r\n"]] as const) {
    it(`a line that closes an open quote still registers its own assignment (${label})`, () => {
      const body = ["K=\"unterminated", 'J="real-secret-value-xyz"', "L=plain-secret-after-xyz", ""].join(nl);
      const s = collectSecrets(project({ ".env.schema": "K=\n", ".env": body }));
      expect(redact("log: real-secret-value-xyz", s)).toBe("log: [redacted]");
      expect(redact("log: plain-secret-after-xyz", s)).toBe("log: [redacted]");
    });
  }
});

describe("unusual undeclared names (a pasted token parsed as a key)", () => {
  const TOKEN = "dGhpc0lzQVNlY3JldFRva2VuVmFsdWVYeXo";
  it("is withheld from the listing, counted in a note, and registered for redaction", () => {
    const p = project({ ".env.schema": "A=\n", ".env": `A=1\n${TOKEN}==\nweird.name-x=hello-there-value\n` });
    const { entries, notes } = listEnvWithNotes(p);
    const json = JSON.stringify({ entries, notes });
    expect(json).not.toContain(TOKEN.slice(0, 12));
    expect(json).not.toContain("weird.name");
    expect(notes.join(" ")).toContain("2 undeclared entries with unusual names were hidden");
    expect(redact(`leak ${TOKEN} here`, collectSecrets(p))).toBe("leak [redacted] here");
  });

  it("ordinary names are still listed", () => {
    const p = project({ ".env.schema": "A=\n", ".env": "STRIPE_SECRET_KEY=abc\nlowercase_key=abc\nA1=abc\n" });
    expect(listEnv(p).map((e) => e.key).sort()).toEqual(["A", "A1", "STRIPE_SECRET_KEY", "lowercase_key"]);
  });
});

describe("token-like undeclared names (best effort)", () => {
  const MISSED: Array<[string, string]> = [
    ["22-char base64", "q83vEjRWeJASNFZ4kKvN7w"],
    ["31-char mixed", "aB3dE5gH7jK9mN1pQ3sT5vX7zC9eF1h"],
    ["40-char hex starting with a letter", "a3f9c2e17b4d8a60f1c3e5b79d2a4c6e8f0b1d3a"],
    ["64-char hex starting with a letter", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["40-char lower-only", "qwertyuiopasdfghjklzxcvbnmqwertyuiopasdf"],
    ["40-char upper-only", "QWERTYUIOPASDFGHJKLZXCVBNMQWERTYUIOPASDF"],
  ];
  for (const [label, tok] of MISSED) {
    it(`${label} is withheld from the listing and registered`, () => {
      const p = project({ ".env.schema": "A=\n", ".env": `A=1\n${tok}==\n` });
      const { entries, notes } = listEnvWithNotes(p);
      expect(JSON.stringify({ entries, notes })).not.toContain(tok.slice(0, 10));
      expect(notes.join(" ")).toContain("1 undeclared entries with unusual names were hidden");
      expect(redact(`x ${tok} y`, collectSecrets(p))).toBe("x [redacted] y");
    });
  }

  for (const [label, tok] of MISSED) {
    it(`${label} is withheld by its shape alone (value is not the padding signature)`, () => {
      const p = project({ ".env.schema": "A=\n", ".env": `A=1\n${tok}=value-1\n` });
      expect(listEnv(p).map((e) => e.key)).toEqual(["A"]);
    });
  }

  it("the padding signature (value is exactly =) is withheld whatever the name looks like", () => {
    const p = project({ ".env.schema": "A=\n", ".env": "A=1\nabcdefghijklmnopqrstu==\n" });
    const json = JSON.stringify(listEnvWithNotes(p));
    expect(json).not.toContain("abcdefghij");
  });

  it("ordinary names are still listed", () => {
    const names = ["STRIPE_SECRET_KEY", "lowercase_key", "A1", "SOME_VERY_LONG_FEATURE_FLAG_NAME_FOR_X", "APP__NESTED__VALUE", "apiBaseUrl", "port", "debug", "node_env"];
    const p = project({ ".env.schema": "A=\n", ".env": names.map((n) => `${n}=abc`).join("\n") + "\n" });
    expect(listEnv(p).map((e) => e.key).filter((k) => k !== "A").sort()).toEqual([...names].sort());
  });

  it("500 random 16-31 char mixed-case alnum tokens pasted as tok== never appear in the listing", () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const toks: string[] = [];
    for (let i = 0; i < 500; i++) {
      const len = 16 + Math.floor(rnd() * 16);
      toks.push(Array.from({ length: len }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join(""));
    }
    const p = project({ ".env.schema": "A=\n", ".env": "A=1\n" + toks.map((t) => `${t}==`).join("\n") + "\n" });
    const json = JSON.stringify(listEnvWithNotes(p));
    for (const t of toks) expect(json.includes(t), t).toBe(false);
  });

  it("a bare D= that exists only in a broken layer is not reported as set", () => {
    const p = project({ ".env.schema": "D=\nE=\n", ".env": 'D=\nE=real-value\nBROKEN="unterminated\n' });
    expect(entry(listEnv(p), "D").masked).toEqual({ state: "unset" });
    expect(entry(listEnv(p), "E").masked).toEqual({ state: "set" });
  });
});

describe("header @defaultSensitive=false", () => {
  const HDR = "# @defaultSensitive=false\n\n";

  it("with header false, listEnv shows full value and valid for PORT/NODE_ENV; collectSecrets does not register them", () => {
    const p = project({
      ".env.schema": HDR + "# @type=port\nPORT=\n\n# @type=enum(development, production)\nNODE_ENV=\n\n# @type=string(startsWith=sk_)\nPREFIXED=\n\n# @type=number\nBAD_NUM=\n\n# @type=boolean\nFLAG=\n\n# @type=url\nURL=\n",
      ".env": "PORT=3000\nNODE_ENV=development\nPREFIXED=sk_hello\nBAD_NUM=abc\nFLAG=true\nURL=https://example.com\n",
    });
    const e = listEnv(p);
    expect(entry(e, "PORT")).toMatchObject({ sensitive: false, valid: true });
    expect(JSON.stringify(entry(e, "PORT").masked)).toContain("3000");
    expect(entry(e, "NODE_ENV")).toMatchObject({ sensitive: false, valid: true });
    expect(JSON.stringify(entry(e, "NODE_ENV").masked)).toContain("development");
    expect(entry(e, "PREFIXED").valid).toBe(true);
    expect(entry(e, "BAD_NUM").valid).toBe(false);
    expect(entry(e, "FLAG").valid).toBe(true);
    expect(entry(e, "URL").valid).toBe(true);
    const secrets = [...collectSecrets(p)];
    for (const v of ["3000", "development", "sk_hello", "abc", "true", "https://example.com"]) expect(secrets).not.toContain(v);
    expect(redact("PORT is 3000 in development", collectSecrets(p))).toBe("PORT is 3000 in development");
  });

  it("with header false, @sensitive items, value-file @sensitive, @proxy and undeclared keys are still masked and registered", () => {
    const p = project({
      ".env.schema": HDR + "# @sensitive\nSCHEMA_SECRET=\n\nVF_SECRET=\n\nPROXIED=\n\nOPEN=\n",
      ".env": "SCHEMA_SECRET=schema-secret-value-1\nVF_SECRET=vf-secret-value-22\nPROXIED=proxied-value-333\nOPEN=open-value-4444\nUNDECLARED=undeclared-value-55\n",
      ".env.local": "# @sensitive\nVF_SECRET=vf-secret-value-22\n# @proxy\nPROXIED=proxied-value-333\n",
    });
    const e = listEnv(p);
    for (const k of ["SCHEMA_SECRET", "VF_SECRET", "PROXIED", "UNDECLARED"]) {
      expect(entry(e, k).sensitive, k).toBe(true);
      expect(entry(e, k).valid, k).toBeNull();
    }
    expect(entry(e, "OPEN").sensitive).toBe(false);
    const json = JSON.stringify(e);
    for (const v of ["schema-secret-value-1", "vf-secret-value-22", "proxied-value-333", "undeclared-value-55"]) expect(json).not.toContain(v);
    const secrets = [...collectSecrets(p)];
    for (const v of ["schema-secret-value-1", "vf-secret-value-22", "proxied-value-333", "undeclared-value-55"]) expect(secrets).toContain(v);
    expect(secrets).not.toContain("open-value-4444");
  });

  it("a @defaultSensitive=false in a value file never loosens", () => {
    const p = project({
      ".env.schema": "K=\n",
      ".env": "# @defaultSensitive=false\n\nK=value-in-env-12345\nU=undeclared-val-9999\n",
      ".env.local": "# @defaultSensitive=false\n\n# @sensitive=false\nU=x\n",
    });
    expect(entry(listEnv(p), "K").sensitive).toBe(true);
    expect(JSON.stringify(listEnv(p))).not.toContain("value-in-env-12345");
    expect(entry(listEnv(p), "U").sensitive).toBe(true);
    expect([...collectSecrets(p)]).toContain("value-in-env-12345");
  });

  it("a custom-typed item stays sensitive, in the schema and when only a value file declares the type", () => {
    const p = project({
      ".env.schema": HDR + "# @type=opServiceAccountToken\nOP_TOKEN=\n\nVF_TYPED=\n\n# @type=string(startsWith=sk_)\nOK=\n",
      ".env.local": "OP_TOKEN=ops_secret_token_value_1\nOK=sk_visible\n# @type=customPluginType\nVF_TYPED=typed-secret-value-22\n",
    });
    const e = listEnv(p);
    expect(entry(e, "OP_TOKEN").sensitive).toBe(true);
    expect(entry(e, "VF_TYPED").sensitive).toBe(true);
    expect(entry(e, "OK")).toMatchObject({ sensitive: false, valid: true });
    expect(JSON.stringify(e)).not.toContain("ops_secret_token_value_1");
    expect(JSON.stringify(e)).not.toContain("typed-secret-value-22");
    const secrets = [...collectSecrets(p)];
    expect(secrets).toContain("ops_secret_token_value_1");
    expect(secrets).toContain("typed-secret-value-22");
    expect(secrets).not.toContain("sk_visible");
  });

  it("a value file's @defaultSensitive that is not exactly one literal false tightens its keys", () => {
    for (const [file, hdr] of [[".env.local", "# @defaultSensitive=true"], [".env", "# @defaultSensitive=inferFromPrefix(PUBLIC_)"], [".env", "# @defaultSensitive"], [".env", "# @defaultSensitive=false\n# @defaultSensitive=false"], [".env", '# @defaultSensitive="false"']] as const) {
      const p = project({ ".env.schema": HDR + "API_KEY=\n\nOTHER=\n", [file]: `${hdr}\n\nAPI_KEY=sk_live_abcdef123456\n` });
      const e = listEnv(p);
      expect(entry(e, "API_KEY").sensitive, hdr).toBe(true);
      expect(JSON.stringify(e), hdr).not.toContain("sk_live_abcdef123456");
      expect([...collectSecrets(p)], hdr).toContain("sk_live_abcdef123456");
      expect(entry(e, "OTHER").sensitive, hdr).toBe(false); // keys that file does not define are untouched
    }
  });

  it("a value file's literal @defaultSensitive=false does not loosen a schema that is sensitive", () => {
    const p = project({ ".env.schema": "API_KEY=\n", ".env.local": "# @defaultSensitive=false\n\nAPI_KEY=sk_live_abcdef123456\n" });
    expect(entry(listEnv(p), "API_KEY").sensitive).toBe(true);
  });

  it("a value-file managed cell from a resolver that implies sensitivity is flagged sensitive", () => {
    const p = project({ ".env.schema": HDR + "A=\n\nB=\n\nC=\n\nD=\n", ".env": 'A=keychain("svc")\nB=varlock("x")\nC=${D}\nD=1\n' });
    const e = listEnv(p);
    expect(entry(e, "A")).toMatchObject({ sensitive: true, managed: true });
    expect(entry(e, "B").sensitive).toBe(true);
    expect(entry(e, "C").sensitive).toBe(false);
  });

  it("a schema @proxy item is sensitive under header false", () => {
    const p = project({ ".env.schema": HDR + "# @proxy\nI=\n", ".env": "I=proxied-secret-9999\n" });
    expect(entry(listEnv(p), "I").sensitive).toBe(true);
  });

  it("items with an unrecognised decorator are masked and registered, in the schema and in a value file", () => {
    const secrets = ["SENTINEL-abc123XYZ-secret-9876", "wrong-Case-Marker-value-44", "valuefile-unknown-dec-5555"];
    const p = project({
      ".env.schema": HDR + `# @Sensitive\nA=\n\n# @secret\nB=\n\nC=\n\n# @optional\nOPT=\n\n# @icon=mdi:key\nICO=\n`,
      ".env": `A=${secrets[0]}\nB=${secrets[1]}\nC=${secrets[2]}\nOPT=visible-opt\nICO=visible-ico\n`,
      ".env.local": "# @secret\nC=" + secrets[2] + "\n",
    });
    const e = listEnv(p);
    for (const k of ["A", "B", "C"]) expect(entry(e, k).sensitive, k).toBe(true);
    expect(entry(e, "OPT")).toMatchObject({ sensitive: false });
    expect(entry(e, "ICO")).toMatchObject({ sensitive: false });
    const json = JSON.stringify(e);
    for (const secret of secrets) {
      const chars = Array.from(secret);
      for (let i = 0; i + 5 <= chars.length - 4; i++) expect(json.includes(chars.slice(i, i + 5).join("")), secret).toBe(false); // last4 is shown by design
    }
    const reg = [...collectSecrets(p)];
    for (const secret of secrets) expect(reg).toContain(secret);
    expect(reg).not.toContain("visible-opt");
  });

  it("mixed schema: no 5-char window of any sensitive value leaks, non-sensitive values are shown", () => {
    const secrets = ["SENTINEL-abc123XYZ-secret-9876", "another-Sentinel-Zq81-secret", "third-hidden-Value-77aa"];
    const p = project({
      ".env.schema": HDR + "PORT=\n\n# @sensitive\nA=\n\n# @sensitive\nB=\n\nC=\n",
      ".env": `PORT=3000\nA=${secrets[0]}\nB=${secrets[1]}\nC=${secrets[2]}\nD=${secrets[0]}x\n`,
      ".env.local": "# @proxy\nC=" + secrets[2] + "\n",
    });
    const json = JSON.stringify(listEnvWithNotes(p));
    for (const secret of secrets) {
      const chars = Array.from(secret);
      for (let i = 0; i + 5 <= chars.length; i++) expect(json.includes(chars.slice(i, i + 5).join("")), secret).toBe(false);
    }
    expect(json).toContain("3000");
  });
});
