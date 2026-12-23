# Secret-blind env companion for varlock — design (working title)

Status: APPROVED by the user on 2026-12-21 (message: "execute"), next step is the implementation plan. Nothing is built.

Rev 4 (2026-12-21): after the user asked for a benchmark against existing tools and a proper, professional open-source project, this document gained the sections "Editor policy", "Benchmark against existing tools", "Performance targets" and "Open-source project standards", plus hardening additions to the UI, MCP and redaction rules. These come from a code-level review of varlock, envvalet, envibe, EnvCP and mcpv. The user's earlier decisions are unchanged. Project name is undecided; "giraffe" is the folder name only.

Rev 2 change: after checking varlock and other tools, the user chose to build a **companion to varlock** that reads and writes varlock's `.env.schema` format, instead of a standalone tool with its own schema format.

## Intent and why

Developers lose time on `.env` handling: copy-pasting values between files, `.env.example` drifting from reality, Docker and app code parsing the same file differently, and no record of what each variable is for. AI coding agents make it worse: to work on a project they read `.env` directly, which puts real secrets into model context and logs.

The main goal, in the user's words:
- AI can read parts of the installed env and modify the structure without directly reading or touching `.env`.
- The user can input and modify values easily, without manual copy-paste.
- The user can see a description of what each variable does.

The tool is an open-source, unofficial companion to varlock that adds what varlock does not ship: a local browser form for entering values, an MCP server for secret-blind structure editing and value requests, `.env.example` export, and Docker parity checks.

## The core rule

**Only the human ever supplies a value. The AI controls structure and never writes a value.** The AI can see limited, masked information about values. It never sees a whole secret.

## Goals

- Use varlock's `.env.schema` (the `@env-spec` format) as the single source of truth. Do not invent a second schema format.
- An MCP server lets agents list variables, read descriptions and status, change the schema, and request values from the user, under the rules below.
- A local browser UI is where the user enters and edits values. It opens automatically when the AI adds a key or requests a value. It shows each variable's description next to its input.
- A CLI covers the same operations: `init` (agent setup and checks), `check`, `example` (export `.env.example`), `ui`, `mcp`.
- `.env.example` export: generated from the schema with placeholder values and descriptions as comments, and `check` reports when it is out of date.
- `check` reports missing, unused and drifted keys across code, value files, `.env.example`, and Docker files in one report.
- Docker parity: one value file that parses the same in Compose, `docker run --env-file` and app code.

## Non-goals (v1)

- Not a new schema format, runtime library, or type generator. Varlock already provides those.
- Not a secret backend or hosted service. No cloud sync, accounts, or team vault. Values live in local files only.
- No encryption of committed files.
- No telemetry of any kind.
- No replacement for varlock's own `run` command. This tool does not wrap command execution.

## Anti-goals (failure even if it technically works)

- Any code path where a raw secret value reaches the model, a log, an error message, or the MCP transcript.
- The AI being able to raise its own access, for example by marking a secret as non-secret.
- A local web UI that a malicious web page can drive.
- Rewriting a file in a way that loses comments, order, or formatting, or corrupts syntax this tool does not understand.
- Requiring anything beyond a varlock `.env.schema` before the tool is useful.

## Constraints

- TypeScript on Node. Minimal runtime dependencies. Publish with npm provenance and a lockfile.
- Works offline.
- Must not add value files to git. It checks `.gitignore` and warns.
- Must declare a supported varlock version range, and must not claim to be official.

## Approaches considered

1. **Standalone toolkit with its own schema (the earlier design).** Most control, most work, and one more schema format next to a popular one. Rejected by the user in favor of B.
2. **Companion to varlock, chosen.** Read and write varlock's `.env.schema` and build only the missing pieces. Smaller, no format fragmentation. Costs: the file format and syntax follow varlock's changes, and the writer must understand varlock syntax. Varlock's plugin API cannot add CLI commands and has no UI or MCP extension point, so this is a separate tool that reads the schema file.
3. **Propose it upstream to varlock.** Least duplication, but the outcome is not in the user's control. Still worth doing later for pieces that fit.

