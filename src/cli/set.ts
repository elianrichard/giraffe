import { NoSchemaError, findProject } from '../core/project.js';
import { listEnvWithNotes } from '../core/status.js';
import { writeValue, type ValueWriteResult } from '../core/value-write.js';
import * as copy from '../ui/copy.js';
import type { Command, Io } from './index.js';

/** What the hidden prompt produced. Anything but `value` means nothing may be saved. */
export type HiddenInput =
  | { status: "value"; value: string }
  | { status: "cancelled" }
  /** Text followed the first line break (a multi-line paste): refused, never truncated. */
  | { status: "multiline" }
  /** A control character (TAB included) was typed or pasted: refused, never silently dropped. */
  | { status: "control" };

/** Where `giraffe set` reads the value from. Injectable for tests; the default is the process's own terminal. */
export interface SetTerminal {
  /** Whether stdin is a terminal. `giraffe set` refuses (exit 2) otherwise: a value must never come from a pipe or argv. */
  isTTY: boolean;
  /** Read one line WITHOUT echo. */
  readSecret(prompt: string): Promise<HiddenInput>;
}

interface RawInput {
  isTTY?: boolean;
  setRawMode(mode: boolean): unknown;
  setEncoding(enc: BufferEncoding): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: "data", fn: (chunk: string) => void): unknown;
  removeListener(event: "data", fn: (chunk: string) => void): unknown;
}

const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
/** After the line ends, input is read and discarded until this long passes with nothing arriving. */
export const QUIET_MS = 150;

/**
 * Read one line from a TTY in raw mode: no echo, no readline (so no history). The value is exactly what was typed or
 * the read is refused:
 *  - Enter ends the line. Input keeps being read and DISCARDED until QUIET_MS pass with nothing new, and only then is
 *    raw mode turned off, so the rest of a paste can never reach the shell. Anything but whitespace after the first
 *    line break (in the same chunk or a later one) makes the result `multiline`.
 *  - Bracketed paste is enabled while reading, so pasted text arrives between markers (dropped) and is kept verbatim.
 *  - Backspace deletes, Ctrl-U clears, Ctrl-C cancels, Ctrl-D cancels on an empty line (else ends it). Other escape
 *    sequences (arrow keys) are ignored. Any other control character, TAB included, makes the result `control`.
 * Raw mode and bracketed paste are always restored.
 */
export function readHidden(
  input: RawInput,
  output: { write(s: string): unknown },
  prompt: string,
  opts: { quietMs?: number } = {},
): Promise<HiddenInput> {
  const quietMs = opts.quietMs ?? QUIET_MS;
  return new Promise((resolve) => {
    let chars: string[] = [];
    let escape: string | null = null; // the escape sequence being read, after ESC
    let ended: "line" | "cancel" | null = null;
    let multiline = false;
    let control = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      input.removeListener("data", onData);
      try {
        input.setRawMode(false);
      } finally {
        input.pause();
        output.write(PASTE_OFF);
        output.write("\n");
        if (ended === "cancel") resolve({ status: "cancelled" });
        else if (multiline) resolve({ status: "multiline" });
        else if (control) resolve({ status: "control" });
        else resolve({ status: "value", value: chars.join("") });
      }
    };
    const end = (how: "line" | "cancel") => {
      ended ??= how;
    };
    const onData = (chunk: string) => {
      for (const ch of String(chunk)) {
        if (escape !== null) {
          escape += ch;
          if (/[A-Za-z~]/.test(ch) || escape.length > 16) escape = null; // paste markers and arrows: not part of the value
          continue;
        }
        if (ch === "\x1b") {
          escape = "";
          continue;
        }
        if (ended !== null) {
          if (!/\s/.test(ch)) multiline = true; // text after the line ended: a multi-line paste
          continue;
        }
        if (ch === "\r" || ch === "\n") end("line");
        else if (ch === "\x03") end("cancel");
        else if (ch === "\x04") end(chars.length === 0 ? "cancel" : "line");
        else if (ch === "\x7f" || ch === "\b") chars = chars.slice(0, -1);
        else if (ch === "\x15") chars = [];
        else if (ch < " " || (ch >= "\x7f" && ch <= "\x9f")) control = true;
        else chars.push(ch);
      }
      if (ended !== null) {
        clearTimeout(timer);
        timer = setTimeout(finish, quietMs); // drain: keep swallowing input until it goes quiet
      }
    };
    input.setRawMode(true); // before the prompt: nothing typed after the prompt appears can be echoed
    input.setEncoding("utf8");
    input.on("data", onData);
    input.resume();
    output.write(PASTE_ON);
    output.write(prompt);
  });
}

const processTerminal = (): SetTerminal => ({
  isTTY: Boolean(process.stdin.isTTY),
  readSecret: (prompt) => readHidden(process.stdin as unknown as RawInput, process.stderr, prompt),
});

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function refusalText(r: Extract<ValueWriteResult, { status: 'refused' }>, key: string): string {
  if (r.code === 'DUPLICATE') return r.lines && r.file !== undefined ? copy.duplicate(key, r.file, r.lines[0], r.lines[1]) : copy.FAILED;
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
  const value = input.value;
  let r = writeValue(root, key, value, { wait: true });
  if (r.status === 'needs-ack') {
    io.out(copy.QUOTING_WARNING);
    const answer = await term.readSecret('Save anyway? [y/N] ');
    if (answer.status !== 'value' || !/^y(es)?$/i.test(answer.value.trim())) {
      io.err('Not saved.');
      return 1;
    }
    r = writeValue(root, key, value, { wait: true, acknowledged: true });
  }
  if (r.status === 'saved' && !r.effective) {
    io.err(copy.SAVED_NOT_EFFECTIVE);
    return 1;
  }
  if (r.status === 'saved') {
    io.out(`Saved ${key}.`);
    if (!r.durable) io.out(copy.SAVED_NOT_DURABLE);
    for (const w of r.warnings) io.err(w);
    return 0;
  }
  io.err(r.status === 'refused' ? refusalText(r, key) : copy.FAILED);
  return 1;
}

export const setCommand: Command = (args, io) => runSetCommand(process.cwd(), args, io);
