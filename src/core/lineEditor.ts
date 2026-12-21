// Byte-level line editor: the only component allowed to write .env / schema files.
//
// It never parses-and-reserializes a file. It scans for key definitions, then splices
// exactly the target bytes. All scanning happens on a latin1 view of the bytes, so every
// string index is also a byte offset and untouched bytes (NUL, non-UTF-8, BOM) never
// pass through a text decoder.
//
// Quote state is carried across lines: a line inside another key's multiline quoted value
// is never a definition. An unterminated quote swallows the rest of the file (conservative).

export class KeyNotFoundError extends Error {
  constructor(key: string) {
    super(`key not found: ${key}`);
    this.name = "KeyNotFoundError";
  }
}

export class AmbiguousKeyError extends Error {
  constructor(
    key: string,
    public readonly lines: number[],
  ) {
    super(`key defined more than once: ${key} (lines ${lines.join(", ")})`);
    this.name = "AmbiguousKeyError";
  }
}

/** Lines replaced by an edit. `start` is 0-based, counted after a leading BOM is set aside. */
export interface EditSpan {
  start: number;
  oldLines: number;
  newLines: number;
}

export interface EditResult {
  bytes: Uint8Array;
  span: EditSpan;
}

interface Definition {
  key: string;
  startLine: number; // 0-based
  endLine: number; // 0-based, inclusive (last line of a multiline value)
  lineStart: number; // byte offset of the first line
  lineEnd: number; // byte offset just past the last line's terminator
  keyStart: number;
  keyEnd: number;
  valueStart: number; // replaceable value region [valueStart, valueEnd)
  valueEnd: number;
  unterminated: boolean;
}

interface Scan {
  text: string; // latin1 view: index === byte offset
  bom: number; // 3 when a UTF-8 BOM leads the file, else 0
  lineCount: number;
  defs: Definition[];
}

