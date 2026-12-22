# Giraffe Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build giraffe, an unofficial varlock companion with a secret-blind MCP server, a local browser form for entering values, `.env.example` export, drift and Docker-parity checks, and Claude Code setup.

**Architecture:** One TypeScript package. A shared `src/core` (project discovery, read-only schema parsing, a byte-level line editor with guarded atomic writes, masking, checks) sits under three thin layers: CLI (`src/cli`), local UI server (`src/ui`), and MCP server (`src/mcp`). The MCP layer can write only the schema file and never a value; values are written only from the UI or the CLI.

**Tech Stack:** TypeScript (ESM), Node 22+ (the parser and vitest require it; Node 20 is end-of-life), `tsc` only for build (no bundler), `vitest` for tests, `node:http` and `node:util` `parseArgs` (no web or CLI framework), `@env-spec/parser` 0.6.4 (read-only), `@modelcontextprotocol/sdk` (+ `zod`, its peer).

**Spec:** `docs/superpowers/specs/2026-12-21-env-manager-design.md` (approved 2026-12-21). Read it first; it holds the reasoning behind every rule below.

## Global Constraints

Every task's requirements include these, copied from the spec.

- TypeScript on Node. Minimal runtime dependencies (allowed: `@env-spec/parser`, `@modelcontextprotocol/sdk`, `zod`). Publish with npm provenance and a lockfile. Works offline. No telemetry of any kind.
- Claude Code only for v1 agent setup. Unofficial companion: never claim to be official varlock. Declare a supported varlock version range.
- Only the human ever supplies a value. No MCP tool returns a full secret or writes a value. The MCP server may write only the schema file.
- AI may see, for a sensitive value: the last 4 characters and the length, and only when the value is 20 or more characters. Shorter sensitive values expose only "set" and a length range. Non-sensitive values are readable in full. No prefix reveal in v1.
- New keys default to sensitive. A change is widening if it: marks a secret non-secret, loosens a masking rule, adds a secret to a service's set, or changes any validation constraint (type, regex, enum, length, rename) on a secret key that already has a value. Widening changes are held for browser approval; every AI-made change is logged with an undo.
- `@env-spec/parser` is read-only. All writes (schema and value files) use the line-based byte editor, atomic (exclusive temp file in the same directory, fsync, rename, mode 0600), preserve BOM and CRLF, change only the matched line, and are checked by re-parse; on any unintended change abort and restore the original.
- Secrets never appear in logs, errors, or MCP output. Redaction happens at the logging layer: longest secret first, handles a secret split across chunks, has a minimum secret length, and scrubs error messages, stacks and causes.
- MCP rules (spec, "MCP server"): no fingerprints or hashes of values; no success or error message echoes a value; an unknown key and an off-limits key return the same error text; lower-layer errors are replaced by a fixed message; `await_value` returns only `set` or `not set`.
- UI extras (spec, "Local web UI"): `Sec-Fetch-Site` must be `same-origin` or `none` when present; POST accepts only `application/json` (415 otherwise); launch code and token compared with `crypto.timingSafeEqual`; server shuts down after 15 idle minutes with no pending request.
- Runtime dependencies stay at exactly three. No outbound network calls and no telemetry.
- **Widening is decided by effect, not by change kind.** For every key that has a value, compare effective exposure (sensitive or not, masking, injection set, constraints) before and after a schema change; any loosening is widening and is held for browser approval. All `SchemaChange` input comes from an AI through MCP and is hostile: validate key names (`^[A-Za-z_][A-Za-z0-9_]*$`), reject newline or `\r` and a leading `@` in descriptions, and accept only an allowlist of decorators (`@type`, `@required`, `@example`) in `set-constraint`. A key found in a value file but absent from the schema is treated as sensitive.
- UI: binds 127.0.0.1 on a random port; exact Host allowlist (`127.0.0.1:port`, `localhost:port`); Origin check on every state-changing request; no CORS headers; strict CSP; browser URL carries a single-use code that expires after 60 seconds and is exchanged for a session token sent in a header, not a cookie, expiring after 30 idle minutes; never accepts a path from the client; the MCP server and `ui` command open the browser themselves, and the AI never receives a URL or token.
- Docker: never add `export`; single-quote values containing spaces, `#` or double quotes; never silently alter a value; warn which consumers misread it.
- Must not add value files to git: check `.gitignore` and warn.
- **Git (user ruling, 2026-12-21):** the user authorized a local git repo and local commits only. The repo exists on branch `feat/giraffe-v0.1`. Run the Commit steps (one commit per task, message ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`). Never push, never create a remote, never publish to npm, never tag a release.

## Review Focus

The inputs most likely to bite a user that the spec implies but does not spell out. Each has a test in the owning task.

1. A sensitive value of exactly 19 vs 20 characters, and a value with multibyte characters (emoji): length counts characters, not bytes (Task 8).
2. The same key defined twice in one value file: refuse the edit, leave the file untouched, say which lines (Task 3).
3. A value file that is a symlink pointing outside the project root: refused (Task 7).
4. No `.env.schema` in the project (user has not adopted varlock): a clear message that points to `varlock init`, not a stack trace (Task 7).
5. A hand-written `.env.example` already exists: never overwritten without `--force` (Task 10).

## File Structure

```
package.json  tsconfig.json  vitest.config.ts  .gitignore
src/cli/index.ts            command registry + dispatch, --version
src/cli/{init,check,example,ui,mcp,set}.ts
src/core/atomic-write.ts     atomicWriteFile
src/core/line-editor.ts      byte-level key/value line edits
src/core/quoting.ts         encodeValue + consumer warnings
src/core/schema.ts          read-only loadSchema via @env-spec/parser
src/core/guarded-write.ts    write with unintended-change guard
src/core/project.ts         findProject, resolveAllowedPath, gitignoreWarnings
src/core/mask.ts            maskValue, redact
src/core/status.ts          listEnv (masked entries, validity)
src/core/scan.ts            code scan for env key usage
src/core/check.ts           runCheck, formatCheck
src/core/example.ts         renderExample, writeExample
src/core/schema-edit.ts      SchemaChange, classifyChange, submit/approve/undo, change log
src/core/docker-parity.ts    runParity
src/ui/{server,requests}.ts  hardened server, request store
src/ui/public/{index.html,app.js,app.css}
src/mcp/server.ts           MCP tools
src/agent/claude-setup.ts    Claude Code settings plan/apply/verify
test/                       mirrors src/, plus test/fixtures/
.github/workflows/{ci,release,scorecard}.yml   .github/{dependabot.yml,ISSUE_TEMPLATE/*,pull_request_template.md}
README.md LICENSE NOTICE SECURITY.md CODE_OF_CONDUCT.md CONTRIBUTING.md SUPPORT.md CHANGELOG.md
.changeset/   docs/threat-model.md
bench/                      benchmark harness and fixture generator (Task 18)
```

---

### Task 1: Scaffold and CLI skeleton

**Files:** Create `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` (already exists with `.superpowers/`, `node_modules/`, `dist/`: keep those lines and add `.env`, `.env.*` except `.env.schema` and `.env.example`, and `.giraffe/pending.json`), `src/cli/index.ts`, `test/cli/index.test.ts`.

**Interfaces:**
- Produces: `export type Command = (args: string[], io: { out: (s: string) => void; err: (s: string) => void }) => Promise<number>`; `export function registerCommand(name: string, cmd: Command): void`; `export function run(argv: string[], io): Promise<number>` (exit code); `bin` entry `giraffe`. Unknown command prints usage and returns 2.

- [ ] **Step 1: Write failing tests** in `test/cli/index.test.ts`: `prints version for --version` (output equals `package.json` version, exit 0); `unknown command exits 2 and lists commands`.
- [ ] **Step 2: Run** `npx vitest run test/cli/index.test.ts` — expect FAIL (module missing).
- [ ] **Step 3: Implement** the files above. Dependencies: `npm install @env-spec/parser@0.6.4 @modelcontextprotocol/sdk zod` and dev `typescript vitest @types/node`, always with `--ignore-scripts`; commit the lockfile. `package.json`: `"type":"module"`, `"engines":{"node":">=22"}`, `"repository"` set to the real repo URL (needed for provenance), `"files":["dist"]`.
- [ ] **Step 4: Run** the same test — expect PASS; `npx tsc --noEmit` — expect no errors.
- [ ] **Step 5: Commit** (if authorized): `feat: scaffold giraffe cli`.

### Task 2: Atomic file write

**Files:** Create `src/core/atomic-write.ts`; Test `test/core/atomic-write.test.ts`.

**Interfaces:** Produces `export function atomicWriteFile(path: string, data: Uint8Array, mode = 0o600): void`.

- [ ] **Step 1: Failing tests:** `writes data and sets mode 0600`; `leaves no temp file after success`; `existing file untouched and temp removed when rename fails` (make the target a directory); `refuses to follow an existing temp path` (pre-create it; expect a retry with a new random name, not an overwrite).
- [ ] **Step 2: Run** `npx vitest run test/core/atomic-write.test.ts` — expect FAIL.
- [ ] **Step 3: Implement:** temp name `.<basename>.<random>.tmp` in the same directory, opened with flag `wx`, `fsync`, `chmod`, `rename`; remove the temp file in a `finally` on failure.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: atomic file writes`.

### Task 3: Line-based editor

**Files:** Create `src/core/line-editor.ts`; Test `test/core/line-editor.test.ts`, fixtures `test/fixtures/{plain,crlf,bom}.env` (fake values only).

**Interfaces:**
- Produces: `export class KeyNotFoundError extends Error`; `export class AmbiguousKeyError extends Error { lines: number[] }`; `export function findKeyLines(file: Uint8Array, key: string): number[]` (1-based, matches optional `export` prefix); `export interface EditSpan { start: number; oldLines: number; newLines: number }` (`start` is the 0-based index of the first changed line, counted after a leading BOM is set aside; a multiline value is several lines); `export interface EditResult { bytes: Uint8Array; span: EditSpan }`; `export function setLiteralValue(file: Uint8Array, key: string, encodedValue: string): EditResult`; `export function appendKey(file: Uint8Array, key: string, encodedValue: string): EditResult` (span: `oldLines: 0`); `export function renameKey(file: Uint8Array, from: string, to: string): EditResult` (key text only, value bytes untouched). Every edit reports exactly which lines it replaced so Task 6 can verify that nothing outside that span changed, even when the line count changes.

- [ ] **Step 1: Failing tests** (each asserts a byte-level diff of exactly one line): `changes only the matched line` (plain, CRLF, BOM variants; line count and CR count unchanged; BOM kept); `keeps an existing export prefix`; `keeps an inline comment after the value`; `throws KeyNotFoundError when absent`; `throws AmbiguousKeyError listing both lines and does not modify input` (Review Focus 2); `appendKey adds a newline first when the file lacks a trailing one`; `renameKey leaves the value bytes identical`; `error messages never contain the value`. Plus the 15 risk cases from the spec's "Editor policy" (input → only the target value's bytes change): `API_KEY = old` keeps spacing; `A=old # keep` keeps the comment; `A="old # x"` replaced as `A="new"`; a multiline quoted value is replaced as a whole span; `A="say \"hi\""` → `A="say \"bye\""`; new value `a#b` is written `A="a#b"`; `export A=old` keeps `export`; `A=1\nA=2` raises AmbiguousKeyError; `A.B-C=old` and `A=old` edit only the exact key; `A=$(date)` and `exec("x")` on other lines stay byte-identical; `A=$OTHER` is never expanded; BOM at offset 0 survives; CRLF survives; no trailing newline stays absent; `# A=old` commented line is never edited while `A=real` is; empty `KEY=` stays empty; NUL bytes, non-UTF-8 bytes and a 1 MB line survive untouched. Plus (advisor review) quote state must be tracked across lines: `a line "B=fake" inside another key's multiline double-quoted value is not a definition: findKeyLines and setLiteralValue ignore it and it never raises AmbiguousKeyError`, and the same for varlock's triple-quote and triple-backtick multiline forms; `span is reported correctly: replacing a 3-line value with a 1-line value gives {oldLines:3,newLines:1}; appendKey gives oldLines 0; every byte outside the span is identical in input and output`. The approach is a line scanner that carries an "inside quoted value" state, not a per-line regex alone.
- [ ] **Step 2: Run** `npx vitest run test/core/line-editor.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** as above. Approach: strip BOM, split on `\n` keeping terminators, match `^(export\s+)?KEY\s*=`, replace from after `=` to the end of the value (quote-aware, stopping before a trailing ` #` comment), re-add BOM. Never parse or rewrite non-matching lines.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: byte-level line editor`.

### Task 4: Value quoting

**Files:** Create `src/core/quoting.ts`; Test `test/core/quoting.test.ts`.

**Interfaces:** Produces `export type Consumer = 'varlock' | 'compose' | 'docker-run'`; `export interface EncodedValue { text: string; misreadBy: Consumer[]; representable: boolean }`; `export function encodeValue(value: string): EncodedValue`.

- [ ] **Step 1: Failing tests (spike results):** `plain value is written as is, misreadBy []`; `'pa ss # $HOME "q"'` → text `'pa ss # $HOME "q"'` (single-quoted), `misreadBy ['docker-run']`, representable true; `value with only # is single-quoted`; `value with a single quote and another special is representable false and misreadBy lists all three` (unverified until Task 16, which may change this row); `value with a newline is representable false`; `never returns a text that differs from the input once unquoted`. Added from the Task 3 review (the line editor's quote scanner and varlock's real parser disagree about backslashes inside single quotes and backticks, so an accepted value can make varlock swallow later keys): `a value containing # is always quoted`; `a value ending in a backslash (for example abc\) is representable:false unless parsing K=<text> with @env-spec/parser returns exactly the input`; `representable is true only when a round trip through @env-spec/parser (read-only) returns exactly the input value`. The encoder must pick, among the quote forms it knows, one that round-trips, and fall back to representable:false (with misreadBy listing the consumers affected) when none does. Ruling (advisor, after Task 4 review): the double-quoted form is a real candidate, used only when the value contains none of `"`, `\`, `$`, a backtick or a newline (so Compose reads it literally); it must pass the same parser plus editor round-trip gate and carries `misreadBy ['docker-run']`. Tests: `Bob's Shop` and `p@ss'w0rd#1` are representable:true with `docker-run` in misreadBy; `it's a "test"` and `it's $5` stay representable:false; the empty string is representable:true with text `` and misreadBy [] (pin it). The fallback text of a representable:false result is for display only and must never be written.
- [ ] **Step 2: Run** `npx vitest run test/core/quoting.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** per Global Constraints. Best-effort double-quoted text for unrepresentable values.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: value quoting rules`.

### Task 5: Read-only schema loader

**Files:** Create `src/core/schema.ts`; Test `test/core/schema.test.ts`, fixture `test/fixtures/sample.env.schema` (decorators, description comments, `@docs`, a function-call value, a `${VAR}` reference, a BOM copy and a CRLF copy).

**Interfaces:** Produces `export const SUPPORTED_VARLOCK = '>=1.26.0 <2'`; `export interface SchemaItem { key: string; description: string; sensitive: boolean; required: boolean; type?: string; example?: string; managed: boolean; unknownDecorators: string[] }` (`example` is the `@example` value, used by Task 10); `export function stripBom(buf: Uint8Array): { text: string; hadBom: boolean }`; `export function loadSchema(schemaPath: string): SchemaItem[]`.

- [ ] **Step 1: Failing tests:** `reads description from the comment above an item`; `reads @sensitive and @required`; `item without @sensitive=false is treated as sensitive` (fail-safe; my call, documented in README); `item computed by a function or reference is managed and sensitive when its sources are sensitive or unknown`; `BOM and CRLF files load`; `unknown decorators are reported, not dropped`; `never calls the parser's toString`.
- [ ] **Step 2: Run** `npx vitest run test/core/schema.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** with `parseEnvSpecDotEnvFile` after stripping the BOM. The parser attaches a leading header comment to the first item as its description (spike finding); detect and skip a header block separated by a blank line.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: read-only schema loader`.

### Task 6: Guarded write

**Files:** Create `src/core/guarded-write.ts`; Test `test/core/guarded-write.test.ts`.

**Interfaces:** Consumes `atomicWriteFile` (Task 2) and `EditResult` (Task 3). Produces `export class WriteGuardError extends Error`; `export interface GuardedWriteResult { durable: boolean }`; `export function guardedWrite(path: string, edit: (original: Uint8Array) => EditResult, opts?: { validate?: (bytes: Uint8Array) => void }): GuardedWriteResult`. Callers never count lines: the guard uses the span the edit reports.

**Contract from Task 2:** `atomicWriteFile` can throw AFTER the rename landed (a real EIO on the directory fsync), so "it threw" does not mean "nothing was written".

- [ ] **Step 1: Failing tests:** `writes when only the reported span changed`; `a 3-line value replaced by a 1-line value passes (line count changes)`; `appendKey results pass`; `throws WriteGuardError and leaves the file untouched when any byte outside the span differs`; `throws when opts.validate rejects the result (for example it no longer parses as a schema/value file)`; `export function parsedMapValidator(original: Uint8Array, intended: { added?: string; removed?: string; renamed?: [string, string] }): (bytes: Uint8Array) => void` parses original and result with @env-spec/parser (read-only; strip a BOM first) and requires full parsed-map equality, not just key-set equality: (a) the key set equals the original's plus or minus exactly the intended change; (b) every key other than the intended one has the same parsed value as before; (c) for a set, the target key's parsed value equals the intended plaintext. Any mismatch throws a path-only WriteGuardError that never echoes a value. Add a test where the editor and parser disagree on quote extent in an EXISTING file (`A='x\\'` followed by more keys): the set must fail closed and leave the file byte-identical. Scope: every in-place edit of an env value file or schema file (Tasks 11 and 13) passes it; for schema edits (Task 11) the parsed-map check also covers decorators and descriptions, not just values; whole-file regenerations (Task 10 `.env.example` export) and non-env files (Task 15 settings JSON) do not use it and must state their own check. If the RESULT fails to parse (for example the editor accepted text such as `"\"\\"` that makes the whole file unparseable) the guard throws WriteGuardError; if the ORIGINAL fails to parse the guard cannot verify map equality and refuses with a distinct error (never skips the check); both leave the file byte-identical. Three more rules (advisor, after Task 5): (1) ONE comparison helper: Task 4's encoder decides "the parser reads exactly the input" with its own helper (compares via String(value) because the parser coerces `true`, `007`, `1.0`); move that helper to a small shared module (for example `src/core/parse-compare.ts`) or export it from quoting.ts, make BOTH quoting.ts and parsedMapValidator use it so the encoder and the guard can never disagree, and test that writing `007` and `true` through guardedWrite with the validator on succeeds. (2) The parsed map is an ORDERED LIST of (key, value) entries, never a `Map`: value files may legally contain duplicates of keys you are not editing, and a Map would hide a swallowed copy; compare the full ordered sequence minus or plus exactly the intended change. Test: a file with a duplicated `B`, edit `A`, force a swallow of one `B`, expect WriteGuardError. (3) Non-static values (`exec(...)`, `ref(...)`, `${X}`, function calls) are compared STRUCTURALLY (node kind plus arguments, recursively), never skipped and never through the parser's `toString`. Task 13 needs distinct copy for this refusal ("giraffe can't safely edit this file"), separate from the durable:false message and from a generic failure (repro from the Task 3 review: `setLiteralValue("A=old\nB=secret\n# it' \nC=1\n","A","'abc\\'")` is accepted by the editor but varlock then reads B as part of A's value; the validator must make the write throw WriteGuardError and change nothing); `when atomicWriteFile throws, the file is read back: if it equals the intended bytes the result is {durable:false} and nothing is restored or rewritten; if it equals the original nothing was written and the original error is rethrown; anything else restores the original and throws a WriteGuardError that names the path only` (inject a throw after the rename for the first case); `error messages never contain file contents`.
- [ ] **Step 2: Run** `npx vitest run test/core/guarded-write.test.ts` — expect FAIL.
- [ ] **Step 3: Implement:** compute the edit in memory; verify the bytes before the span and the bytes after it are identical between original and result (compare as lines with terminators); write atomically; read back and apply the read-back rule above.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: guarded writes`.

### Task 7: Project discovery and path safety

**Files:** Create `src/core/project.ts`; Test `test/core/project.test.ts`.

**Interfaces:** Produces `export interface Project { root: string; schemaPath: string; valueFiles: string[] }`; `export class NoSchemaError extends Error`; `export function findProject(startDir: string): Project`; `export function resolveAllowedPath(project: Project, requested: string): string`; `export function gitignoreWarnings(project: Project): string[]`.

- [ ] **Step 1: Failing tests:** `root is the directory holding .env.schema`; `valueFiles lists .env and .env.* but not .env.schema or .env.example`; `NoSchemaError message tells the user to run "varlock init" and shows no stack` (Review Focus 4); `resolveAllowedPath rejects .., absolute paths outside root, and a symlinked value file pointing outside the root` (Review Focus 3); `resolveAllowedPath only accepts names from the project's own list`; `gitignoreWarnings flags a value file that is not ignored`. Added after the Task 6 probes (a symlinked `.env -> real.env` was REPLACED by a regular file by `guardedWrite`/`atomicWriteFile`, leaving `real.env` stale; a missing value file made `guardedWrite` throw READ_FAILED): `resolveAllowedPath returns the realpath of an in-root symlink target and refuses it if the realpath is outside the root`; `every writer is handed the resolved path (a test writes through an in-root symlink and asserts the link target changed and the link itself is intact)`; `guardedWrite refuses (path-only WriteGuardError, code SYMLINK_TARGET) a target that lstat reports as a symlink, leaving the link and its target untouched`; `guardedWrite with opts.createIfMissing:true treats a missing file as empty, creates it exclusively (wx, so a concurrent creator is never clobbered) with mode 0600, and the TOCTOU re-read treats still-absent as unchanged; without the option a missing file still throws READ_FAILED`. This task therefore also modifies `src/core/guarded-write.ts` and `test/core/guarded-write.test.ts` (opts becomes `{ validate?, createIfMissing? }`; the existing 56 guarded-write tests must stay green).
- [ ] **Step 2: Run** `npx vitest run test/core/project.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** with `realpath` canonicalisation and `lstat` symlink rejection. Builder: confirm exact value-file names and load order from varlock's docs and encode them in one constant.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: project discovery and path allowlist`.

### Task 8: Masking, redaction and env status

**Files:** Create `src/core/mask.ts`, `src/core/status.ts`; Test `test/core/mask.test.ts`, `test/core/status.test.ts`.

**Interfaces:** Consumes `Project`, `SchemaItem`. Produces `export interface MaskedValue { state: 'unset' | 'set'; length?: number; lengthRange?: '<8' | '8-15' | '16-19'; last4?: string; full?: string }`; `export function maskValue(value: string | undefined, sensitive: boolean): MaskedValue`; `export function redact(text: string, secrets: Iterable<string>): string` (replaces each secret with `[redacted]`); `export interface EnvEntry { key: string; description: string; type?: string; sensitive: boolean; required: boolean; managed: boolean; masked: MaskedValue; valid: boolean | null }`; `export function listEnv(project: Project): EnvEntry[]`; `export function readValues(project: Project, file?: string): Map<string, string>` (internal use only by `check`, schema-edit classification, the UI value API and MCP's secret filter; never returned through MCP or any API response).

- [ ] **Step 1: Failing tests:** `undefined and empty string are unset`; `non-sensitive value is returned in full`; `sensitive value of 20 characters returns length and last4 only`; `sensitive value of 19 characters returns only lengthRange 16-19` (Review Focus 1); `length counts characters, so 20 emoji is length 20 and last4 is 4 whole characters`; `redact replaces every occurrence, longest secret first`; `redact ignores secrets shorter than the minimum length (3)`; `redact catches a secret split across two chunks via a streaming redactor`; `redact scrubs an Error's message, stack and cause`; `listEnv never puts a sensitive full value anywhere in its result` (seed a sentinel secret, stringify the result, assert no 5-character substring of it appears except within last4); `valid is null for unknown types`; `a key present in a value file but absent from the schema is treated as sensitive and appears in listEnv as an undeclared entry` (so removing a key from the schema never makes its value readable).
- [ ] **Step 2: Run** `npx vitest run test/core` — expect FAIL on the new files.
- [ ] **Step 2b: Rulings added after the Task 6/7 reviews (each needs a test):** (1) LENGTH UNIT = Unicode code points (`Array.from(value)`), for both the 20-or-more threshold and the last-4 tail; never UTF-16 code units, never graphemes. Tests: a 19-code-point value containing one emoji is NOT revealed (lengthRange 16-19); a value ending in an emoji gets a last4 tail containing the whole emoji (no lone surrogate); 20 emoji is length 20. (2) EFFECTIVE VALUE FOLLOWS VARLOCK'S LOAD ORDER (`VALUE_FILE_LOAD_ORDER` from Task 7; verified against the varlock 1.26.0 package: `.env.schema` < `.env` < `.env.local` < `.env.[currentEnv]` < `.env.[currentEnv].local`, later wins): `listEnv` merges ONLY files in that order, later overriding earlier; files outside the load order (`.env.bak`, `.env.sample`, `.env.swp`, `.env.example`) NEVER feed set/unset or last4. `[currentEnv]` is known only when the schema header declares `@currentEnv=$VAR` and VAR resolves, from the base layers (schema default < `.env` < `.env.local`), to a static value matching `^[A-Za-z0-9_-]+$`; `process.env` is never consulted (the MCP process cannot know the user's shell). If `@currentEnv` is declared but cannot be resolved, apply base layers only and set a status note that environment-specific files were not applied (surface it in `listEnv`'s result, not as an error). Tests: a stale `.env.bak` value never changes set/unset or last4; `.env.local` overrides `.env`; `.env.staging` applies only when `@currentEnv=$APP_ENV` resolves to `staging`; unresolved currentEnv yields the note. Keep `readValues(project, file?)` per-file for the UI. (3) VALUES ARE READ THROUGH THE SAME PARSER AS THE GUARD, not a hand-rolled line parser: raw file text can differ from the resolved value (quoting, escapes), so use `@env-spec/parser` read-only plus the Task 6 shared comparison helper for the resolved text; length and last4 are computed from the RESOLVED value. Read files only through `project.valueFiles` / `resolveAllowedPath` (realpaths), never through a joined path. (4) REDACTION registers each secret in BOTH forms, the resolved value and the text as written in the file (quoted or escaped), because parser errors carry raw file text in `.found`; scrubbing covers an Error's `message`, `stack`, `cause` chain, AND its own enumerable fields (for example `.found`). Tests: an Error whose enumerable `found` field and whose `cause.cause.message` contain a secret in raw quoted form is fully scrubbed.
- [ ] **Step 3: Implement.** `listEnv` reads value files through `@env-spec/parser` read-only (see Step 2b, not a hand-rolled line parser and not the schema loader). Validate only `enum`, `port`, `url`, `number`, `boolean`, `string(startsWith=…)` (varlock 1.26 has no `startsWith` type), and only for NON-sensitive keys (`valid` is null for every sensitive entry); anything else gives `valid: null`.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: masking and env status`.

### Task 9: Code scan and drift report

**Files:** Create `src/core/scan.ts`, `src/core/check.ts`, `src/cli/check.ts`; Test `test/core/check.test.ts`, fixture project under `test/fixtures/drift/`.

**Interfaces:** Produces `export function scanCodeForKeys(root: string): Map<string, string[]>` (key → relative files; matches `process.env.X`, `process.env["X"]`, `import.meta.env.X`, `os.environ["X"]`, `os.getenv("X")`, `os.Getenv("X")`; skips `node_modules`, `.git`, `dist`, value files); `export interface CheckReport { missingValue: string[]; undeclaredInCode: string[]; unusedInSchema: string[]; exampleOutOfDate: boolean; parserSensitive: string[] (non-sensitive keys by name only; for SENSITIVE keys the report carries just a count, `secretParserWarnings: number`, rendered "N secret values may be misread by docker run; open giraffe ui to see which", because naming which sensitive key `encodeValue` flags would reveal that the secret contains a space, `#`, a quote or `$`); secretParserWarnings: number; exportLines: string[]; gitignoreWarnings: string[]; unknownDecorators: string[]; shortSecrets: string[] }` (`shortSecrets` lists keys whose sensitive value is short, chosen ONLY from `masked.lengthRange` (for example `<8`, or `<8` and `8-15`) of `listEnvWithNotes` entries, and reports the KEY ONLY, never a length: an exact length of a sensitive value under 20 code points would break the bucket rule); `export function runCheck(project: Project): CheckReport`; `export function formatCheck(r: CheckReport): string`. `giraffe check` exits 1 when any list is non-empty.

- [ ] **Step 1: Failing tests:** `reports a key used in code but not in the schema`; `reports a schema key never used`; `reports a required key with no value`; `lists keys whose values need quoting that docker run cannot read (parserSensitive)`; `warns when a value file has export lines`; `formatCheck output for the drift fixture matches the snapshot` (shape: header line, one line per problem, a final "run giraffe ui to fix values" hint; no secret values). Rulings after the Task 8 reviews (binding): (1) `check` takes EVERY value-derived fact (set or unset, undeclared, `valid`) from `listEnvWithNotes`, never by walking `readValues` keys, and if it must classify a name it uses the exported withholding predicate from `src/core/status.ts`, so it never prints the token-shaped undeclared names `listEnv` withholds. (2) `check` never re-runs type validation: use `entry.valid` (null for sensitive keys), so no line like "API_KEY is not a valid url" for a sensitive key. (3) FAIL CLOSED: when `readValues(project)` throws `ValueFileError` or the notes report unreadable entries, `check` exits non-zero with a "cannot verify" line and never prints "all required keys are set" or any OK. Fixture test `check fails closed on a broken layer and prints nothing it must not`: fixture with an undeclared `tok==` key, a sensitive enum key with an invalid value, and a broken `.env.local`; expected output has no token name, no validity line for the sensitive key, no OK line, and a non-zero exit. More rulings (binding): the fixture test also has a SENSITIVE key whose value contains a space, which must NOT appear in `parserSensitive` or anywhere in the output (only the count); `exampleOutOfDate` is computed HERE by comparing the key set of an existing `.env.example` (read-only parse for key names only, never values) with the schema key set, with NO use of Task 10's `renderExample` (Task 10 adds no second computation); `scanCodeForKeys` never follows symlinks (it must not escape the root or loop) and skips every file whose name starts with `.env` (not only `valueFiles`; `.env.bak` holds secrets) as well as `node_modules`, `.git`, `dist`.
- [ ] **Step 2: Run** `npx vitest run test/core/check.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** with plain regex scanning (AST is out of scope for v1; dynamic access is a documented miss).
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: check command`.

### Task 10: `.env.example` export

**Files:** Create `src/core/example.ts`, `src/cli/example.ts`; Test `test/core/example.test.ts`.

**Interfaces:** Produces `export const GENERATED_HEADER = '# Generated by giraffe from .env.schema. Do not edit by hand.'`; `export function renderExample(items: SchemaItem[]): string` (description as a comment line, then `KEY=` with the `@example` value or empty; never a real value); `export function writeExample(project: Project, opts: { force: boolean }): 'written' | 'refused'`.

- [ ] **Step 1: Failing tests:** `renders the description above each key`; `sensitive keys never carry a real value`; `refuses to overwrite a hand-written .env.example without --force` (Review Focus 5); `overwrites a file that starts with GENERATED_HEADER`; `check reports exampleOutOfDate when the file differs from renderExample`.
- [ ] **Step 2: Run** `npx vitest run test/core/example.test.ts` — expect FAIL.
- [ ] **Step 3: Implement**; wire `giraffe example [--force]`; `exampleOutOfDate` is already computed in Task 9 by key-set comparison and this task does not add another computation.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: env example export`.

### Task 11: Schema edits, widening and change log

**Files:** Create `src/core/schema-edit.ts`; Test `test/core/schema-edit.test.ts`.

**Interfaces:** Consumes `guardedWrite`, `lineEditor`, `SchemaItem`. Produces:
```ts
export type SchemaChange =
  | { kind: 'add'; key: string; description: string; sensitive?: boolean; type?: string }
  | { kind: 'remove'; key: string }
  | { kind: 'rename'; from: string; to: string }
  | { kind: 'set-description'; key: string; description: string }
  | { kind: 'set-sensitive'; key: string; sensitive: boolean }
  | { kind: 'set-constraint'; key: string; decorator: string }
export interface ChangeLogEntry { id: string; at: string; actor: 'ai' | 'user'; change: SchemaChange; status: 'applied' | 'pending' | 'rejected' | 'undone' }
export function classifyChange(items: SchemaItem[], keysWithValue: Set<string>, c: SchemaChange): 'safe' | 'widening'
export function submitAiChange(project: Project, c: SchemaChange): { status: 'applied' | 'pending'; id: string }
export function approvePending(project: Project, id: string): void
export function rejectPending(project: Project, id: string): void
export function undoChange(project: Project, id: string): void
export function readChangeLog(project: Project): ChangeLogEntry[]
```
Log lives in `.giraffe/changes.jsonl` (mode 0600, structure only, never values); held changes in `.giraffe/pending.json`.

- [ ] **Step 1: Failing tests:** `add defaults to sensitive` (expected schema text: description comment, `# @sensitive`, then `KEY=`; confirm the decorator syntax against the @env-spec docs before fixing the string); `set-sensitive false on a sensitive key is widening and is held, not applied`; `set-constraint on a secret key that has a value is widening`; `set-constraint on a secret key with no value is safe`; `rename of a secret key with a value is widening, and an applied rename also renames the line in value files without touching its value bytes`; `remove and set-description are safe`; `every AI change appears in the log with actor ai`; `undo restores the exact previous schema bytes`; `the log and pending files contain no value text`. Anti-bypass rules (advisor review; the AI reaches this code through MCP `propose_schema_change`, so every input is hostile): `add with sensitive:false is widening and is held`; `set-constraint accepts only an allowlist of decorators (@type, @required, @example); @sensitive, @defaultSensitive, @redactLogs, @preventLeaks and anything else are rejected`; `set-description containing \n or \r, or starting with @, is rejected`; `key names in add and rename must match ^[A-Za-z_][A-Za-z0-9_]*$`; `remove then add of a key that has a value, with sensitive:false, is widening`; `classifyChange compares each valued key's effective exposure before and after the change, so any loosening is widening regardless of change kind`. Rulings after the Task 6-8 reviews (binding): `keysWithValue` comes from every applied layer via `listEnvWithNotes`/`readValues`, and when `readValues(project)` throws (a broken or unreadable layer) classification FAILS CLOSED: assume every key has a value, so any constraint change on a secret key is widening. An AI edit that changes the schema ROOT HEADER (`@defaultSensitive`, any root decorator) is widening by effect (loader run on candidate bytes; `readSchemaDefaults` before and after) unless it only tightens. Intent shapes as built in Task 6 for the guard: set `{ set: KEY, value: plaintext }` compared by resolved value; append `{ added: KEY, value }` (empty metadata, key must not exist); `renamed` rejects an existing target; guard error codes: WriteGuardError SPAN_DISHONEST, VALIDATION_FAILED, CONCURRENT_MODIFICATION, WRITE_RESTORED, RESTORE_FAILED, SYMLINK_TARGET; UnverifiableFileError ORIGINAL_UNPARSEABLE (not a WriteGuardError subclass).
- [ ] **Step 2: Run** `npx vitest run test/core/schema-edit.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** line-based schema edits via `guardedWrite`. The Task 6 `parsedMapValidator` intent type (as built: `{added?, set?, value?, removed?, renamed?}` with an optional metadata field for added entries) cannot express schema metadata changes; extend it in this task so every `SchemaChange` kind (add with description, sensitive and type; set-description; set-sensitive; set-constraint; remove; rename) states exactly which item metadata (description, decorators) may differ, and every other item, decorator and description must compare equal. An added item inherits NO metadata it did not declare (a trailing `# @sensitive=false` above it must not leak onto it). Widening is classified by effect: the "after" exposure comes from running the schema loader on the CANDIDATE bytes (never from interpreting the `SchemaChange`), because parser quirks (for example a `# @sensitive=false` in the same comment block as a commented-out `# A=x` applies to the next item) only show up there. `loadSchema` takes a path, so add `export function parseSchema(bytes: Uint8Array): SchemaItem[]` to `src/core/schema.ts` in this task (with `loadSchema` as a thin wrapper that reads the file and calls it, behavior and error messages unchanged) and compare before and after per key, keyed by resolved key not array order. Append to the change log only after `guardedWrite` returns, and log the actual outcome (`applied`, or `applied` with `durable:false`); a throw from `guardedWrite` never produces a log entry that says the change landed. The parser's `envSpecUpdater` is not used unless a spike shows it is byte-safe for the edits above (open item in the spec).
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: schema edits with widening rules`.

### Task 12: Hardened UI server

**Files:** Create `src/ui/server.ts`, `src/ui/requests.ts`; Test `test/ui/server.test.ts`.

**Interfaces:** Consumes `Project`. Produces `export interface UiHandle { open(requestId?: string): void; printableUrl(): string | null; close(): Promise<void> }` (`printableUrl` returns the tokenized URL only when stdout is a TTY, else `null`; no method returns a URL or token to MCP); `export function startUi(project: Project, deps?: { opener?: (url: string) => void; now?: () => number; requests?: RequestStore }): Promise<UiHandle>` (the caller, for example the MCP server, passes its own `RequestStore` so the UI marks the same requests the caller awaits); `export class RequestStore { create(keys: string[]): string; keys(id: string): string[] | undefined; markSet(id: string, key: string): void; await(id: string, timeoutMs: number): Promise<Record<string, 'set' | 'not set'>> }`.

- [ ] **Step 1: Failing tests** (real HTTP against the started server): `listens on 127.0.0.1 only`; `rejects Host: evil.example:PORT with 421`; `rejects Host 127.0.0.1 with the wrong port`; `rejects a POST with a foreign or missing Origin with 403`; `sends no Access-Control-* headers`; `sends a strict Content-Security-Policy`; `GET /api/ping without the session token returns 401, and {ok:true} with it` (ping is a minimal token-protected route that Task 13 builds on); `launch code works once, then 401; and expires after 60 seconds` (fake clock via `deps.now`); `session token expires after 30 idle minutes`; `token is accepted from a header and never set as a cookie`; `no endpoint accepts a path or filename in a request`; `printableUrl returns null when stdout is not a TTY`; `open() calls the opener and returns nothing`; `a request with Sec-Fetch-Site cross-site is rejected`; `POST with a non-JSON Content-Type returns 415`; `the server closes itself after 15 idle minutes with no pending request, and stays up while a request is pending`; `token and launch-code comparison uses timingSafeEqual (assert by source check)`.
- [ ] **Step 2: Run** `npx vitest run test/ui/server.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** with `node:http` only. Compare Origin by exact string match against the allowed origins (not a regex or suffix match; Jupyter CVE-2026-40110 was a suffix bug). Static files served from a fixed in-memory map, not from disk paths.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: hardened local ui server`.


### Task 13: Browser form and `giraffe set`

**Files:** Create `src/ui/public/{index.html,app.js,app.css}`, `src/cli/ui.ts`, `src/cli/set.ts`; Modify `src/ui/server.ts` (add API routes); Test `test/ui/api.test.ts`, `test/cli/set.test.ts`.

**Interfaces:** Consumes `listEnv`, `encodeValue`, `guardedWrite`, `setLiteralValue`, `appendKey`, change-log functions, `RequestStore`. API (all behind the session token): `GET /api/state` (entries, with sensitive values masked), `POST /api/reveal {key}` (full value for the browser only), `POST /api/value {key, value, acknowledged?: boolean}` (returns `{ saved: boolean, misreadBy: Consumer[], representable: boolean }`; saves only when no warning or `acknowledged` is true), `GET /api/changes`, `POST /api/changes/:id/{approve,reject,undo}`. `giraffe ui` opens the browser; `giraffe set <KEY>` prompts with hidden input and exits 2 if stdin is not a TTY.

- [ ] **Step 1: Failing tests:** `POST /api/value writes only that line (file byte diff) and returns saved true`; `a value needing quotes returns misreadBy docker-run and is not saved until acknowledged`; `a key defined twice returns an error naming both line numbers and does not write`; `a missing key in the value file is appended`; `a managed (function or reference) item cannot be set and returns 409 with "managed by varlock"`; `approving a pending widening change applies it; rejecting leaves the schema unchanged`; `saving a value completes the pending request in RequestStore`; `a value whose encodeValue is representable:false is refused with 409, nothing is written, and the file is byte-identical (never write the fallback text)`; `a value with a non-empty misreadBy shows the warning and is saved only when acknowledged`; `a file the guard cannot safely edit (original or result unparseable) shows "giraffe can't safely edit this file" and writes nothing`; `the first value saved with no value file present gets its path from resolveCreatablePath (Task 7; allows only .env and .env.local, refuses a symlink or directory) and creates the file with mode 0600 via guardedWrite createIfMissing, and warns when it is not git-ignored`; `a schema that is present but refused (NoSchemaError refused variant) shows its own copy, not the "run varlock init" text`; `a CONCURRENT_MODIFICATION guard error shows "The file changed while saving. Reload and try again." and a WRITE_RESTORED error never says "save failed" (the original file is intact)`; `the UI and giraffe set never show err.message raw: only fixed copy per guard error code (SPAN_DISHONEST, VALIDATION_FAILED, CONCURRENT_MODIFICATION, WRITE_RESTORED, RESTORE_FAILED, SYMLINK_TARGET, ORIGINAL_UNPARSEABLE)`; `giraffe set refuses when stdin is not a TTY`; `giraffe ui prints no URL when stdout is not a TTY`. Also (binding): the UI and `giraffe set` treat a throwing `readValues(project)` as fail-closed (show the fixed "can't safely edit this file" or unreadable-file copy; never assume the key is unset and never fall back to an older layer).
- [ ] **Step 2: Run** `npx vitest run test/ui test/cli/set.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** server routes and the form. When `guardedWrite` returns `durable:false`, the UI must say "Saved, but your system could not confirm it reached disk." and never "save failed", because the bytes landed. Form rules: one labelled row per key showing its description under the label; secrets masked by default with a Show toggle; inline validation as the user types; a pending-changes panel showing a diff for widening changes with Approve and Reject; a change feed with Undo; keyboard-operable, visible focus, status messages in an `aria-live` region, and a contrast of at least 4.5:1. Exact copy: heading "Claude needs 2 values" (singular: "Claude needs 1 value"); helper "Only you can see these. Claude is told whether each is set, plus the last 4 characters of long secrets."; primary button "Save 2 values"; success "Saved. Claude can continue."; quoting warning "This value contains a space, # or quote. giraffe will quote it. `docker run --env-file` will read the quote marks as part of the value. Save anyway, or change the value."; managed key "Managed by varlock. Change it in your .env.schema." Never use the word "oops" or a bare "Error".
- [ ] **Step 4: Run** — expect PASS. Then manual check in a real browser with the Chrome tools: tab order, screen-reader labels, and that the page loads no third-party resource.
- [ ] **Step 5: Commit:** `feat: browser value form`.

- **Carry (binding, after the Task 11 reviews):** (1) approval is bound to what the user saw: `GET /api/changes` returns a `hash` (SHA-256 of the canonical JSON of the pending change) with each entry; `POST /api/changes/:id/approve` requires the same `hash` and `approvePending(project, id, expectedHash)` (extend Task 11's function) refuses a mismatch with a fixed error, so a pending entry swapped between display and click is never applied; test it. (2) Value writes (`POST /api/value`, `giraffe set`) take `.giraffe/lock` around classification-sensitive read/write so a value cannot appear between an AI edit's classification and its write; test with an interleaving. (3) Approve/reject/undo are USER-ONLY and exist only behind the session token. (4) Use `resolveCreatablePath` for the first save (see ledger) and map guard error codes to fixed copy, never `err.message`.

- **Carry (binding, after the Task 11 reviews):** `src/core/schema-edit.ts` takes `.giraffe/lock` with a blocking `Atomics.wait` (up to 1.5 s). Routes that call Task 11 functions (submit/approve/reject/undo) or value writes that take the lock (Task 12 has no such routes yet, so the 503 test lives here) must not block the event loop: either add a non-blocking acquire, or fail fast with a fixed `busy, retry` response (HTTP 503) when the lock is held. Add a test that a held lock yields the fixed 503 text without stalling other requests. Pass `label` to `gitignoreWarnings` in every UI response (it prints raw env-specific value file names by default).

- **Carry (binding, after the Task 12 review):** the page uses plain `fetch` with the default mode (the server sends `Referrer-Policy: no-referrer`, and `mode: 'same-origin'`/`'no-cors'` would send `Origin: null` which the server rejects with 403; confirm in a real browser); after the code exchange call `history.replaceState` to remove `?code=` from the URL; keep the session token in memory only (never localStorage/sessionStorage); render every schema string and key with `textContent` (never innerHTML); on a network error or unexpected 401 stop and tell the user to relaunch (no retry loops: the port may have been reused after an idle shutdown); no keep-alive pings that defeat idle shutdown; `giraffe ui` calls `open()` first, then `printableUrl()`; hoist one JSON-body gate (JSON-only, 415, 64 KiB/413) that runs for every POST before routing and give `startUi` a route table; `RequestStore` keys already match the env-name grammar.

### Task 14: MCP server

**Files:** Create `src/mcp/server.ts`, `src/cli/mcp.ts`; Test `test/mcp/server.test.ts`.

**Interfaces:** Consumes `listEnv`, `runCheck`, `submitAiChange`, `startUi`, `RequestStore`, `redact`. Tools (static descriptions, no dynamic text): `list_env()`, `describe_env({key})`, `check_env()`, `propose_schema_change({change: SchemaChange})` → `{ status: 'applied' | 'pending_user_approval', id }`, `request_value({keys: string[]})` → `{ requestId }` (opens the browser itself), `await_value({requestId, timeoutSeconds?: number})` (default 600) → `Record<string, 'set' | 'not set'>`. All tool output passes through one function `toModelSafe(value: unknown): unknown` that rejects any string containing a known secret.

- [ ] **Step 1: Failing tests** (in-process MCP client): `the tool list is exactly these six names; no tool name or schema contains "value" as a writable field except request_value's key list`; `list_env output with a seeded 30-character sentinel secret contains no 5-character substring of it other than the last 4 characters`; the same assertion for `describe_env`, `check_env` and every error path; `propose_schema_change set-sensitive false returns pending_user_approval and does not change the schema`; `request_value returns only a requestId and the opener is called, with no URL anywhere in the output`; `await_value times out with "not set"`; `no tool writes a value file` (value file bytes unchanged after calling every tool); `an unknown key and an off-limits key return byte-identical error text`; `a lower-layer error (for example a write failure) reaches the model only as a fixed message`; `no output contains any hash, fingerprint or digest of a value`; `no success message from any tool contains a value`. Rulings after the Task 8 reviews (binding): MCP output is built ONLY from safe fields (`EnvEntry` masked fields, counts, fixed text), never from raw error messages, `readValues` or file text; `toModelSafe` runs the contains-secret check only for secrets of about 8 or more code points, outside any `[redacted]` span, and never against schema key names or declared key names (or `redact` and the filter will reject normal list_env output such as a key named like a short secret); redact BEFORE serialising (JSON-escaped forms, single lines of multi-line secrets such as PEM body lines, NFC/NFD and case variants are not registered); lower-layer errors are replaced by the fixed message; the sentinel-window test strips the `last4` field before checking windows (a JSON-escaped last4 next to a quote gives benign false positives). Withheld undeclared names are never printed anywhere.
- [ ] **Step 2: Run** `npx vitest run test/mcp/server.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** with the official SDK over stdio; wire `giraffe mcp`. Start the UI server inside the MCP process, on demand, loaded with a dynamic `import()` on the first `request_value` call; `check_env` likewise loads the scanner dynamically, so the MCP entry's static import graph stays free of `src/ui` and `src/core/scan` (Task 18's budget test).
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: secret-blind mcp server`.

- **Carry (binding, after the Task 9-11 reviews):** (1) expose ONLY `submitAiChange` and `readChangeLog` from `src/core/schema-edit.ts`; `approvePending`, `rejectPending` and `undoChange` are user-only and must not be importable from `src/mcp/**` (add a source-level test over the MCP entry's import graph). (2) Re-run `projectAtRoot(project.root)` on every request; never reuse a `Project` snapshot across calls. (3) `check_env` must never relay `runCheck` output unfiltered: unknown value-file decorators appear only as counts or near-miss names of listed keys (already built into `runCheck`; assert it), `gitignoreWarnings` is called with `label`, and no varlock item error or validity message is ever surfaced for a sensitive key (varlock's per-item messages such as "only N characters long" or "a number is never redacted" are oracles on secrets). (4) `readChangeLog` for the AI collapses `rejected/STALE` and `applied` after an approved held rename into one status (or the one-bit leak is documented as accepted in docs/threat-model.md). (5) Output built only from safe fields; test that no tool output contains `.giraffe` state paths or the pending-file contents beyond ids/status/change structure.

- **Carry (binding, after the Task 12 review):** rate-limit or reuse a live tab for `request_value`'s `open()` (each call spawns a tab and invalidates the live launch code; enough sessions evict the user's own from the 8-session cap); pass `UiDeps.onClose` so the cached UI handle is dropped and `startUi` is called again after an idle shutdown (otherwise `request_value` after 15 idle minutes opens nothing and `await_value` times out); check requested keys against the schema before `RequestStore.create`.

### Task 15: Claude Code setup (`giraffe init`)

**Files:** Create `src/agent/claude-setup.ts`, `src/cli/init.ts`; Test `test/agent/claude-setup.test.ts`.

**Interfaces:** Consumes `Project`. Produces `export interface SetupStatus { readDeny: string[]; readDenyMissing: string[]; sandboxReadDeny: 'configured' | 'not-configured' | 'unverified'; strictMode: boolean; mcpRegistered: boolean }`; `export function planClaudeSetup(project: Project): { diff: string; apply: () => void }`; `export function verifyClaudeSetup(project: Project): SetupStatus`. Writes `.claude/settings.json` (merging, never replacing existing keys) and `.mcp.json`.

- [ ] **Step 1: Failing tests:** `deny rules enumerate each actual value file (Read(./.env), Read(./.env.local), …) and never match .env.schema or .env.example` (the AI must keep reading the schema); `existing settings keys are preserved`; `plan shows a diff and writes nothing until apply is called`; `verify reports a value file not covered by a deny rule (readDenyMissing)`; `sandboxReadDeny is "unverified" and no sandbox key is written until the setting name is confirmed`; `init output ends with the limits statement` (exact text in Step 3).
- [ ] **Step 2: Run** `npx vitest run test/agent/claude-setup.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** Before writing the sandbox setting, fetch the current Claude Code settings reference and confirm the exact key for denying shell reads (the spike could not; the permissions docs list `Read` deny rules and sandbox `credentials`/`allowRead`). If it cannot be confirmed, leave it out and report "not configured". Limits statement printed by `init` and `check`: "Claude can still read .env with a shell command or a script if your sandbox allows it. A Read deny rule and sandbox settings narrow this; they are not a security boundary. Run `giraffe init --verify` to see what is in place." The command prompts before writing; `--yes` skips the prompt.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: claude code setup`.

- **Carry (binding, after the Task 11 reviews):** every Task 11 widening guarantee assumes the AI changes the schema only through `propose_schema_change`. The generated `.claude/settings.json` deny rules must therefore also deny the agent's OWN file tools (Edit, Write, MultiEdit, NotebookEdit) on `.env.schema`, `.giraffe/pending.json`, `.giraffe/changes.jsonl` and `.giraffe/snapshots/**` (a shell can still bypass; the threat model says so), in addition to Read denies for each actual value file. `SetupStatus` gains `writeDenyMissing: string[]`; add tests that the generated settings contain every write deny and that `verifyClaudeSetup` reports missing ones. Never use a `.env.*` glob that would also block `.env.schema` reads or `.env.example`.

### Task 16: Docker parity

**Files:** Create `src/core/docker-parity.ts`; Modify `src/core/check.ts` (feed `parserSensitive`); Test `test/core/docker-parity.test.ts` (skipped with a message when `docker` is absent).

**Interfaces:** Produces `export interface ParityResult { key: string; varlock: string | null; compose: string | null; dockerRun: string | null; agree: boolean }`; `export function runParity(project: Project, valueFile: string): ParityResult[]`.

- [ ] **Step 1: Failing tests:** `plain value agrees across all three`; `'pa ss # $HOME "q"' is read correctly by varlock and compose but not by docker run` (spike result); `a value with a single quote is reported with the real result from each consumer, and the quoting table in Task 4 is updated to match`; `a file with an export line makes docker run fail and is reported`; `skips with a clear message when docker is not installed or no local image is available (never pulls an image)`.
- [ ] **Step 2: Run** `npx vitest run test/core/docker-parity.test.ts` — expect FAIL (or skip without docker).
- [ ] **Step 3: Implement:** write a temp Compose file that uses `${KEY}`, run `docker compose --env-file <file> config`; run `docker run --pull never --env-file <file> <local image>`; read varlock with `varlock load --format json` if installed; use `execFile` with argument arrays, never a shell string; temp files in a fresh directory.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit:** `feat: docker parity checks`.

### Task 17: Project standards (community files, CI, release, docs)

**Files:** Create everything listed under the repo-standards lines of File Structure (except `bench/` and `scorecard.yml`, which are v0.2); Test `test/repo/policy.test.ts`. Content for each file follows the spec's "Open-source project standards" section.

- [ ] **Step 1: Failing tests:** `runtime dependencies are exactly @env-spec/parser, @modelcontextprotocol/sdk, zod`; `no source file outside src/ui/server.ts calls fetch, http.request or https.request` (no outbound network, no telemetry); `package.json has a repository field and a files whitelist`; `the README contains the limits statement from Task 15 verbatim`; `LICENSE is Apache-2.0 and NOTICE exists`; `SECURITY.md names a private reporting channel, a 14-day acknowledgement and a 60-day fix target`; `every uses: line in .github/workflows is pinned to a 40-character commit SHA`; `every workflow sets top-level permissions to contents: read`; `README, package description and CLI --help say "unofficial companion to varlock" and the name varlock is never used as a prefix of the package name`; `no error text produced by the CLI contains a seeded secret value`.
- [ ] **Step 2: Run** `npx vitest run test/repo/policy.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.**
  - `ci.yml`: matrix Node 22 and 24 on ubuntu, macos and windows; `npm ci --ignore-scripts`; lint (one tool: Biome), typecheck, test; gitleaks; CodeQL; dependency review and `npm audit`. Actions pinned by SHA; top-level `permissions: contents: read`.
  - `release.yml`: Changesets release on `main`, `id-token: write` only on the publish job, `npm publish --provenance --access public` via npm trusted publishing (no stored token).
  - `dependabot.yml` for npm and GitHub Actions. Issue forms (bug report with giraffe version, Node, OS and agent fields; feature request) and a PR template with a checklist (tests, changeset, docs, no secrets in logs).
  - Community files per the spec: `LICENSE` (Apache-2.0) and `NOTICE`; `SECURITY.md` (private vulnerability reporting, 14-day acknowledgement, 60-day fix target for medium or higher, supported versions, a note that 0.x minors may break); `CODE_OF_CONDUCT.md` (Contributor Covenant); `CONTRIBUTING.md` (setup, test commands, the "no secret values in tests, logs or fixtures" rule); `SUPPORT.md`; `CHANGELOG.md` (from Changesets).
  - `docs/threat-model.md`: assets, trust boundaries, what the AI sees, the shell limit, out-of-scope items. It must also state (binding, from the Task 5-8 reviews): undeclared value-file key names are listed by design, with a best-effort withholding heuristic for token-shaped names (residual: a secret typed in the KEY position with an explicit value is listed when its name looks benign: any name under 16 characters; lowercase-only or hex names of 16-31 characters without `_`; upper-plus-digit names of 16-31 characters without `_`; names with `_` up to 64 characters that do not mix both cases and a digit, or that do and are under 32 characters; a token pasted alone on a line is fully covered); the fail-safe `@sensitive` rules (default sensitive; honored: a LITERAL `@defaultSensitive=false` in the schema root header, matching `varlock init`'s stock header, user decision 2026-12-22; value files can only tighten; a stock project therefore shows non-secret keys in full and validates them, while keys marked `@sensitive` or undeclared stay masked); the redaction limits (JSON-escaped forms, single lines of multi-line secrets, NFC/NFD and case variants are not registered; redact before serialising); and the `readValues` fail-closed behaviour on a broken layer.
  - README: what it is and is not (unofficial companion to varlock); 60-second quick start in five commands or fewer, with an example `.env.schema`; the AI visibility rules as a table; the threat-model limits in plain language near the top; Docker limits; how to verify a release (`npm audit signatures`).
  - Before the first publish (manual, record the result in the PR): confirm the final npm name and scope (`giraffe` is taken; `giraffe-env` looked free); tell the varlock maintainers; run giraffe against a real varlock 1.26 install to confirm the `@sensitive` runtime default and the value-file load order, which could not be confirmed from source.
- [ ] **Step 4: Run** `npx vitest run` and `npx tsc --noEmit` — expect all PASS.
- [ ] **Step 5: Commit:** `chore: ci, release and docs`.

---

### Task 18: Benchmarks and performance budgets

**Files:** Create `bench/generate-fixtures.ts`, `bench/mcp-latency.ts`, `bench/README.md`, `test/repo/budget.test.ts`; add a non-blocking `bench` job to `ci.yml`.

**Interfaces:** Consumes the built CLI and MCP entry points. Produces `export function generateRepo(dir: string, files: number): void` (500, 5,000, 50,000 files, with a `.gitignore`, `node_modules` and a mix of env usages).

- [ ] **Step 1: Failing tests** in `test/repo/budget.test.ts` (deterministic gates only): `runtime dependency count is exactly 3`; `npm pack --dry-run unpacked size is at most 5 MB`; `the MCP entry's static import graph does not include src/ui or src/core/scan` (dynamic import() is allowed; assert on the import list from a build-time check); `giraffe --version does not load the schema parser or MCP SDK` (lazy-loading check).
- [ ] **Step 2: Run** `npx vitest run test/repo/budget.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** lazy `import()` for heavy modules in `src/cli/index.ts`; write the harness: `hyperfine --warmup 3 --runs 30 --export-json` for `--version` and `check` on the three fixture sizes; a script that spawns the MCP server over stdio and times `initialize` then `list_env`; `vitest bench` for `list_env` and a form save.
- [ ] **Step 4: Run** `npx vitest run test/repo/budget.test.ts` — expect PASS. Run the harness once, store the numbers in `bench/README.md` as the first baseline, and compare with the spec's table; adjust the table to what is measured, keeping any change visible in the diff.
- [ ] **Step 5: Commit:** `chore: benchmarks and budgets`. Timing in CI compares against a rolling median of recent `main` runs and only warns on pull requests.

---

## Self-Review

- **Spec coverage:** core rule (Tasks 8, 11, 14); schema via varlock (5); MCP tools and widening (11, 14); browser UI and hardening (12, 13); CLI `init`, `check`, `example`, `ui`, `mcp`, `set` (1, 9, 10, 13, 14, 15); `.env.example` export (10); drift report (9); Docker rules and parity (4, 16); Files and guarded atomic writes (2, 3, 6); threat-model limits and Claude Code setup (15, 17); supply chain and no telemetry (1, 17); descriptions in form (13); change log and undo (11, 13). Terminal fallback is `giraffe set` (13).
- **Left open on purpose:** value-file names and load order (Task 7), the parser's `envSpecUpdater` (Task 11), the `'` representation (Task 16), the sandbox setting name (Task 15), and the npm name (Task 17).
- **Not covered:** varlock `proxy` and `reveal` interaction with masking (spec open item; check during Task 8), and AST-based scanning for dynamic env access (a documented miss).
