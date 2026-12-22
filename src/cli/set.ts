import { gitignoreWarnings } from '../core/gitignore-sync.js';
import { NoSchemaError, findProject, projectAtRoot } from '../core/project.js';
import { label, listEnvWithNotes } from '../core/status.js';
import { writeValue, type ValueWriteResult } from '../core/value-write.js';
import * as copy from '../ui/copy.js';
import type { Command, Io } from './index.js';

/** What the hidden prompt produced. Anything but `value` means nothing may be saved. */
export type HiddenInput =
  | { status: "value"; value: string }
  | { status: "cancelled" }
  /** Text followed the first line break (a multi-line paste): refused, never truncated. */
  | { status: "multiline" }
  /**
   * A control character (TAB included), an editing key or escape sequence (arrows, Delete, SS3, Alt-x), editing inside a
   * paste, or invalid UTF-8: refused, never dropped or applied.
   */
  | { status: "control" }
  /** A bracketed paste opened and never closed (its end marker did not arrive), or (for an answer) any paste: refused. */
  | { status: "incomplete" };

/** Where `giraffe set` reads from. Injectable for tests; the default is the process's own terminal. */
export interface SetTerminal {
  /** Whether stdin is a terminal. `giraffe set` refuses (exit 2) otherwise: a value must never come from a pipe or argv. */
  isTTY: boolean;
  /** Read one line WITHOUT echo (the value). */
  readSecret(prompt: string): Promise<HiddenInput>;
  /**
   * Read a short typed answer (y/N), echoed as typed. A paste, more than one line, or anything but plain typing gives
   * null ("No"); the rest of a paste is drained, never left for the shell.
   */
  readLine(prompt: string): Promise<string | null>;
}

interface RawInput {
  isTTY?: boolean;
  setRawMode(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "data", fn: (chunk: Buffer | string) => void): unknown;
}

type Sig = "SIGTERM" | "SIGHUP" | "SIGINT" | "exit";
/** The process events readHidden listens to while the terminal is in raw mode (injectable for tests). */
interface ProcLike {
  on(event: Sig, fn: () => void): unknown;
  removeListener(event: Sig, fn: () => void): unknown;
  exit(code: number): unknown;
}

const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
/** After the line ends, input is read and discarded until this long passes with nothing arriving. */
export const QUIET_MS = 150;
/** While a bracketed paste is open after the line ended, wait this long (quiet) for its end marker, then refuse. */
export const PASTE_WAIT_MS = 2_000;
/** Longest CSI sequence accepted (after ESC); a longer one is refused. */
const MAX_ESCAPE = 32;

const isC0 = (ch: string) => ch < " "; // includes ESC, CR, LF, Ctrl-C, Ctrl-D, TAB
const isC1OrDel = (ch: string) => ch >= "\x7f" && ch <= "\x9f";

/**
 * Read one line from a TTY in raw mode: no readline (so no history). The value is EXACTLY the bytes entered, or the
 * read is refused:
 *  - Enter ends the line. Input keeps being read and DISCARDED until QUIET_MS pass with nothing new (and no bracketed
 *    paste is still open: then up to PASTE_WAIT_MS for its end marker, else `incomplete`), and only then is raw mode
 *    turned off, so the rest of a paste can never reach the shell. Anything but whitespace after the first line break
 *    makes the result `multiline`.
 *  - Input is decoded as strict UTF-8 (fatal decoder): invalid bytes are `control`, never U+FFFD.
 *  - Escapes: ONLY CSI (`ESC [`, parameter bytes 0x30-0x3F, intermediate bytes 0x20-0x2F, a final byte 0x40-0x7E, at
 *    most MAX_ESCAPE long) is parsed. `200~` opens a bracketed paste and, inside it, `201~` closes it. EVERY other escape
 *    is `control`: arrow keys, Delete, Home/End (the cursor cannot be moved, so the value would not be what it looks
 *    like), SS3 (`ESC O`), Alt-x, a stray `201~`, any escape inside a paste. A control byte arriving inside an escape
 *    (Ctrl-C, CR, ESC, ...) cuts the escape short, which is `control` (the escape is never dropped), and the byte is
 *    then handled as itself: never swallowed. An escape still open when the read finishes is `control` too.
 *  - A leading U+FEFF (BOM) is kept like any other character (the decoder never strips it).
 *  - Typed (outside a paste): Backspace deletes, Ctrl-U clears, Ctrl-D cancels on an empty line (else ends it).
 *    Inside a paste nothing is editing: CR/LF end the line, and every other C0 byte, DEL and C1 is `control`.
 *    Ctrl-C cancels everywhere, also during the drain. Any other control character, TAB included, is `control`.
 *  - `echo`: typed printable characters are echoed (and erased on Backspace / Ctrl-U); pasted text never is.
 *    `refusePaste`: any bracketed paste makes the result `incomplete` (an answer must be typed).
 * Raw mode and bracketed paste are always restored, also on SIGTERM / SIGHUP / SIGINT (then exit 128+n) and at exit.
 */