const DEF = /([ \t]*(?:export[ \t]+)?)([^\s=#]+)([ \t]*=)/y;
const VALID_KEY = /^[^\s=#"'`]+$/;
const QUOTES = ['"""', "```", '"', "'", "`"];

function isBlank(c: string | undefined): boolean {
  return c === " " || c === "\t";
}

function countNewlines(text: string, from: number, to: number): number {
  let n = 0;
  for (let i = text.indexOf("\n", from); i >= 0 && i < to; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/** Index just past the closing delimiter, or -1 when the quote never closes. */
function findClose(text: string, from: number, delim: string): number {
  if (delim === '"') {
    for (let i = from; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === '"') return i + 1;
    }
    return -1;
  }
  const at = text.indexOf(delim, from);
  return at < 0 ? -1 : at + delim.length;
}

function scan(file: Uint8Array): Scan {
  const text = Buffer.from(file.buffer, file.byteOffset, file.byteLength).toString("latin1");
  const bom = text.startsWith("\xef\xbb\xbf") ? 3 : 0;
  const defs: Definition[] = [];
  let pos = bom;
  let line = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? text.length : nl + 1;
    const contentEnd = nl > pos && text[nl - 1] === "\r" ? nl - 1 : nl < 0 ? text.length : nl;
    DEF.lastIndex = pos;
    const m = DEF.exec(text);
    if (!m) {
      pos = lineEnd;
      line++;
      continue;
    }
    const keyStart = pos + m[1]!.length;
    const keyEnd = keyStart + m[2]!.length;
    const afterEq = pos + m[0].length;
    let vs = afterEq;
    while (vs < contentEnd && isBlank(text[vs])) vs++;
    const delim = QUOTES.find((q) => text.startsWith(q, vs));
    let valueStart = vs;
    let valueEnd: number;
    let end = lineEnd;
    let unterminated = false;
    if (delim) {
      const close = findClose(text, vs + delim.length, delim);
      if (close < 0) {
        unterminated = true;
        valueEnd = end = text.length;
      } else {
        valueEnd = close;
        const closeNl = text.indexOf("\n", close);
        end = closeNl < 0 ? text.length : closeNl + 1;
      }
    } else {
      // Unquoted: the value stops before whitespace + "#" (an inline comment).
      let commentAt = -1;
      for (let j = text.indexOf("#", afterEq); j >= 0 && j < contentEnd; j = text.indexOf("#", j + 1)) {
        if (j > afterEq && isBlank(text[j - 1])) {
          commentAt = j;
          break;
        }
      }
      if (commentAt >= 0) {
        valueEnd = commentAt;
        while (valueEnd > afterEq && isBlank(text[valueEnd - 1])) valueEnd--;
      } else {
        valueEnd = contentEnd;
        while (valueEnd > afterEq && isBlank(text[valueEnd - 1])) valueEnd--;
      }
      if (valueEnd <= vs) valueStart = valueEnd = afterEq; // empty value: insert right after "="
    }
    const endLine = line + countNewlines(text, pos, end - (end > pos && text[end - 1] === "\n" ? 1 : 0));
    defs.push({
      key: m[2]!,
      startLine: line,
      endLine,
      lineStart: pos,
      lineEnd: end,
      keyStart,
      keyEnd,
      valueStart,
      valueEnd,
      unterminated,
    });
    line = endLine + 1;
    pos = end;
  }
  return { text, bom, lineCount: line, defs };
}

const latin1Key = (key: string): string => Buffer.from(key, "utf8").toString("latin1");

function definitionsOf(s: Scan, key: string): Definition[] {
  const k = latin1Key(key);
  return s.defs.filter((d) => d.key === k);
}

function single(s: Scan, key: string): Definition {
  const found = definitionsOf(s, key);
  if (found.length === 0) throw new KeyNotFoundError(key);
  if (found.length > 1) throw new AmbiguousKeyError(key, found.map((d) => d.startLine + 1));
  return found[0]!;
}

function assertTerminated(d: Definition, key: string): void {
  if (d.unterminated) throw new Error(`unterminated quoted value for key: ${key}`);
}

function assertValidKey(key: string): void {
  if (!VALID_KEY.test(key)) throw new Error("invalid key name");
}

function countLines(s: string): number {
  return countNewlines(s, 0, s.length) + (s.length > 0 && !s.endsWith("\n") ? 1 : 0);
}

/** Splice `[from, to)` of the file with `replacement`; report the span of whole lines affected. */
function splice(
  file: Uint8Array,
  s: Scan,
  d: Definition,
  from: number,
  to: number,
  replacement: string,
  encoding: BufferEncoding,
): EditResult {
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const rep = Buffer.from(replacement, encoding);
  const out = Buffer.concat([bytes.subarray(0, from), rep, bytes.subarray(to)]);
  const newSegment = s.text.slice(d.lineStart, from) + rep.toString("latin1") + s.text.slice(to, d.lineEnd);
  return {
    bytes: new Uint8Array(out),
    span: { start: d.startLine, oldLines: d.endLine - d.startLine + 1, newLines: countLines(newSegment) },
  };
}

/** 1-based line numbers of every definition of `key` (optional `export` prefix). */
export function findKeyLines(file: Uint8Array, key: string): number[] {
  return definitionsOf(scan(file), key).map((d) => d.startLine + 1);
}

/** Replace the value of `key` with already-encoded text; spacing, `export`, and a trailing comment stay. */
export function setLiteralValue(file: Uint8Array, key: string, encodedValue: string): EditResult {
  const s = scan(file);
  const d = single(s, key);
  assertTerminated(d, key);
  return splice(file, s, d, d.valueStart, d.valueEnd, encodedValue, "utf8");
}

/** Add `KEY=encodedValue` as a new last line, using the file's own line terminator. */
export function appendKey(file: Uint8Array, key: string, encodedValue: string): EditResult {
  assertValidKey(key);
  const s = scan(file);
  if (definitionsOf(s, key).length > 0) throw new Error(`key already defined: ${key}`);
  if (s.defs.some((d) => d.unterminated)) throw new Error("cannot append after an unterminated quoted value");
  const lastNl = s.text.lastIndexOf("\n");
  const eol = lastNl > 0 && s.text[lastNl - 1] === "\r" ? "\r\n" : "\n";
  const lacksFinalNewline = s.text.length > s.bom && !s.text.endsWith("\n");
  const addition = Buffer.concat([
    Buffer.from(lacksFinalNewline ? eol : ""),
    Buffer.from(`${key}=${encodedValue}${eol}`, "utf8"),
  ]);
  const bytes = new Uint8Array(Buffer.concat([file, addition]));
  // When the previous last line lacks its terminator, adding one changes that line too,
  // so it belongs to the span (oldLines 1, newLines 2).
  const span = lacksFinalNewline
    ? { start: s.lineCount - 1, oldLines: 1, newLines: 2 }
    : { start: s.lineCount, oldLines: 0, newLines: 1 };
  return { bytes, span };
}

/** Change only the key token of a definition; the value bytes stay identical. */
export function renameKey(file: Uint8Array, from: string, to: string): EditResult {
  assertValidKey(to);
  const s = scan(file);
  const d = single(s, from);
  if (from !== to && definitionsOf(s, to).length > 0) throw new Error(`key already defined: ${to}`);
  return splice(file, s, d, d.keyStart, d.keyEnd, to, "utf8");
}
