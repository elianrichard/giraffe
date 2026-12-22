// Task 13 fix round 2 (I1'): readHidden's escape parser accepts ONLY CSI sequences, never swallows a control byte,
// refuses any other escape; an open bracketed paste holds the drain; Ctrl-C during the drain cancels; the y/N
// acknowledgement is read with visible echo; an empty value gets its own copy; SIGTERM restores the terminal.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readHidden, runSetCommand, type HiddenInput, type SetTerminal } from "../../src/cli/set.js";
import * as copy from "../../src/ui/copy.js";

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

const run = async (chunks: Array<string | number>, opts: { quietMs?: number; pasteWaitMs?: number } = {}) => {
  const input = new FakeTty();
  const written: string[] = [];
  const pending = readHidden(input as never, { write: (s: string) => (written.push(s), true) }, "P: ", { quietMs: 20, pasteWaitMs: 150, ...opts });
  for (const c of chunks) {
    if (typeof c === "number") await new Promise((r) => setTimeout(r, c));
    else input.emit("data", c);
  }
  const result = await pending;
  return { result, written: written.join(""), raw: input.raw, listeners: input.listenerCount("data") };
};

describe("readHidden escape parsing (CSI only)", () => {
  it("ESC then Ctrl-C cancels (the control byte aborts the escape and is handled)", async () => {
    expect((await run(["PTYSECRETabc\x1b\x03"])).result).toEqual({ status: "cancelled" });
    expect((await run(["abc\x1b[1\x03"])).result).toEqual({ status: "cancelled" }); // mid-CSI too
  });

  // fix round 4: the cut-short escape is refused (was: dropped, value "abc"). The result still arrives, so the CR is
  // never swallowed (a swallowed CR would never end the line and the test would time out).
  it("ESC then CR ends the line (never swallowed) and the cut-short escape is refused", async () => {
    expect((await run(["abc\x1b\r"])).result).toEqual({ status: "control" });
    expect((await run(["abc\x1b[\r"])).result).toEqual({ status: "control" });
  });

  it("SS3 (ESC O P, F1) and Meta (ESC x, Alt-x) are refused, never dropped or kept", async () => {
    expect((await run(["ab\x1bOPcd\r"])).result).toEqual({ status: "control" });
    expect((await run(["ab\x1bxcd\r"])).result).toEqual({ status: "control" });
  });

  it("complete CSI sequences outside a paste (arrows) are refused (round 3); malformed or over-long CSI is refused", async () => {
    expect((await run(["ab\x1b[Dcd\x1b[1;5A\r"])).result).toEqual({ status: "control" });
    expect((await run(["ab\x1b[1;é\r"])).result).toEqual({ status: "control" }); // a byte outside the CSI ranges
    expect((await run(["ab\x1b[ 1A\r"])).result).toEqual({ status: "control" }); // a parameter after an intermediate
    expect((await run([`ab\x1b[${"1".repeat(40)}A\r`])).result).toEqual({ status: "control" });
  });

  it("an open bracketed paste holds the drain until 201~ arrives (a slow link splitting a multi-line paste)", async () => {
    const r = await run(["\x1b[200~line1\n", 80, "line2-LEAK\x1b[201~"], { quietMs: 20, pasteWaitMs: 1000 });
    expect(r.result).toEqual({ status: "multiline" });
    expect(r.raw).toEqual([true, false]);
  });

  it("a single-line paste split over a pause is kept whole", async () => {
    expect((await run(["\x1b[200~sec", 60, "ret\x1b[201~\r"])).result).toEqual({ status: "value", value: "secret" });
  });

  it("a paste that never closes is refused after the paste wait (never saved, never hangs)", async () => {
    const t0 = Date.now();
    const r = await run(["\x1b[200~secret\r"], { quietMs: 20, pasteWaitMs: 120 });
    expect(r.result).toEqual({ status: "incomplete" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(r.raw).toEqual([true, false]);
  });

  it("Ctrl-C during the drain cancels (not the multi-line refusal)", async () => {
    expect((await run(["abc\r", 5, "\x03"], { quietMs: 60 })).result).toEqual({ status: "cancelled" });
    expect((await run(["abc\rmore\x03"])).result).toEqual({ status: "cancelled" });
  });
});

describe("readHidden restores the terminal on SIGTERM / exit", () => {
  class FakeProc extends EventEmitter {
    exits: number[] = [];
    exit(code: number) {
      this.exits.push(code);
    }
  }
  it("SIGTERM: raw mode off, bracketed paste off, exit 143; handlers removed after a normal finish", async () => {
    const input = new FakeTty();
    const written: string[] = [];
    const proc = new FakeProc();
    void readHidden(input as never, { write: (s: string) => (written.push(s), true) }, "P: ", { quietMs: 10, proc });
    input.emit("data", "abc");
    proc.emit("SIGTERM");
    expect(input.raw).toEqual([true, false]);
    expect(written.join("")).toContain("\x1b[?2004l");
    expect(proc.exits).toEqual([143]);

    const input2 = new FakeTty();
    const proc2 = new FakeProc();
    const p2 = readHidden(input2 as never, { write: () => true }, "P: ", { quietMs: 10, proc: proc2 });
    expect(proc2.listenerCount("SIGTERM")).toBe(1);
    expect(proc2.listenerCount("exit")).toBe(1);
    input2.emit("data", "v\r");
    await p2;
    expect(proc2.listenerCount("SIGTERM") + proc2.listenerCount("SIGHUP") + proc2.listenerCount("exit")).toBe(0);
  });

  it("exit: bracketed paste off and raw mode restored (best effort)", () => {
    const input = new FakeTty();
    const written: string[] = [];
    const proc = new FakeProc();
    void readHidden(input as never, { write: (s: string) => (written.push(s), true) }, "P: ", { proc });
    proc.emit("exit", 0);
    expect(input.raw).toEqual([true, false]);
    expect(written.join("")).toContain("\x1b[?2004l");
  });
});

describe("giraffe set acknowledgement and empty value", () => {
  let dir: string;
  const p = (n: string) => path.join(dir, n);
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-setf2-")));
    fs.writeFileSync(p(".env.schema"), "# @sensitive\nAPI_KEY=\n");
    fs.writeFileSync(p(".env"), "API_KEY=old\n", { mode: 0o600 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function term(secret: HiddenInput, line: string | null) {
    const calls: string[] = [];
    const t: SetTerminal = {
      isTTY: true,
      readSecret: async (prompt) => (calls.push(`secret:${prompt}`), secret),
      readLine: async (prompt) => (calls.push(`line:${prompt}`), line),
    };
    return { t, calls };
  }
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) }, out, err };
  };

  it("the y/N question is read with VISIBLE echo (readLine), never hidden input", async () => {
    const { t, calls } = term({ status: "value", value: "a b" }, "y");
    const o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, t)).toBe(0);
    expect(calls).toEqual(["secret:Value for API_KEY (input hidden): ", "line:Save anyway? [y/N] "]);
    expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY='a b'\n");
    const n = term({ status: "value", value: "a b" }, null); // EOF
    expect(await runSetCommand(dir, ["API_KEY"], io().io, n.t)).toBe(1);
  });

  it("an empty value shows its own copy (not the quoting warning) and is saved as \"\" on yes", async () => {
    const { t } = term({ status: "value", value: "" }, "y");
    const o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, t)).toBe(0);
    expect(o.out).toContain(copy.EMPTY_VALUE_WARNING);
    expect(o.out.join("\n")).not.toContain(copy.QUOTING_WARNING);
    expect(fs.readFileSync(p(".env"), "utf8")).toBe('API_KEY=""\n');
  });

  it("an incomplete paste is refused with its own copy, nothing written", async () => {
    const { t } = term({ status: "incomplete" }, null);
    const o = io();
    expect(await runSetCommand(dir, ["API_KEY"], o.io, t)).toBe(1);
    expect(o.err).toEqual([copy.PASTE_INCOMPLETE]);
    expect(fs.readFileSync(p(".env"), "utf8")).toBe("API_KEY=old\n");
  });
});