export function readHidden(
  input: RawInput,
  output: { write(s: string): unknown },
  prompt: string,
  opts: { quietMs?: number; pasteWaitMs?: number; proc?: ProcLike; echo?: boolean; refusePaste?: boolean } = {},
): Promise<HiddenInput> {
  const quietMs = opts.quietMs ?? QUIET_MS;
  const pasteWaitMs = opts.pasteWaitMs ?? PASTE_WAIT_MS;
  const proc = opts.proc;
  const echo = opts.echo === true;
  return new Promise((resolve) => {
    let chars: string[] = [];
    let escape: string | null = null; // the escape sequence being read, after ESC ("" right after ESC)
    let pasting = false;
    let pasted = false;
    let ended: "line" | "cancel" | null = null;
    let multiline = false;
    let control = false;
    let incomplete = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    // ignoreBOM: true keeps a leading U+FEFF (the default strips it at the start of the stream: a different value)
    let decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const restore = () => {
      try {
        input.setRawMode(false);
      } catch {
        // best effort
      }
      try {
        output.write(PASTE_OFF);
      } catch {
        // best effort
      }
    };
    const onExit = () => {
      if (done) return;
      done = true;
      restore();
    };
    const exiting = (code: number) => () => {
      onExit();
      proc?.exit(code);
    };
    const onSigterm = exiting(143);
    const onSighup = exiting(129);
    const onSigint = exiting(130);
    const unhook = () => {
      proc?.removeListener("SIGTERM", onSigterm);
      proc?.removeListener("SIGHUP", onSighup);
      proc?.removeListener("SIGINT", onSigint);
      proc?.removeListener("exit", onExit);
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      input.removeListener("data", onData);
      unhook();
      try {
        decoder.decode(); // an incomplete trailing sequence throws
      } catch {
        control = true;
      }
      if (escape !== null) control = true; // an escape still open at the end (ESC or a partial CSI): never dropped
      try {
        input.setRawMode(false);
      } finally {
        input.pause();
        output.write(PASTE_OFF);
        output.write("\n");
        if (ended === "cancel") resolve({ status: "cancelled" });
        else if (multiline) resolve({ status: "multiline" });
        else if (control) resolve({ status: "control" });
        else if (incomplete || (opts.refusePaste === true && pasted)) resolve({ status: "incomplete" });
        else resolve({ status: "value", value: chars.join("") });
      }
    };
    const end = (how: "line" | "cancel") => {
      if (how === "cancel") ended = "cancel"; // a cancel always wins, also during the drain
      else ended ??= how;
    };
    const show = (s: string) => {
      if (echo && !pasting && ended === null) output.write(s);
    };
    /** One character inside an escape. Returns true when it was consumed by the escape. */
    const escapeByte = (ch: string): boolean => {
      if (isC0(ch)) {
        // cut short (a lone ESC, a partial CSI, then a control byte or another ESC): refused, never dropped. The control
        // byte is then handled as itself (CR still ends the line, Ctrl-C still cancels, ESC starts a new escape).
        control = true;
        escape = null;
        return false;
      }
      if (escape === "") {
        if (ch === "[") escape = "[";
        else {
          control = true; // SS3, Meta (Alt-x), anything but CSI: refused, never dropped
          escape = null;
        }
        return true;
      }
      const seq: string = escape!;
      const c = ch.charCodeAt(0);
      const hasIntermediate = /[\x20-\x2f]/.test(seq.slice(1));
      if (c >= 0x40 && c <= 0x7e) {
        const full = seq + ch;
        escape = null;
        if (!pasting && full === "[200~") pasting = pasted = true;
        else if (pasting && full === "[201~") pasting = false;
        else control = true; // arrows, Delete, Home/End, a stray 201~, any escape inside a paste: refused
        return true;
      }
      if ((c >= 0x30 && c <= 0x3f && !hasIntermediate) || (c >= 0x20 && c <= 0x2f)) {
        escape = seq + ch;
        if (escape.length > MAX_ESCAPE) {
          control = true;
          escape = null;
        }
        return true;
      }
      control = true; // a byte outside the CSI grammar
      escape = null;
      return true;
    };
    const schedule = () => {
      clearTimeout(timer);
      const wait = pasting ? pasteWaitMs : quietMs;
      timer = setTimeout(() => {
        if (pasting && ended !== "cancel") incomplete = true; // the paste never closed: refuse
        finish();
      }, wait);
    };
    const decode = (chunk: Buffer | string): string => {
      if (typeof chunk === "string") return chunk;
      try {
        return decoder.decode(chunk, { stream: true });
      } catch {
        // invalid UTF-8: refused, never replaced. The rest is still read (leniently: the value is already refused) so
        // Enter, Ctrl-C and the drain keep working.
        control = true;
        decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
        return decoder.decode(chunk, { stream: true });
      }
    };
    const onData = (chunk: Buffer | string) => {
      if (done) return;
      for (const ch of decode(chunk)) {
        if (escape !== null && escapeByte(ch)) continue;
        if (ch === "\x1b") {
          escape = "";
          continue;
        }
        if (ch === "\x03") {
          end("cancel");
          continue;
        }
        if (ended !== null) {
          if (!/\s/.test(ch)) multiline = true; // text after the line ended: a multi-line paste
          continue;
        }
        if (ch === "\r" || ch === "\n") end("line");
        else if (pasting && (isC0(ch) || isC1OrDel(ch))) control = true; // nothing inside a paste is editing
        else if (ch === "\x04") end(chars.length === 0 ? "cancel" : "line");
        else if (ch === "\x7f" || ch === "\b") {
          if (chars.length > 0) show("\b \b");
          chars = chars.slice(0, -1);
        } else if (ch === "\x15") {
          show("\b \b".repeat(chars.length));
          chars = [];
        } else if (isC0(ch) || isC1OrDel(ch)) control = true;
        else {
          chars.push(ch);
          show(ch);
        }
      }
      if (ended !== null) schedule(); // drain: keep swallowing input until it goes quiet (and any paste closed)
    };
    input.setRawMode(true); // before the prompt: nothing typed after the prompt appears can be echoed by the terminal
    proc?.on("SIGTERM", onSigterm);
    proc?.on("SIGHUP", onSighup);
    proc?.on("SIGINT", onSigint);
    proc?.on("exit", onExit);
    input.on("data", onData); // raw Buffers: decoded strictly above (no setEncoding, which would insert U+FFFD)
    input.resume();
    output.write(PASTE_ON);
    output.write(prompt);
  });
}