Why not the others: varlock has 5.6k stars and an active release cadence (v1.26.0 on 9 Dec), so competing on the schema format has little upside. Several small projects (envvalet, envibe, EnvCP, mcpv) cover single pieces, and none combines MCP structure editing, a browser value form, schema-generated `.env.example` and Docker parity.

## Decisions made with the user

- Build as a companion to varlock (approach B).
- Values are entered by the user only. The AI never writes a value, including non-secret ones, and cannot trigger value generation. Any "Generate" button in the browser form is clicked by the user.
- The AI may read parts of secret values: **the last 4 characters and the length.**
- The browser form is the primary way to provide values.
- (Rev 4) Keep exact length with the last 4 characters for secrets of 20 or more characters; no length-range-only mode.
- (Rev 4) License: Apache-2.0, with a NOTICE file. This confirms the assistant's proposal in "Open-source project standards".

## Calls made by the assistant (user may override)

- **Short secrets:** partial reveal applies only to secrets of 20 or more characters. Shorter secrets expose only "set" and a length range.
- **No prefix reveal** in v1, because the user chose last 4 plus length.
- **Non-secret keys** such as `PORT` can be read in full by the AI.
- **Sensitivity** maps to varlock's `@sensitive` decorator. New keys default to sensitive. Changing a key to non-sensitive needs the user's click in the browser.
- **Computed values:** any item whose value is computed from a sensitive item, or whose sources cannot be determined, is treated as sensitive. The tool never invents derived-key syntax.
- **Lines it cannot edit:** values that use varlock functions, references, or encrypted forms are shown as "managed by varlock" and left untouched. The tool writes only literal values the user types. Lines it cannot parse are never rewritten.
- **Terminal prompt** is a fallback only when no browser is available.
- **Descriptions:** read from varlock's comment-above-item convention. The tool shows them in the form and in MCP output. Where none exist, it asks the AI to propose one and shows the proposal as a change for the user to see.

## MCP server

Tools, all returning masked data:
- `list_env`: keys, descriptions, type, sensitivity, set or unset, valid or invalid, and masked hints.
- `describe_env(key)`: description, where it is used, which environments need it.
- `check_env`: the drift report.
- `propose_schema_change`: add, remove, rename a key or edit its metadata. The MCP server writes the schema file directly for changes that do not widen access. A change is **widening** if it does any of: marks a secret as non-secret, loosens a masking rule, adds a secret to the set a service receives, or changes any validation constraint (type, regex, enum, length, rename) on a secret key that already has a value. The last rule exists because validity is visible to the AI: without it the AI could write a regex such as `^sk_live_a.*`, read valid or invalid, and recover a secret one character at a time. Widening changes are held, shown as a diff in the browser, and applied only after the user approves. Every AI-made schema change is written to a change log and shown in the UI with an undo.
- `request_value(keys)`: opens the browser form for the user and returns only a request id, then "set" or "not set".

There is no tool that returns a full secret and no tool that writes a value. A tool that reveals a full secret is out of scope for v1.

Rules taken from reviewing other MCP env tools:
- **No fingerprints or hashes of values, ever.** envvalet returns a 6-hex-character HMAC fingerprint per value, which is an equality oracle for anything running as the same user and a guessing oracle for low-entropy secrets. giraffe exposes only the last 4 characters and the length (as chosen), nothing derived beyond that.
- **No success or error message ever echoes a value.** envibe's `env_set` returns `key=value` to the model; giraffe has no such path, and a test pins it.
- **Uniform errors.** An unknown key and an off-limits key return the same message, so error text is not an existence oracle (EnvCP returned different messages). Errors from lower layers are replaced with a fixed message before reaching the model, never forwarded verbatim.
- **Access rules are enforced in code, not only documented.** EnvCP documented a confirmation prompt it never implemented. Every rule in this document has a test.
- `await_value` returns only `"set"` or `"not set"` per key.
- The `check` command also warns when a sensitive value is shorter than 12 characters (reports key and length only), following varlock's short-secret warning.

## Threat model limits (read this first)

