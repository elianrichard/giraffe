// `giraffe ui`: opens the browser first, prints the URL only on a TTY, runs until idle shutdown or a signal.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runUiCommand, type UiCommandDeps } from "../../src/cli/ui.js";
import { startUi, type UiDeps, type UiHandle } from "../../src/ui/server.js";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-uicmd-")));
  fs.writeFileSync(path.join(dir, ".env.schema"), "A=\n");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function harness(tty: boolean) {
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const signals = new Map<string, () => void>();
  let handle: UiHandle | undefined;
  let deps: UiDeps | undefined;
  const d: UiCommandDeps = {
    start: async (project, given) => {
      deps = given;
      const h = await startUi(project, { ...given, opener: () => {}, isTTY: () => tty, schedule: () => () => {} });
      handle = {
        open: (id) => (calls.push("open"), h.open(id)),
        printableUrl: () => (calls.push("printableUrl"), h.printableUrl()),
        close: () => (calls.push("close"), h.close()),
        isOpen: () => h.isOpen(),
      };
      return handle;
    },
    onSignal: (sig, fn) => void signals.set(sig, fn),
    offSignal: (sig) => void signals.delete(sig),
  };
  return {
    d,
    calls,
    out,
    err,
    signals,
    io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) },
    handle: () => handle!,
    deps: () => deps!,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe("giraffe ui", () => {
  it("giraffe ui prints no URL when stdout is not a TTY", async () => {
    const h = harness(false);
    const done = runUiCommand(dir, [], h.io, h.d);
    await settle();
    expect(h.out).toEqual(["giraffe ui is running. Check your browser."]);
    expect(h.out.join("")).not.toMatch(/http|code=/);
    h.signals.get("SIGINT")!();
    expect(await done).toBe(0);
  });

  it("calls open() first, then printableUrl(); prints the URL on a TTY", async () => {
    const h = harness(true);
    const done = runUiCommand(dir, [], h.io, h.d);
    await settle();
    expect(h.calls.slice(0, 2)).toEqual(["open", "printableUrl"]);
    expect(h.out.join("\n")).toMatch(/http:\/\/127\.0\.0\.1:\d+\/\?code=/);
    h.signals.get("SIGTERM")!();
    expect(await done).toBe(0);
    expect(h.handle().isOpen()).toBe(false);
    expect(h.signals.size).toBe(0); // handlers removed
  });

  it("exits when the server closes on its own (idle shutdown, via onClose)", async () => {
    const h = harness(false);
    const done = runUiCommand(dir, [], h.io, h.d);
    await settle();
    await h.handle().close(); // what the idle tick does
    expect(await done).toBe(0);
    expect(h.signals.size).toBe(0);
  });

  it("bad arguments exit 2; no schema exits 1 with its copy", async () => {
    const h = harness(false);
    expect(await runUiCommand(dir, ["--port", "1"], h.io, h.d)).toBe(2);
    fs.rmSync(path.join(dir, ".env.schema"));
    const n = harness(false);
    expect(await runUiCommand(dir, [], n.io, n.d)).toBe(1);
    expect(n.err.join("")).toMatch(/varlock init/);
  });

  // fix round 2 (b): the launch page could not be made safe -> a clear fixed line, never "Check your browser."
  it("when open() fails: a fixed line; without a TTY the server closes and exits 1; on a TTY the URL is still printed", async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-uibase-")));
    try {
      fs.writeFileSync(path.join(base, `giraffe-launch-${process.getuid!()}`), "blocker");
      for (const tty of [false, true]) {
        const out: string[] = [];
        const err: string[] = [];
        const signals = new Map<string, () => void>();
        let h: UiHandle | undefined;
        const d: UiCommandDeps = {
          start: async (project, given) =>
            (h = await startUi(project, { ...given, launchDir: base, opener: () => {}, isTTY: () => tty, schedule: () => () => {} })),
          onSignal: (sig, fn) => void signals.set(sig, fn),
          offSignal: (sig) => void signals.delete(sig),
        };
        const done = runUiCommand(dir, [], { out: (s) => void out.push(s), err: (s) => void err.push(s) }, d);
        await settle();
        expect(err).toEqual(["giraffe ui could not prepare the browser launch page safely, so it did not open your browser."]);
        expect(out.join("\n")).not.toContain("Check your browser.");
        if (!tty) {
          expect(await done).toBe(1);
          expect(h!.isOpen()).toBe(false);
          expect(signals.size).toBe(0);
        } else {
          expect(out.join("\n")).toMatch(/http:\/\/127\.0\.0\.1:\d+\/\?code=/);
          signals.get("SIGINT")!();
          expect(await done).toBe(0);
        }
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