const processTerminal = (): SetTerminal => {
  const stdin = process.stdin as unknown as RawInput;
  const proc = process as unknown as ProcLike;
  return {
    isTTY: Boolean(process.stdin.isTTY),
    readSecret: (prompt) => readHidden(stdin, process.stderr, prompt, { proc }),
    readLine: async (prompt) => {
      const r = await readHidden(stdin, process.stderr, prompt, { proc, echo: true, refusePaste: true });
      return r.status === "value" ? r.value : null;
    },
  };
};

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** gitignore warnings (labelled) for a value file `writeValue` just created. Never throws. */
function createdFileWarnings(root: string, name: string): string[] {
  try {
    return gitignoreWarnings({ ...projectAtRoot(root), valueFiles: [name] }, label);
  } catch {
    return ['Cannot verify .gitignore coverage of the value files.'];
  }
}

function refusalText(r: Extract<ValueWriteResult, { status: 'refused' }>, key: string): string {
  if (r.code === 'DUPLICATE') return r.lines && r.file !== undefined ? copy.duplicate(key, r.file, r.lines[0], r.lines[1]) : copy.FAILED;
  if (r.code === 'ODD_VALUE_FILE') return r.file !== undefined ? copy.oddValueFile(r.file) : copy.FAILED;
  return copy.VALUE_REFUSAL_COPY[r.code];
}