Agents such as Claude Code and Cursor have a shell, not only MCP. An agent running as the same OS user can read `.env` with `cat`, dump env through any command wrapper including varlock's own `run`, call the UI's HTTP API with `curl` (Host and Origin checks do not stop curl), or observe process arguments. No local tool can fully prevent this. Every MCP tool in this space (envvalet, envibe, EnvCP) admits the same limit.

For Claude Code, per its docs: a `Read(./.env*)` deny rule blocks the built-in Read tool and may catch recognised shell commands such as `cat`, `head`, `tail`, `sed`, `tee`. It does not cover commands that read files without naming them (`grep -r`) or scripts that open files themselves (`python -c`, Node). Sandbox settings can deny shell reads of specific paths, but the docs state that Bash sandboxing is not a security boundary, and Bash deny patterns are fragile. The exact sandbox read-deny setting name must be verified against the current settings reference before `init` writes it.

This design therefore:
- keeps tokens and URLs out of anything the AI receives through MCP or non-terminal output,
- offers `init` setup that narrows the shell's reach: a `Read` deny rule for value files, the sandbox read-deny setting, and strict mode (no unsandboxed retries) where supported,
- reports what is and is not in place, and never claims the AI is blind unless that setup is verified present,
- states the residual risk plainly in CLI output and docs.

The strongest real protection is the agent's sandbox or permission configuration, not this tool. The UI token and Host/Origin checks defend against malicious web pages and accidental leakage, not against a hostile local shell.

## Local web UI

- Binds to 127.0.0.1 only, on a random port.
- Exact Host header allowlist (`127.0.0.1:port`, `localhost:port`), an Origin check on every state-changing request, no CORS headers.
- The MCP server and the CLI `ui` command open the browser themselves. The AI receives only a request id, never a URL or token. When stdout is not a terminal, `ui` prints no tokenized URL.
- The browser URL carries a single-use code that expires after 60 seconds and is exchanged for a random session token, sent in a header and not a cookie. The session token expires after 30 idle minutes.
- The UI reads and writes only an allowlisted set of files (the schema file and the value files the schema names) resolved from a fixed project root. It never accepts a path from the client. Paths are canonicalised, and symlinks and `..` are rejected.
- Form: one row per variable, with its description, type, an input, and validation as the user types. Secrets are masked by default with a reveal toggle in the browser only.
- Strict CSP (`default-src 'none'` plus only what the page needs, `frame-ancestors 'none'`), no third-party scripts, no external requests.
- From the mcpv review: require `Sec-Fetch-Site` of `same-origin` or `none` when the header is present; accept only `application/json` on POST (415 otherwise); compare the launch code and session token with `crypto.timingSafeEqual`; shut the UI server down after 15 idle minutes when no value request is pending. No endpoint returns a stored sensitive value except the explicit, token-protected `reveal` call used by the browser Show toggle.
- Reference incidents that motivate this: CVE-2025-49596 (MCP Inspector DNS rebinding and CSRF) and CVE-2025-30208 (Vite arbitrary file read).

## Files

