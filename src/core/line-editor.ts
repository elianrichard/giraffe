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

/** The new encoded value would not form exactly one well-formed value (message never contains it). */
export class InvalidValueError extends Error {
  constructor() {
    super("encoded value is not a single well-formed value");
    this.name = "InvalidValueError";
  }
}

/** The existing value has a shape the editor refuses to rewrite (e.g. junk after a closing quote). */
export class UnsupportedValueFormError extends Error {
  constructor(
    key: string,
    public readonly line: number,
  ) {
    super(`unsupported value form for key: ${key} (line ${line})`);
    this.name = "UnsupportedValueFormError";
  }
}

export class KeyExistsError extends Error {
  constructor(
    key: string,
    public readonly lines: number[],
  ) {
    super(`key already defined: ${key} (lines ${lines.join(", ")})`);
    this.name = "KeyExistsError";
  }
}

export class InvalidKeyError extends Error {
  constructor() {
    super("invalid key name");
    this.name = "InvalidKeyError";
  }
}

export class UnterminatedQuoteError extends Error {
  constructor(
    key: string,
    public readonly line: number,
  ) {
    super(`unterminated quoted value for key: ${key} (line ${line})`);
    this.name = "UnterminatedQuoteError";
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
  quoted: boolean;
  junk: boolean; // non-comment text follows the closing quote
}

interface Scan {
  text: string; // latin1 view: index === byte offset
  bom: number; // 3 when a UTF-8 BOM leads the file, else 0
  lineCount: number;
  defs: Definition[];
}

const DEF = /([ \t]*(?:export[ \t]+)?)([^\s=#]+)([ \t]*=)/y;
const VALID_NEW_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const QUOTED_TAIL = /^(?:[ \t]*|[ \t]+#[^\r\n]*)$/;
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
    let junk = false;
    if (delim) {
      const close = findClose(text, vs + delim.length, delim);
      if (close < 0) {
        unterminated = true;
        valueEnd = end = text.length;
      } else {
        valueEnd = close;
        const closeNl = text.indexOf("\n", close);
        end = closeNl < 0 ? text.length : closeNl + 1;
        // Only blanks, end of line, or a blank-preceded "#" comment may follow the closing quote.
        // (Single quotes do not honor \' : 'it\'s' closes at the second quote and trips this check.)
        const tailEnd = closeNl < 0 ? text.length : closeNl > close && text[closeNl - 1] === "\r" ? closeNl - 1 : closeNl;
        junk = !QUOTED_TAIL.test(text.slice(close, tailEnd));
      }
    } else {
      // Unquoted: the value stops before whitespace + "#" (an inline comment).
      // The search is bounded to this line (an unbounded indexOf made the scan quadratic).
      let commentAt = -1;
      for (let j = afterEq + 1; j < contentEnd; j++) {
        if (text[j] === "#" && isBlank(text[j - 1])) {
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
      quoted: delim !== undefined,
      junk,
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
  if (d.unterminated) throw new UnterminatedQuoteError(key, d.startLine + 1);
}

function assertValidNewKey(key: string): void {
  if (!VALID_NEW_KEY.test(key)) throw new InvalidKeyError();
}

/**
 * The encoded value must scan, after "K=", as exactly one definition: terminated, no junk after a
 * closing quote, value ending at the end of the text (an unquoted value may not carry a comment,
 * trailing blank, or line break); a quoted value may be followed only by blanks or a " # comment".
 */
function assertValidEncodedValue(encodedValue: string): void {
  const probe = Buffer.from(`K=${encodedValue}`, "utf8");
  const s = scan(probe);
  const d = s.defs[0];
  if (s.defs.length !== 1 || !d || d.unterminated || d.junk) throw new InvalidValueError();
  const tail = s.text.slice(d.valueEnd);
  if (d.quoted ? !QUOTED_TAIL.test(tail) : tail !== "" || /[\r\n]/.test(s.text.slice(d.valueStart))) {
    throw new InvalidValueError();
  }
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
  if (d.junk) throw new UnsupportedValueFormError(key, d.startLine + 1);
  assertValidEncodedValue(encodedValue);
  return splice(file, s, d, d.valueStart, d.valueEnd, encodedValue, "utf8");
}

/** Add `KEY=encodedValue` as a new last line, using the file's own line terminator. */
export function appendKey(file: Uint8Array, key: string, encodedValue: string): EditResult {
  assertValidNewKey(key);
  assertValidEncodedValue(encodedValue);
  const s = scan(file);
  const existing = definitionsOf(s, key);
  if (existing.length > 0) throw new KeyExistsError(key, existing.map((d) => d.startLine + 1));
  const open = s.defs.find((d) => d.unterminated);
  if (open) throw new UnterminatedQuoteError(open.key, open.startLine + 1);
  const lastNl = s.text.lastIndexOf("\n");
  const eol = lastNl > 0 && s.text[lastNl - 1] === "\r" ? "\r\n" : "\n";
  const lacksFinalNewline = s.text.length > s.bom && !s.text.endsWith("\n");
  const line = `${key}=${encodedValue}${eol}`;
  // A new key straight under a comment would attach to it (decorators like `# @sensitive=false`
  // would apply to the new key). Separate it with a blank line.
  const lastStart = Math.max(s.text.lastIndexOf("\n", s.text.length - (lacksFinalNewline ? 1 : 2)) + 1, s.bom);
  const lastLine = s.text.slice(lastStart);
  const lastIsComment =
    s.lineCount > 0 &&
    /^[ \t]*#/.test(lastLine) &&
    !s.defs.some((d) => d.startLine <= s.lineCount - 1 && s.lineCount - 1 <= d.endLine);
  const blank = lastIsComment ? eol : "";
  const addition = Buffer.concat([
    Buffer.from(lacksFinalNewline ? eol : ""),
    Buffer.from(blank),
    Buffer.from(line, "utf8"),
  ]);
  const bytes = new Uint8Array(Buffer.concat([file, addition]));
  // When the previous last line lacks its terminator, adding one changes that line too,
  // so it belongs to the span (oldLines 1, plus that line again in newLines).
  const appended = countLines(line) + (lastIsComment ? 1 : 0);
  const span = lacksFinalNewline
    ? { start: s.lineCount - 1, oldLines: 1, newLines: 1 + appended }
    : { start: s.lineCount, oldLines: 0, newLines: appended };
  return { bytes, span };
}

/** Change only the key token of a definition; the value bytes stay identical. */
export function renameKey(file: Uint8Array, from: string, to: string): EditResult {
  assertValidNewKey(to);
  const s = scan(file);
  const d = single(s, from);
  const clash = from === to ? [] : definitionsOf(s, to);
  if (clash.length > 0) throw new KeyExistsError(to, clash.map((c) => c.startLine + 1));
  return splice(file, s, d, d.keyStart, d.keyEnd, to, "utf8");
}

// ---------------------------------------------------------------------------------------------
// Whole-line primitives for schema edits (src/core/schema-edit.ts). Lines are 0-based, counted after a BOM.

/** Every key defined in the file (decoded as UTF-8), in order; lines inside a multiline value are never definitions. */
export function definedKeys(file: Uint8Array): string[] {
  return scan(file).defs.map((d) => Buffer.from(d.key, "latin1").toString("utf8"));
}

/** An item's lines: `[start, defStart)` are the contiguous comment lines directly above it, `[defStart, end]` its definition. */
export interface ItemBlock {
  start: number;
  defStart: number;
  end: number;
}

/** Byte offsets of each line start (after the BOM), plus the end of the text. */
function lineStarts(s: Scan): number[] {
  const starts: number[] = [];
  let pos = s.bom;
  while (pos < s.text.length) {
    starts.push(pos);
    const nl = s.text.indexOf("\n", pos);
    pos = nl < 0 ? s.text.length : nl + 1;
  }
  starts.push(s.text.length);
  return starts;
}

const COMMENT_LINE = /^[ \t]*#/;
const DIVIDER = /^[ \t]*#[ \t]*---/;

/** The block of `key` (throws KeyNotFoundError / AmbiguousKeyError). */
export function itemBlock(file: Uint8Array, key: string): ItemBlock {
  const s = scan(file);
  const d = single(s, key);
  const starts = lineStarts(s);
  const prevEnd = Math.max(-1, ...s.defs.filter((x) => x.endLine < d.startLine).map((x) => x.endLine));
  let start = d.startLine;
  // A `# ---` divider ends a comment block for the parser too: lines above it are not this item's.
  while (start - 1 > prevEnd) {
    const line = s.text.slice(starts[start - 1]!, starts[start]!);
    if (!COMMENT_LINE.test(line) || DIVIDER.test(line)) break;
    start--;
  }
  return { start, defStart: d.startLine, end: d.endLine };
}

function eolOf(s: Scan): string {
  const nl = s.text.indexOf("\n", s.bom);
  return nl > 0 && s.text[nl - 1] === "\r" ? "\r\n" : "\n";
}

/**
 * Replace `oldLines` whole lines from `start` with `lines` (UTF-8 text without terminators), each ended with the
 * file's own terminator. A replaced last line that lacked a terminator gains one (it is inside the span).
 */
export function replaceLines(file: Uint8Array, start: number, oldLines: number, lines: string[]): EditResult {
  const s = scan(file);
  const starts = lineStarts(s);
  const count = starts.length - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(oldLines) || start < 0 || oldLines < 0 || start + oldLines > count) {
    throw new RangeError("line span out of range");
  }
  const eol = eolOf(s);
  for (const l of lines) if (/[\r\n]/.test(l)) throw new InvalidValueError();
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  let from = starts[start]!;
  let to = starts[start + oldLines]!;
  let prefix = "";
  let spanStart = start;
  let spanOld = oldLines;
  // Inserting after a last line that lacks its terminator: that line gets one, so it joins the span.
  if (oldLines === 0 && start === count && count > 0 && !s.text.endsWith("\n") && lines.length > 0) {
    from = starts[count - 1]!;
    to = s.text.length;
    prefix = s.text.slice(from, to) + eol;
    spanStart = count - 1;
    spanOld = 1;
  }
  const replacement = Buffer.concat([Buffer.from(prefix, "latin1"), Buffer.from(lines.map((l) => l + eol).join(""), "utf8")]);
  const out = Buffer.concat([bytes.subarray(0, from), replacement, bytes.subarray(to)]);
  return {
    bytes: new Uint8Array(out),
    span: { start: spanStart, oldLines: spanOld, newLines: lines.length + (prefix ? 1 : 0) },
  };
}

/**
 * Append `lines` as a new block at the end. A non-empty file whose last line is not blank gets a blank line first,
 * so the block never joins a trailing comment, an orphan block or the header (their decorators would apply to it).
 */
export function appendBlock(file: Uint8Array, lines: string[]): EditResult {
  const s = scan(file);
  const open = s.defs.find((d) => d.unterminated);
  if (open) throw new UnterminatedQuoteError(open.key, open.startLine + 1);
  const starts = lineStarts(s);
  const count = starts.length - 1;
  const last = count > 0 ? s.text.slice(starts[count - 1]!, starts[count]!) : "";
  const needsBlank = count > 0 && !/^[ \t]*\r?\n?$/.test(last);
  return replaceLines(file, count, 0, needsBlank ? ["", ...lines] : lines);
}
