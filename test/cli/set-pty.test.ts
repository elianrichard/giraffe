// Real-terminal integration for `giraffe set` (fix round 1, I1): a multi-line paste is refused and its remainder never
// reaches the parent shell. Uses python3's pty module and bash's `read -t` (no new dependency). Skipped, with the reason
// printed, on Windows (no pty) and where python3 with pty or bash is missing (node:24-alpine has neither).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function ptyUnavailable(): string | null {
  if (process.platform === "win32") return "Windows has no pty";
  if (spawnSync("python3", ["-c", "import pty"], { stdio: "ignore" }).status !== 0) return "python3 with the pty module is not available";
  if (spawnSync("bash", ["--norc", "--noprofile", "-c", 'read -t 1 X <<< "y"'], { stdio: "ignore" }).status !== 0) return "bash with `read -t` is not available";
  return null;
}
const PTY_SKIP = ptyUnavailable();
if (PTY_SKIP !== null) console.warn(`[set-pty] real-terminal tests skipped: ${PTY_SKIP}`);
let build: string;
let proj: string;

const DRIVER = `
import os, pty, sys, time, select
main, chunks, delay = sys.argv[1], sys.argv[2:-1], float(sys.argv[-1])
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "--norc", "--noprofile", "-c",
        'node "$0" set API_KEY; echo "EXIT=$?"; stty -a; read -t 1 X; echo "SHELL_GOT=[$X]"', main])
out = b""
def pump(t):
    global out
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                d = os.read(fd, 4096)
            except OSError:
                return False
            if not d:
                return False
            out += d
    return True
deadline = time.time() + 10
while b"input hidden" not in out and time.time() < deadline:
    if not pump(0.1): break
for c in chunks:
    if c.startswith("@"):
        pump(float(c[1:]))
        continue
    os.write(fd, c.encode().decode("unicode_escape").encode("latin-1"))
    pump(delay)
while pump(0.2):
    if b"SHELL_GOT=" in out and out.rstrip().endswith(b"]"): break
    if time.time() > deadline + 5: break
sys.stdout.write(out.decode(errors="replace"))
`;

function drive(chunks: string[], delay = 0.05): string {
  return execFileSync("python3", ["-c", DRIVER, path.join(build, "dist/cli/main.js"), ...chunks, String(delay)], {
    cwd: proj,
    encoding: "utf8",
    timeout: 30_000,
  });
}