/**
 * `giraffe set <KEY>`: prompt for the value with hidden input and save it through src/core/value-write.ts, the same
 * path the browser uses. Exit 0 saved, 1 refused or not saved, 2 bad arguments or stdin not a terminal, 130 cancelled.
 * Output is fixed text: the key name (a listed key) and copy, never the value, a path, or an error message.
 */
export async function runSetCommand(cwd: string, args: string[], io: Io, term: SetTerminal = processTerminal()): Promise<number> {
  const [key, ...rest] = args;
  if (key === undefined || rest.length > 0 || key.length > 128 || !KEY.test(key)) {
    io.err('Usage: giraffe set <KEY>   (the value is read from the terminal with hidden input)');
    return 2;
  }
  if (!term.isTTY) {
    io.err('giraffe set reads the value from a terminal with hidden input, and stdin is not a terminal. Nothing was saved.');
    return 2;
  }
  let root: string;
  try {
    const project = findProject(cwd);
    root = project.root;
    // Refuse an unknown or managed key before asking for a value (writeValue re-checks everything under the lock).
    const entry = listEnvWithNotes(project).entries.find((e) => e.key === key);
    if (!entry) {
      io.err(copy.UNKNOWN_KEY);
      return 1;
    }
    if (entry.managed) {
      io.err(copy.MANAGED);
      return 1;
    }
  } catch (e) {
    io.err(e instanceof NoSchemaError ? (e.refused ? copy.NO_SCHEMA_REFUSED : copy.NO_SCHEMA) : copy.SCHEMA_UNREADABLE);
    return 1;
  }

  const input = await term.readSecret(`Value for ${key} (input hidden): `);
  if (input.status === 'cancelled') {
    io.err('Cancelled. Nothing was saved.');
    return 130;
  }
  if (input.status === 'multiline') {
    io.err(copy.MULTILINE_INPUT);
    return 1;
  }
  if (input.status === 'control') {
    io.err(copy.INVALID_VALUE);
    return 1;
  }
  if (input.status === 'incomplete') {
    io.err(copy.PASTE_INCOMPLETE);
    return 1;
  }
  const value = input.value;
  let r = writeValue(root, key, value, { wait: true });
  if (r.status === 'needs-ack') {
    io.out(r.reason === 'empty' ? copy.EMPTY_VALUE_WARNING : copy.QUOTING_WARNING);
    const answer = await term.readLine('Save anyway? [y/N] '); // visible: the answer is not a secret
    if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
      io.err('Not saved.');
      return 1;
    }
    r = writeValue(root, key, value, { wait: true, acknowledged: true });
  }
  // the .gitignore check for a newly created file runs here, after the lock is released (CLI only: sync is fine)
  const warnings = r.status === 'saved' && r.createdName !== undefined ? createdFileWarnings(root, r.createdName) : [];
  if (r.status === 'saved' && !r.effective) {
    io.err(copy.SAVED_NOT_EFFECTIVE);
    for (const w of warnings) io.err(w);
    return 1;
  }
  if (r.status === 'saved') {
    io.out(`Saved ${key}.`);
    if (!r.durable) io.out(copy.SAVED_NOT_DURABLE);
    for (const w of warnings) io.err(w);
    return 0;
  }
  io.err(r.status === 'refused' ? refusalText(r, key) : copy.FAILED);
  return 1;
}

export const setCommand: Command = (args, io) => runSetCommand(process.cwd(), args, io);
