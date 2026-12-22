// Task 13 fix round 3: the saved value is EXACTLY the bytes entered, or the command refuses.
//  - every CSI outside a paste (arrows, Delete, Home/End) is refused, like SS3; a stray 201~ too;
//  - inside a bracketed paste every C0 byte but CR/LF (and Ctrl-C, which cancels), DEL, C1 and every escape other than
//    the closing 201~ is refused (never applied as editing);
//  - invalid UTF-8 is refused (fatal decoder), never replaced with U+FFFD;
//  - the y/N answer is read in raw mode with manual echo, bracketed paste on, the drain, and a paste means "No";
//  - SIGINT restores the terminal and exits 130.
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { readHidden } from "../../src/cli/set.js";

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

const run = async (chunks: Array<string | number | Buffer>, opts: { echo?: boolean; refusePaste?: boolean } = {}) => {
  const input = new FakeTty();
  const written: string[] = [];
  const pending = readHidden(input as never, { write: (s: string) => (written.push(s), true) }, "P: ", { quietMs: 20, pasteWaitMs: 150, ...opts });
  for (const c of chunks) {
    if (typeof c === "number") await new Promise((r) => setTimeout(r, c));
    else input.emit("data", c);
  }
  return { result: await pending, written: written.join(""), raw: input.raw };
};

describe("CSI outside a paste is refused (never silently dropped)", () => {
  for (const [name, seq] of [
    ["Left", "\x1b[D"],
    ["Right", "\x1b[C"],
    ["Delete", "\x1b[3~"],
    ["Home", "\x1b[H"],
    ["End", "\x1b[F"],
    ["Ctrl-Up", "\x1b[1;5A"],
    ["stray 201~", "\x1b[201~"],
  ] as const) {
    it(name, async () => {
      expect((await run([`PTYSECRETab${seq}X\r`])).result).toEqual({ status: "control" });
    });
  }
});

describe("inside a bracketed paste nothing is applied as editing", () => {
  for (const [name, body] of [
    ["SGR colour", "ab\x1b[31mcd"],
    ["DEL", "abc\x7fd"],
    ["backspace", "abc\bd"],
    ["Ctrl-U", "abc\x15d"],
    ["Ctrl-D", "abc\x04d"],
    ["TAB", "ab\tcd"],
    ["C1", "ab\u0085cd"],
    ["a nested 200~", "ab\x1b[200~cd"],
    ["SS3", "ab\x1bOPcd"],
  ] as const) {
    it(name, async () => {
      expect((await run([`\x1b[200~${body}\x1b[201~\r`])).result).toEqual({ status: "control" });
    });
  }

  it("Ctrl-D inside a paste never submits", async () => {
    const r = await run(["\x1b[200~abc\x04", 40, "\x1b[201~\r"]);
    expect(r.result).toEqual({ status: "control" });
  });

  it("a plain paste is kept exactly, and a trailing newline in the paste is fine", async () => {
    expect((await run(["\x1b[200~s3cr#t $x\x1b[201~\r"])).result).toEqual({ status: "value", value: "s3cr#t $x" });
    expect((await run(["\x1b[200~secret\n\x1b[201~"])).result).toEqual({ status: "value", value: "secret" });
  });
});

describe("UTF-8 is decoded strictly", () => {
  it("an invalid byte is refused (not U+FFFD)", async () => {
    expect((await run([Buffer.from([0x61, 0xe9, 0x62, 0x0d])])).result).toEqual({ status: "control" });
    expect((await run([Buffer.from([0x61, 0xc3, 0x0d])])).result).toEqual({ status: "control" });
  });

  it("an incomplete sequence left at the end (arriving in the drain) is refused", async () => {
    expect((await run(["abc\r", Buffer.from([0xc3])])).result).toEqual({ status: "control" });
  });

  it("a multi-byte character split across chunks is kept", async () => {
    expect((await run([Buffer.from([0x61, 0xc3]), Buffer.from([0xa9, 0x0d])])).result).toEqual({ status: "value", value: "aé" });
  });
});

describe("the y/N answer (echo + refusePaste)", () => {
  it("typed answers are echoed manually, raw mode, bracketed paste on during the prompt", async () => {
    const r = await run(["y\r"], { echo: true, refusePaste: true });
    expect(r.result).toEqual({ status: "value", value: "y" });
    expect(r.written).toBe("\x1b[?2004hP: y\x1b[?2004l\n");
    expect(r.raw).toEqual([true, false]);
  });

  it("a backspace is echoed as an erase", async () => {
    const r = await run(["n\x7fy\r"], { echo: true, refusePaste: true });
    expect(r.result).toEqual({ status: "value", value: "y" });
    expect(r.written).toContain("n\b \by");
  });

  it("a paste is never an answer, and is never echoed", async () => {
    const r = await run(["\x1b[200~y\x1b[201~\r"], { echo: true, refusePaste: true });
    expect(r.result).not.toEqual(expect.objectContaining({ status: "value" }));
    expect(r.written).toBe("\x1b[?2004hP: \x1b[?2004l\n");
  });

  it("more than one line (an unbracketed paste) is refused and drained", async () => {
    const r = await run(["y\nPASTEDecho pwned\n"], { echo: true, refusePaste: true });
    expect(r.result).toEqual({ status: "multiline" });
    expect(r.written).not.toContain("PASTED");
  });
});

describe("SIGINT", () => {
  it("restores raw mode, turns bracketed paste off, exits 130", () => {
    class FakeProc extends EventEmitter {
      exits: number[] = [];
      exit(code: number) {
        this.exits.push(code);
      }
    }
    const input = new FakeTty();
    const written: string[] = [];
    const proc = new FakeProc();
    void readHidden(input as never, { write: (s: string) => (written.push(s), true) }, "P: ", { proc });
    proc.emit("SIGINT");
    expect(input.raw).toEqual([true, false]);
    expect(written.join("")).toContain("\x1b[?2004l");
    expect(proc.exits).toEqual([130]);
  });
});