describe.skipIf(PTY_SKIP !== null)("giraffe set in a real pty", () => {
  beforeAll(() => {
    build = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-ptybuild-"));
    execFileSync("npx", ["tsc", "-p", "tsconfig.build.json", "--outDir", path.join(build, "dist")], { stdio: "ignore" });
    fs.symlinkSync(path.resolve("node_modules"), path.join(build, "node_modules"));
    fs.writeFileSync(path.join(build, "package.json"), fs.readFileSync(path.resolve("package.json")));
  }, 120_000);
  afterAll(() => fs.rmSync(build, { recursive: true, force: true }));

  const fresh = () => {
    proj = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-ptyproj-")));
    fs.writeFileSync(path.join(proj, ".env.schema"), "# @sensitive\nAPI_KEY=\n");
    fs.writeFileSync(path.join(proj, ".env"), "API_KEY=old\n", { mode: 0o600 });
  };
  const env = () => fs.readFileSync(path.join(proj, ".env"), "utf8");
  /** After exit the terminal is back in cooked mode with echo (the driver runs `stty -a` right after the command). */
  const expectSaneTty = (out: string) => {
    expect(out).toMatch(/(^|\s)icanon(\s|$)/m);
    expect(out).toMatch(/(^|\s)echo(\s|$)/m);
    expect(out).not.toMatch(/(^|\s)-(icanon|echo|isig)(\s|$)/m);
  };

  it("a one-line value is saved", () => {
    fresh();
    const out = drive(["good-secret\\r"]);
    expect(out).toContain("Saved API_KEY.");
    expect(out).toContain("EXIT=0");
    expect(out).not.toContain("good-secret");
    expect(env()).toBe("API_KEY=good-secret\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("a multi-line paste in one chunk is refused; nothing saved; nothing reaches the shell", () => {
    fresh();
    const out = drive(["line1-secret\\nline2-secret\\n"]);
    expect(out).toContain("EXIT=1");
    expect(out).toContain("SHELL_GOT=[]");
    expect(out).not.toContain("secret");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("a second chunk arriving after Enter is drained, refused, and never read by the shell", () => {
    fresh();
    const out = drive(["part1-secret\\n", "part2-secret-LEAK\\n"], 0.02);
    expect(out).toContain("EXIT=1");
    expect(out).toContain("SHELL_GOT=[]");
    expect(out).not.toContain("LEAK");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  // fix round 2 (I1'): the escape parser never swallows a control byte and refuses non-CSI escapes
  it("ESC then Ctrl-C cancels (exit 130); the old value is kept; later typing saves nothing", () => {
    fresh();
    const out = drive(["PTYSECRETabc\\x1b\\x03", "@0.4", "FINAL\\n"]);
    expect(out).toContain("EXIT=130");
    expect(out).not.toContain("Saved API_KEY.");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  // fix round 4: ESC then CR is refused (the ESC was typed; dropping it would save a different value). The command
  // still ends (the CR is not swallowed: a swallowed CR would hang until the driver's deadline).
  it("ESC then CR is refused (the CR still ends the line); nothing saved", () => {
    fresh();
    const out = drive(["abc\\x1b\\r"]);
    expect(out).toContain("EXIT=1");
    expect(out).toContain("control character");
    expect(env()).toBe("API_KEY=old\n");
    expectSaneTty(out);
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("SS3 (F1) and Alt-x are refused; nothing saved", () => {
    for (const chunk of ["ab\\x1bOPcd\\r", "ab\\x1bxcd\\r"]) {
      fresh();
      const out = drive([chunk]);
      expect(out).toContain("EXIT=1");
      expect(out).toContain("control character");
      expect(env()).toBe("API_KEY=old\n");
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 30_000);

  it("an unterminated bracketed paste is refused; nothing saved", () => {
    fresh();
    const out = drive(["\\x1b[200~unterminated-secret\\r"]);
    expect(out).toContain("EXIT=1");
    expect(out).toContain("paste did not finish");
    expect(out).not.toContain("unterminated-secret");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("a multi-line paste split over more than 150 ms (201~ late) is refused; the tail never reaches the shell", () => {
    fresh();
    const out = drive(["\\x1b[200~line1-secret\\n", "@0.4", "line2-LEAK\\x1b[201~"]);
    expect(out).toContain("EXIT=1");
    expect(out).toContain("SHELL_GOT=[]");
    expect(out).not.toContain("LEAK");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  // fix round 3 (NEW-1): the y/N answer is read raw with the drain; a paste there is "No" and never reaches the shell
  const SCHEMA_WAIT = "@0.6";
  it("y/N: an unbracketed multi-line paste is not an answer; nothing saved; nothing reaches the shell", () => {
    fresh();
    const out = drive(["PTYSECRET x y\\r", SCHEMA_WAIT, "y\\nPASTEDecho pwned\\n"]);
    expect(out).toContain("Save anyway?");
    expect(out).toContain("Not saved.");
    expect(out).toContain("EXIT=1");
    expect(out).toContain("SHELL_GOT=[]");
    expect(out).not.toContain("PASTED");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("y/N: a marker-wrapped paste is not an answer; nothing saved; nothing reaches the shell", () => {
    fresh();
    const out = drive(["PTYSECRET x y\\r", SCHEMA_WAIT, "\\x1b[200~y\\nPASTEDecho pwned\\n\\x1b[201~"]);
    expect(out).toContain("Not saved.");
    expect(out).toContain("EXIT=1");
    expect(out).toContain("SHELL_GOT=[]");
    expect(out).not.toContain("PASTED");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("y/N: a single pasted y (bracketed) is not an answer", () => {
    fresh();
    const out = drive(["PTYSECRET x y\\r", SCHEMA_WAIT, "\\x1b[200~y\\x1b[201~\\r"]);
    expect(out).toContain("Not saved.");
    expect(out).toContain("EXIT=1");
    expect(env()).toBe("API_KEY=old\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("y/N: a typed y saves (echoed), exit 0", () => {
    fresh();
    const out = drive(["PTYSECRET x y\\r", SCHEMA_WAIT, "y\\r"]);
    expect(out).toContain("EXIT=0");
    expect(out).not.toContain("PTYSECRET");
    expect(env()).toBe("API_KEY='PTYSECRET x y'\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  // fix round 3 (I1'): the saved value is exactly the bytes entered, or the command refuses
  for (const [name, chunk] of [
    ["Left arrow", "PTYSECRETab\\x1b[DX\\r"],
    ["Delete key", "PTYSECRETab\\x1b[3~X\\r"],
    ["stray 201~", "PTYSECRETab\\x1b[201~X\\r"],
    ["SGR inside a paste", "\\x1b[200~PTYSECRET\\x1b[31mab\\x1b[201~\\r"],
    ["DEL inside a paste", "\\x1b[200~PTYSECRETabc\\x7fd\\x1b[201~\\r"],
    ["Ctrl-U inside a paste", "\\x1b[200~PTYSECRETabc\\x15d\\x1b[201~\\r"],
    ["Ctrl-D inside a paste", "\\x1b[200~PTYSECRETabc\\x04"],
    ["invalid UTF-8", "PTYSECRETab\\xe9cd\\r"],
  ] as const) {
    it(`${name}: refused with the control-character copy; nothing saved`, () => {
      fresh();
      const chunks = name === "Ctrl-D inside a paste" ? [chunk, "@0.3", "\\x1b[201~\\r"] : [chunk];
      const out = drive(chunks);
      expect(out).toContain("EXIT=1");
      expect(out).toContain("control character");
      expect(env()).toBe("API_KEY=old\n");
      fs.rmSync(proj, { recursive: true, force: true });
    }, 30_000);
  }

  // fix round 4 (I1' leftover): an escape cut short inside a paste is refused, never dropped
  for (const [name, chunks] of [
    ["ESC then LF inside a paste", ["\\x1b[200~PTYSECRETabc\\x1b\\n\\x1b[201~"]],
    ["partial CSI then LF inside a paste", ["\\x1b[200~PTYSECRETabc\\x1b[1\\n\\x1b[201~"]],
    ["ESC then CR inside a paste", ["\\x1b[200~PTYSECRETabc\\x1b\\r\\x1b[201~"]],
    ["ESC then 201~", ["\\x1b[200~PTYSECRETabc\\x1b\\x1b[201~\\r"]],
    ["partial CSI then 201~", ["\\x1b[200~PTYSECRETabc\\x1b[1\\x1b[201~\\r"]],
    ["ESC at the end of a write, 201~ in the next", ["\\x1b[200~PTYSECRETabc\\x1b", "@0.2", "\\x1b[201~\\r"]],
    ["ESC then Backspace outside a paste", ["PTYSECRETabcd\\x1b\\x7f\\r"]],
  ] as const) {
    it(`${name}: refused with the control-character copy; nothing saved; terminal restored`, () => {
      fresh();
      const out = drive([...chunks]);
      expect(out).toContain("EXIT=1");
      expect(out).toContain("control character");
      expect(out).toContain("SHELL_GOT=[]");
      expect(out).not.toContain("PTYSECRET");
      expect(env()).toBe("API_KEY=old\n");
      expectSaneTty(out);
      fs.rmSync(proj, { recursive: true, force: true });
    }, 30_000);
  }

  // fix round 4: a leading U+FEFF (BOM) is kept. It is an invisible character, so the quoting warning asks first;
  // "y" saves it exactly (byte-compared), anything else saves nothing. Never saved without it.
  const bomEnv = Buffer.from("API_KEY='\ufeffPTYbom'\n", "utf8");
  for (const [name, chunk] of [
    ["typed", "\\xef\\xbb\\xbfPTYbom\\r"],
    ["pasted", "\\x1b[200~\\xef\\xbb\\xbfPTYbom\\x1b[201~\\r"],
  ] as const) {
    it(`a leading BOM (${name}) is kept: y saves it byte-exact`, () => {
      fresh();
      const out = drive([chunk, SCHEMA_WAIT, "y\\r"]);
      expect(out).toContain("Save anyway?");
      expect(out).toContain("EXIT=0");
      expect(fs.readFileSync(path.join(proj, ".env"))).toEqual(bomEnv);
      expectSaneTty(out);
      fs.rmSync(proj, { recursive: true, force: true });
    }, 30_000);
  }

  it("a leading BOM split over two writes (EF BB | BF ...) is kept", () => {
    fresh();
    const out = drive(["\\xef\\xbb", "@0.1", "\\xbfPTYbom\\r", SCHEMA_WAIT, "y\\r"]);
    expect(out).toContain("EXIT=0");
    expect(fs.readFileSync(path.join(proj, ".env"))).toEqual(bomEnv);
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("a leading BOM, answer N: nothing saved", () => {
    fresh();
    const out = drive(["\\xef\\xbb\\xbfPTYbom\\r", SCHEMA_WAIT, "n\\r"]);
    expect(out).toContain("Not saved.");
    expect(out).toContain("EXIT=1");
    expect(env()).toBe("API_KEY=old\n");
    expectSaneTty(out);
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);

  it("valid UTF-8 is kept exactly", () => {
    fresh();
    const out = drive(["PTY\\xc3\\xa9cd\\r"]);
    expect(out).toContain("EXIT=0");
    expect(env()).toBe("API_KEY=PTY\u00e9cd\n");
    fs.rmSync(proj, { recursive: true, force: true });
  }, 30_000);
});

