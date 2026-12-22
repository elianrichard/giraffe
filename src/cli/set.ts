import { NoSchemaError, findProject } from '../core/project.js';
import { listEnvWithNotes } from '../core/status.js';
import { writeValue, type ValueWriteResult } from '../core/value-write.js';
import * as copy from '../ui/copy.js';
import type { Command, Io } from './index.js';

/** Where `giraffe set` reads the value from. Injectable for tests; the default is the process's own terminal. */
export interface SetTerminal {
  /** Whether stdin is a terminal. `giraffe set` refuses (exit 2) otherwise: a value must never come from a pipe or argv. */
  isTTY: boolean;
  /** Read one line WITHOUT echo. null when the user cancels (Ctrl-C, or Ctrl-D on an empty line). */
  readSecret(prompt: string): Promise<string | null>;
}

interface RawInput {
  isTTY?: boolean;
  setRawMode(mode: boolean): unknown;
  setEncoding(enc: BufferEncoding): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: 'data', fn: (chunk: string) => void): unknown;
  removeListener(event: 'data', fn: (chunk: string) => void): unknown;
}

/**
 * Read one line from a TTY in raw mode: no echo, no readline (so no history), nothing written back but the prompt
 * and a final newline. Enter ends the line (anything after it in a pasted chunk is dropped); Backspace deletes;
 * Ctrl-U clears; Ctrl-C cancels; Ctrl-D cancels on an empty line, else ends it; escape sequences (arrows, bracketed
 * paste markers) and other control characters are ignored. Raw mode is always restored.
 */
export function readHidden(input: RawInput, output: { write(s: string): unknown }, prompt: string): Promise<string | null> {
  return new Promise((resolve) => {
    let chars: string[] = [];
    let inEscape = false;
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      input.removeListener('data', onData);
      try {
        input.setRawMode(false);
      } finally {
        input.pause();
        output.write('\n');
        resolve(v);
      }
    };
    const onData = (chunk: string) => {
      for (const ch of String(chunk)) {
        if (done) return;
        if (inEscape) {
          if (/[A-Za-z~]/.test(ch)) inEscape = false;
          continue;
        }
        if (ch === '\x1b') inEscape = true;
        else if (ch === '\r' || ch === '\n') return finish(chars.join(''));
        else if (ch === '\x03') return finish(null);
        else if (ch === '\x04') return finish(chars.length === 0 ? null : chars.join(''));
        else if (ch === '\x7f' || ch === '\b') chars = chars.slice(0, -1);
        else if (ch === '\x15') chars = [];
        else if (ch >= ' ') chars.push(ch);
      }
    };
    output.write(prompt);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.resume();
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

  const value = await term.readSecret(`Value for ${key} (input hidden): `);
  if (value === null) {
    io.err('Cancelled. Nothing was saved.');
    return 130;
  }
  let r = writeValue(root, key, value, { wait: true });
  if (r.status === 'needs-ack') {
    io.out(copy.QUOTING_WARNING);
    const answer = await term.readSecret('Save anyway? [y/N] ');
    if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
      io.err('Not saved.');
      return 1;
    }
    r = writeValue(root, key, value, { wait: true, acknowledged: true });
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