- Reads and writes value files atomically: temp file in the same directory (created exclusively), fsync, rename, mode 0600.
- Edits preserve comments, order, and formatting. Only the touched line changes.
- **Spike finding: never use a parser's serializer to write a user's file.** `@env-spec/parser` (varlock's parser, 0.6.4, MIT, zero dependencies) is used **read-only**, for structure, descriptions and decorators. Its `toString()` round-trip was not byte-identical even on plain LF input: it dropped `export `, changed inline-comment spacing, re-serialised `@docs(...)` with doubled parentheses, rewrote `${VAR}` URLs as `concat(...)`, normalised CRLF to LF, and attached a header comment to the first item as its description. It also throws on a UTF-8 BOM.
- **All writes, to schema and value files alike, use a minimal line-based editor** that works on bytes: strip the BOM before parsing and restore it on write, keep line terminators (CRLF stays CRLF), replace only the matched line, and error if a key matches zero or multiple lines. After every write the tool re-parses the result and compares it to the original; if anything other than the intended line changed, it aborts and restores the original file. The builder checks whether the parser's `envSpecUpdater` is safe for schema edits; the default is to avoid it.
- `.env.example` is generated from the schema and never contains real values.
- Secrets never appear in logs or errors. Redaction is applied at the logging layer, not left to callers. Redaction replaces longest secrets first, handles a secret split across output chunks, applies a minimum secret length, and scrubs error messages, stacks and causes as well as normal output (varlock's open issue #1149 shows stdout and stderr writes are an easy gap to miss). Redaction is a safety net, not a guarantee: encoded or transformed secrets are not caught, and the docs say so.
- **Value files** are written only from the UI or CLI, never from an MCP tool. The MCP server may write the **schema file** only (structure, no values), under the widening rules above.
- **File layout:** follow varlock's own load order and file names. The project root is the directory holding the schema file. In a monorepo, each package may have its own schema, and `check` and the UI allowlist are scoped to one schema root at a time. The builder confirms exact file names from varlock's docs.

## Docker

Findings: Compose strips quotes from `.env` values, `docker run --env-file` keeps them, and Compose's behavior has changed across versions (docker/compose#3702, #8388). Docs do not cover `export`, CRLF, or multiline values. Varlock fixed Compose `$` expansion in v1.26.0, so parity checks must also cover that case.

Rules for value files this tool writes, to behave the same in Compose, `docker run --env-file`, and app code:
- `KEY=value`, one per line, no `export` prefix.
- No inline comments. Comments go on their own lines.
- No multiline values, no reliance on `${VAR}` expansion inside the env file.
- A leading BOM is stripped and CRLF normalised on read.
- **One file, not two.** The same file the app reads is written in the Docker-safe subset. There is no separate `.env.docker`.
- **Spike finding: no single encoding is read the same by varlock, Compose and `docker run --env-file`** for values with spaces, `#` or quotes. Tested with a value containing a space, `#`, `$` and double quotes: single-quoted was read correctly by varlock and Compose but `docker run --env-file` kept the quote characters; unquoted was read correctly only by `docker run --env-file`, while varlock and Compose truncated at the space or `#`. (Compose displays `$` as `$$` in `config` output, which is its escaping; not confirmed as a literal extra `$`.)
- **Rule:** the tool single-quotes values that contain spaces, `#` or double quotes (correct for varlock and Compose). It never silently alters a value. Because `'` cannot appear inside a single-quoted value, and `docker run --env-file` cannot read quoted values, the form tells the user exactly which consumers will misread the value and lets them save anyway or change it. `check` lists these keys as parser-sensitive. Plain values without special characters work everywhere. The builder decides the representation for values containing `'`.
- **`export` lines:** `docker run --env-file` rejects the whole file if any line starts with `export`. The tool never adds `export`, preserves existing lines as written, and `check` warns when a value file has `export` lines and is also used with `docker run --env-file`.
- Never place secrets in `ARG` or `ENV` of a Dockerfile. Generate `RUN --mount=type=secret` snippets instead.
- CI test: render the same file through `docker compose config` and `docker run --env-file` and fail if they differ.
- **Observed in Task 16** (docker 29.8.2, docker compose v5.5.0; the varlock column is `@env-spec/parser` 0.6.4, varlock's parser, not the varlock CLI, which was not installed): `'pa ss # $HOME "q"'` is read exactly by varlock and compose, and docker run keeps the quotes. For values holding `'` plus another special, the display fallback `"..."` (only `"` escaped) is read exactly by varlock and compose for `it's a "test"` and `it's $5` (compose leaves `$` before a digit alone); only docker run misreads it. Compose does misread a fallback holding `$NAME`, `${`, `$$` or a backslash, and varlock's parser expands `$NAME` in double quotes, so `it's $HOME` stays misread by all three. The quoting table (`src/core/quoting.ts`) lists exactly these consumers; such values stay not representable. `docker compose config` prints a literal `$` as `$$` (its own escaping, confirmed). `docker run --env-file` rejects a file with an `export` line, and its errors can echo the offending line (for invalid UTF-8, the line's bytes), which is why parity output is status-only.
- **Parity check (`giraffe check --docker [--file <value file>] [--image <local image>] [--varlock]`, CLI only):** per key, a status for varlock, compose and docker run (`same`, `differs`, `missing`, `error`, `unavailable`), never a value. docker run uses only a local image the user names (`--pull never --network none --rm --log-driver none`); with no image, docker, compose or varlock, that consumer is skipped with a note. docker run hands the file's values to the LOCAL docker daemon (a daemon in debug mode may log them): giraffe first checks that the docker endpoint is a local socket (`unix://` or `npipe://`, under the same minimal environment) and otherwise skips compose and docker run with a note. varlock parity is opt-in (`--varlock`): `varlock load` executes the project's schema functions (`exec()`, plugins) and may contact secret backends, which giraffe cannot verify, so giraffe prints that disclosure before running it.

## Security summary

Threats in priority order: prompt injection leading to secret read or exfiltration; DNS rebinding or CSRF against the local UI; file read through the UI; tool poisoning or a malicious schema or `.env` from an untrusted repo; secrets leaking through subprocess env inheritance; secrets in logs; supply-chain compromise of the tool; non-atomic writes or corrupting syntax the tool does not understand. Mitigations are the rules above. Additionally: treat schema and value text as data, never as instructions; descriptions written by the AI are shown to the user as changes, not trusted; and gitleaks runs on the tool's own repository in CI.

## Research basis

Parallel research covered runtime libraries, CLI secret managers, Docker env semantics, MCP and local-UI security, varlock's docs and repository, and other overlapping tools.

Varlock, confirmed shipped: `.env.schema` with decorators such as `@sensitive` and `@required`; descriptions as comments above items plus `@docs()` links and `@example`; type generation; agent mode (`varlock load --agent`) that redacts `@sensitive` values; log redaction and `varlock scan` for plaintext leaks; an early-preview credential proxy; Docker support including a Compose `$` fix and monorepo flattening; a VS Code extension; and a docs-search MCP server. Not found in docs, issues or PRs read: a browser form for entering values, an MCP server that reads or edits env structure, `.env.example` generation (it deliberately replaces `.env.example`), Docker parser-parity checks, and a plugin extension point for a UI or MCP. No roadmap is published, and the issue search was partial. Not read: its encryption commands, codegen page, `@env-spec` reference, and `varlock audit` page (which seems to warn about schema keys unused in code; unconfirmed).

Other tools found, all small and early: envvalet (MCP lets agents change keys but not values; hidden-input CLI), envibe (MCP with five visibility levels from `.env.example`), EnvCP (MCP with encrypted storage), mcpv (localhost UI with a write-only value box), envx-ui and envenc (browser editors without AI layers), and schema-to-example tools such as zenv. None combines the pieces listed in the intent section, and none handles Docker.

Spike (throwaway, in `/tmp`, nothing kept) confirmed: `@env-spec/parser` is a reusable library for reading; it is unsafe for writing (see Files); the byte-level line editor works for plain, CRLF and BOM files, changing exactly one line with mode 0600 and an atomic rename. Not verified: varlock's `proxy` and `reveal` semantics, and whether they affect the "AI reads only part of secrets" goal.

Name check: the unscoped npm name `giraffe` is taken (a graph database library, v2.1.1). `giraffe-env`, `giraffe-cli` and `@giraffe/cli` returned 404 on the registry, but an npm scope can be owned without a package in it, so the builder must confirm before publishing.

Risk: varlock could ship a browser UI or MCP editing itself. Mitigation: keep the core modular and offer pieces upstream if that happens.

## Editor policy (from the parser edge-case review)

The line editor changes only the target value's bytes. Required behavior, each with a test:
- Keep spacing around `=` (`API_KEY = old` stays `API_KEY = new`) and keep a trailing inline `# comment`.
- A `#` inside a quoted value is part of the value, not a comment. A new value containing `#` is quoted.
- Preserve the `export` token, the quote style, the BOM at offset 0, each line's own terminator (LF, CRLF), and the absence of a final newline.
- Replace the whole span of a multiline quoted value, not one physical line.
- Escape the wrapping quote and backslashes in the written value; never unescape or expand on read.
- Match the full key token exactly: editing `A` never touches `A.B-C` or `AB`.
- Never treat a commented-out line (`# A=old`) as a definition.
- Never expand or rewrite `$VAR`, `${VAR}`, `$(cmd)` or `exec(...)` in other lines; keep an empty `KEY=` empty.
- Duplicate keys: refuse the edit, name the lines, change nothing. Never silently pick one.
- Process bytes, not decoded text, so NUL bytes, non-UTF-8 bytes and very long lines survive untouched.
- Varlock's own spec is still in development and does not state its rules for spaces around `=` or duplicate keys, so these policies are giraffe's, documented in the README.

## Benchmark against existing tools

Method: docs, READMEs and issues for all tools; source read (raw GitHub, nothing cloned or run) for varlock, envvalet, envibe, EnvCP and mcpv. Limits: some helper files were not fetched, and several rows rest on documentation only.

| | varlock | envvalet | envibe | EnvCP | mcpv | giraffe (planned) |
|---|---|---|---|---|---|---|
| Schema file | yes (`.env.schema`) | no | reads `.env.example` | no | no | uses varlock's |
| Descriptions | comments above items | no | via `.env.example` | no | no | shown in form and MCP |
| What the AI sees of a secret | `load --agent`: first 2 chars plus `▒▒▒▒▒`; length hidden by default | `<masked:type fp:xxxxxx>`, 6-hex HMAC fingerprint | five visibility levels | masked, blacklist | n/a (no MCP) | last 4 and length, 20+ chars only |
| Can the AI write a value | no set command | yes (`set_value` takes a value) | yes (`env_set` echoes the value) | yes (`envcp_set`) | no | never |
| Browser form for values | no | no | no | no | yes (write-only box) | yes |
| MCP edits structure | no (docs search only) | yes | yes | no | no | yes, with widening approval |
| `.env.example` export | no (replaces it) | yes | reads only | no | no | yes |
| Docker parity checks | partial (`$` fix, flatten) | no | no | no | no | yes |
| Known weaknesses seen | stdout/stderr not redacted (#1149); agent mode is an explicit flag only; `@sensitive` runtime default unconfirmed | fingerprint oracle; offsets leak length | value echoed on set; set-state of hidden keys visible; restore path unverified | existence oracle in errors; confirmation not implemented | same-user key file readable | to be proven by tests |

What giraffe takes from each: mcpv's UI hardening, varlock's short-secret warning and longest-first redaction, envvalet's write-only value entry. What it avoids: fingerprints, echoing values, inconsistent errors, documented-but-unenforced rules, and any claim of automatic agent detection (varlock does not auto-detect agents either).

Where giraffe differs from varlock and the difference is deliberate: giraffe shows more of a long secret (last 4 and length at 20+ characters) than varlock's prefix-2 with hidden length. The user chose this. A reviewer noted exact length is a small leak and a range is more conservative; the user's choice stands unless changed. Varlock's runtime `@sensitive` default could not be confirmed, so giraffe's sensitive-unless-`@sensitive=false` default is verified against nothing and must be tested against a real varlock before release.

## Performance targets

The measured columns are the first baseline (2026-12-23, `bench/README.md`: Apple M5, macOS arm64, Node 22.23.2; `hyperfine` was not installed, so the CLI rows come from the harness's fallback loop with fewer runs). The ceiling columns are the original estimates. Every measured time is under its ceiling, and the ceilings stay as the budget because one fast laptop says nothing about slower machines.

| Metric | Measured p50 | Measured p95 | Ceiling p50 | Ceiling p95 |
|---|---|---|---|---|
| `giraffe --version` | 20 ms | 21 ms | 80 ms | 150 ms |
| `giraffe check`, 500 / 5,000 / 50,000 files | 0.09 s / 0.16 s / 0.97 s | 0.10 s / 0.16 s / 1.04 s | 0.5 s / 2 s / 12 s | 1 s / 3 s / 20 s |
| MCP cold start to first tool response | 131 ms | 133 ms | 500 ms | 1 s |
| `list_env` (500 variables) | 17 ms | 20 ms | 20 ms | 50 ms |
| UI form save | 33 ms | 48 ms | 100 ms | 200 ms |

Measured memory: 111 MB peak on the 50,000-file check. The MCP server settles at about 70 MB ten seconds after its first `list_env`, but holds 155 to 210 MB right after 100 to 500 back-to-back `list_env` calls, and in one of the runs it was still at 156 MB ten seconds later. The 80 MB idle budget below is therefore met after light use only.

Budgets: runtime dependencies stay at three (`@env-spec/parser`, `@modelcontextprotocol/sdk`, `zod`), which is stricter than a general guideline; unpacked size 5 MB or less; idle memory 80 MB or less; peak memory on a 50,000-file check 300 MB or less; the MCP entry point must not import the UI or scanner modules, and heavy modules load lazily. Hard CI gates cover only deterministic metrics (dependency count, packed size, import count). Timing is compared against a rolling median of recent main-branch runs on the same runner and only warns on pull requests, to avoid flaky failures. Measure with `hyperfine` for the CLI, a script that times an MCP `initialize` and `tools/call` over stdio, and `vitest bench` for in-process paths.

## Open-source project standards

Calls made by the assistant under the user's instruction to do whatever is necessary for a proper, professional open-source project (user may override):
- **License: Apache-2.0**, with a NOTICE file. It adds an explicit patent grant and matches the license of new code in the MCP SDK. MIT (varlock's license) is the alternative.
- **Contributions: DCO sign-off**, enforced from v0.2; no CLA unless relicensing is ever needed.
- **Naming:** the README and package description say "unofficial companion to varlock" and use the name only to say it works with varlock. Trademark status was not verified; the maintainers of varlock should be told before the first publish, and the npm name and scope confirmed.
- **v0.1 must have:** LICENSE and NOTICE, README (what it is and is not, a quick start in five commands or fewer, an example `.env.schema`), SECURITY.md (private vulnerability reporting turned on, acknowledge within 14 days, fix medium-or-higher issues within 60 days, supported versions, a note that 0.x minors may break), CODE_OF_CONDUCT (Contributor Covenant), CONTRIBUTING, CHANGELOG generated with Changesets, issue forms and a pull-request template with a checklist (tests, changeset, docs), and a short `docs/threat-model.md` stating what the AI can and cannot see and the shell limit.
- **v0.1 CI and release:** a test matrix of Node 22 and 24 (Node 20 is end-of-life and the parser requires 22) on Linux, macOS and Windows; lint (one tool) and typecheck; gitleaks; CodeQL; dependency review and `npm audit`; every GitHub Action pinned by full commit SHA; workflow permissions `contents: read` by default and widened per job; Dependabot; npm trusted publishing with provenance (no long-lived token); `npm audit signatures` in the README; branch protection on `main`.
- **Later (v0.2+):** SBOM per release, signed tags or SLSA attestations, a coverage ratchet (start near 80%), OpenSSF Scorecard weekly run and badge (target 8 or higher), OpenSSF Best Practices badge, GOVERNANCE.md, CODEOWNERS, ADRs, a docs site once there are more than about three pages, a demo recording, and good-first-issue and roadmap labels.
- **Error-message style:** state what failed, where, and how to fix it, with an error code; never print a secret value, and a test enforces it.

## Left to the builder

- Whether `@env-spec/parser`'s `envSpecUpdater` is safe for schema edits (default: avoid it and use the line-based editor).
- Whether varlock's `proxy` and `reveal` features interact with the masking rules.
- Representation for values containing `'`.
- npm package name and scope.
- Code-scanning method for drift detection (regex vs AST, languages covered first).
- Monorepo layout, build tooling, test strategy.
- UI framework (prefer minimal or no framework, to keep dependencies low).
- Exact masking rules for non-string types.
- Name, logo, and docs site.

## Resolved by the user (rev 3)

- **Name:** giraffe. Still to check: npm package name availability and any trademark or naming clash. It must not imply official varlock affiliation.
- **Agent coverage:** Claude Code only for v1.
- **Spike:** yes, run before planning. It ran in a throwaway directory outside this project (`/tmp/giraffe-spike`) with `npm install --ignore-scripts`. Its code is not kept; keeping any of it is a new request. Findings are folded into this document.

## Open items for the user

- None. Design approved.
