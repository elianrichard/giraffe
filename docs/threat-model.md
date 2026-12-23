# giraffe threat model

This document says what giraffe protects, from whom, and where that protection stops. It covers v0.1. When the code
and this document disagree, that is a bug: please report it (see [SECURITY.md](../SECURITY.md)).

The short version: giraffe keeps whole secret values out of what an AI agent receives through giraffe, and it narrows
what the agent can read on its own. It cannot stop an agent that has a shell and runs as you from reading your files if
your sandbox allows it.

## Assets

- **Secret values** in the project's value files (`.env`, `.env.local`, `.env.<environment>`, `.env.<environment>.local`).
- **The schema** (`.env.schema`). It decides which keys are secret, so changing it changes what the agent may see.
- **giraffe's state** in `.giraffe/`: held schema changes, the change log (key names and change kinds, never values) and
  the snapshots used for undo.
- **The agent configuration** giraffe writes: `.claude/settings.json`, `.claude/settings.local.json` and `.mcp.json`.
- **The browser session**: the single-use launch code (60 seconds) and the session token (30 idle minutes).

## Actors and trust boundaries

| Actor | Trusted? | What giraffe does about it |
|---|---|---|
| You, at the keyboard | Yes | Only you supply values: in the browser page, or with `giraffe set` at a terminal. |
| The AI agent through MCP | No: it may follow injected instructions | Masked output only, uniform errors, no value-writing tool, widening changes held for your approval. |
| The AI agent through its shell | No | Claude Code deny rules and sandbox settings from `giraffe init`. These narrow; they are not a boundary. |
| Web pages in your browser | No | The local UI binds 127.0.0.1, checks Host, Origin and Sec-Fetch-Site, sends no CORS headers, uses a strict CSP and a session token in a header (never a cookie). |
| A cloned repository's files (schema, value files, code) | No: data, never instructions | Files are read through an allowlist from a fixed project root; symlinks out of the project are refused; a value file that is a symlink to another file inside the project is still read for listings, and only writes, reveals and docker checks refuse it. Odd names are refused for writes. Text still reaches the model as written (see below). |
| Other processes running as your OS user | Out of scope | They can read your files directly. No local tool can prevent that. |
| Your docker daemon and the varlock CLI | Yours to trust | Used only by `giraffe check --docker`, and varlock only with `--varlock`. See [Docker](#docker). |

## What the AI sees

What giraffe's MCP server returns about each value:

| Value | What the agent sees |
|---|---|
| Not secret | The whole value |
| Secret, 20 or more characters | Set, the exact length and the last 4 characters |
| Secret, under 20 characters | Set, and a length range (under 8, 8-15, 16-19) |
| Not set | Not set |

Length counts Unicode code points. Never returned for a secret key: the whole value, a prefix, a hash or fingerprint, or
anything derived from it beyond the above. The same secret inside a value that is NOT secret has a weaker check: see
[Secrets inside other values](#secrets-inside-other-values). No success or error message echoes a value. An unknown key
and an off-limits key get the same error text, and errors from lower layers are replaced with fixed text. No MCP tool
writes a value; `request_value` returns a request id and `await_value` returns only "set" or "not set".

Non-sensitive values are shown in full to the AI. The browser page says so next to the inputs ("Values that are not
secret are shown to Claude in full").

Schema text and code paths reach the model as written: descriptions, decorators, key names and the file paths where
code uses a key are passed through verbatim, so a hostile schema can carry instructions to the agent. giraffe shows
AI-written descriptions to you as changes; it does not filter what your own files say.

### Undeclared keys

A key that appears in a value file but not in the schema is treated as secret. Its name is listed, by design, so you
can see it and declare it. Because a secret pasted into the key position (`sk_live_abc...=x`) would otherwise put the
secret in the listing, giraffe withholds names that look like tokens. This is a best-effort heuristic. The residual
risk: a secret typed in the KEY position with an explicit value is listed when its name looks benign, which means any
name under 16 characters; lowercase-only or hex names of 16-31 characters without `_`; upper-plus-digit names of 16-31
characters without `_`; and names with `_` up to 64 characters that do not mix both cases and a digit, or that do and
are under 32 characters. A token pasted alone on a line is fully covered.

## Sensitivity rules

giraffe fails safe when deciding what is secret:

- Every key is sensitive by default.
- The one thing that loosens the default is a LITERAL `@defaultSensitive=false` in the schema's root header. This
  matches the header `varlock init` writes (user decision, 2026-12-22). Anything else there (`true`, a bare decorator,
  a function call, a string) keeps the default sensitive.
- Value files can only tighten: a `@defaultSensitive` or `@sensitive` in a value file can make keys secret, never the
  other way.
- A stock varlock project therefore shows its non-secret keys in full and validates them, while keys marked
  `@sensitive`, and undeclared keys, stay masked.
- A key whose value is computed from a secret, or whose sources cannot be determined, is treated as sensitive.

varlock's own runtime default for `@sensitive` and its value-file load order could not be confirmed from varlock's
source. giraffe's rules above are its own, fail-safe choices; they must be checked against a real varlock 1.26 install
before the first release.

## The schema decides: write deny and the MCP ratchet

A read deny on value files means nothing without a write deny on `.env.schema`. A schema write is a value read: an
agent that can edit the schema can mark a key `@sensitive=false`, and any non-sensitive display then shows the value.
`giraffe init` writes an Edit deny for `.env.schema` (Claude's file tools) and a sandbox write deny (shell commands,
only while the sandbox is on).

Inside one MCP process, sensitivity only ratchets up, and only for keys the process has already seen as secret. Once a
key was secret or undeclared in any listing, it stays masked in MCP output, and its value stays on the list that other
fields are checked against (a match is withheld), until you approve making it non-secret in the browser page that
process opened, or the process restarts. The limits of that:

- A key that a shell write declares `@sensitive=false` before any value exists has never been seen as secret, so its
  value is shown in full once you later add one.
- An agent with shell access can end the MCP process, and a restarted server trusts the schema as it then is.
- Tampering before the MCP server starts is not caught: the server starts from the schema as it is.
- A legitimate change you make in your own editor that marks a key non-secret needs an MCP restart before the agent
  sees the value. This direction fails safe: the value stays hidden until then.
- If a value file is itself moved onto the name `.env.schema`, there is one name and one link, so giraffe cannot tell it
  from a real schema and reads its text as schema text. Only the write deny on `.env.schema` covers this.
- Before giraffe replaces the schema, it checks that the file is still the one it read. The identity check compares
  device and inode; on some Linux filesystems (such as ext4) a deleted file's inode can be reused immediately, so a
  file that was deleted and recreated can pass as the same one. giraffe also compares the contents, so what is left is
  a moment just before the final rename in which such a replacement is overwritten and lost; it is not shown to the
  agent.

Widening schema changes proposed through MCP (marking a secret non-secret, loosening masking, adding a secret to what
a service receives, or changing any validation constraint on a secret that has a value) are decided by their effect,
held, and applied only after you approve them in the browser. Every AI-made change is logged with an undo.

## Secrets inside other values

giraffe has no log output to scrub: it logs no values, and its error messages are fixed text. What remains is a secret
that also appears inside something giraffe does show, such as a database URL that is not marked secret. For that,
giraffe's MCP server compares text that comes from value files with the secret values it knows, as resolved and as
written in the file, and withholds the whole field when one appears in it (the agent then sees only that the key is
set). This is a safety net, not a guarantee:

- The check starts at secrets of 8 code points. A shorter one is not looked for: a URL that is not marked secret and
  contains a 7-character password is shown in full. Mark such a URL `@sensitive`.
- It does not catch JSON-escaped forms of a secret (for example with `\"` or `\n` inside), single lines of a multi-line
  secret, or Unicode normalization (NFC/NFD) and case variants of a secret.
- Text from the schema and code paths is not checked at all: the agent can already read and write it.

## Fail-closed reads

When a value file that varlock would apply cannot be read or parsed, giraffe does not fall back to lower layers:
`readValues` fails closed (it throws, with the file's label and fixed text only), because a stale lower-layer value
would be wrong. Listings show such keys as set without details, with a note. A value file that is a symlink,
or has an unusual name (a case variant such as `.ENV.LOCAL`, or any non-ASCII `.env*` name) is refused for
writes.

## The shell limit and the Claude Code setup

Claude Code has a shell, not only MCP. Running as you, it can read `.env` with `cat`, a script, `grep -r`, or any
command wrapper (including `varlock run`), call the local UI's HTTP API with `curl` (Host and Origin checks do not stop
curl), or watch process arguments. Every MCP env tool has this limit. giraffe's answer is to narrow the shell's reach
with Claude Code's own settings, report what is in place, and say plainly what is not covered. `giraffe init` and
`giraffe check` print:

> Claude can still read .env with a shell command or a script if your sandbox allows it. A Read deny rule and sandbox settings narrow this; they are not a security boundary. Run `giraffe init --verify` to see what is in place.

What the Claude Code setup does not do, as `giraffe init --verify` prints it:

- Claude Code reads .claude/settings.json from the folder you start it in, and `./` rules are relative to that folder. Start Claude Code in this project's root (the folder with .env.schema), or none of these rules apply. When this project is inside a larger git repository, Claude Code keeps .claude/settings.local.json at the repository root: giraffe writes the sandbox settings there, protects that file, and reads it as well as the project's own copy. In a linked git worktree Claude Code uses the main checkout's .claude/settings.local.json (its docs say it also reads a copy an earlier version left in the starting folder, and that a value in the main checkout's file wins; giraffe has not confirmed this in a real session): giraffe writes only this project's copy, never the main checkout's file, and `giraffe init --verify` reports the sandbox and strict mode as unverified.

- Read and Edit deny rules cover Claude's own file tools. In shell commands they cover only redirections and the file commands Claude Code recognises (cat, head, tail, sed, tee). A command that reads files without naming them (grep -r) or a script (Python, Node) that opens files itself is not covered unless the sandbox is on.

- Sandbox settings apply only while the Claude Code sandbox is on (macOS, Linux and WSL2 only). With it on, Claude Code also applies the Read and Edit deny rules to sandboxed commands and the programs they start. giraffe can see what your settings files say, not whether the sandbox is actually running: check /sandbox or /status in Claude Code.

- Commands can still run outside the sandbox: a retry outside the sandbox (unless strict mode, sandbox.allowUnsandboxedCommands set to false, is on), commands listed in sandbox.excludedCommands, and commands you type after `!`. Claude Code's docs say Bash sandboxing is not a security boundary.

- On Linux and WSL2 a sandbox entry for a path that does not exist yet has no effect, and only a trailing /** wildcard works in write entries, so a value file created later (a new .env.<name>) is not covered until you re-run `giraffe init`, and the .giraffe/ entries do nothing until that folder exists (restart Claude Code after it is created). giraffe creates its browser launch folder when it writes that entry; restart Claude Code after changing sandbox settings. On macOS the `./.env.*` write entry is a wildcard (it also stops sandboxed commands from writing .env.example); whether it covers files created later is not documented.

- Claude Code's docs do not say whether rule paths match case-sensitively. On macOS (APFS) and Windows, a different spelling such as .ENV.LOCAL, or a Unicode look-alike such as .env.ſtaging, can open the real .env.local or .env.staging, and a rule that names the exact spelling may not cover it. The same applies to .env.schema and .giraffe/.

- giraffe also denies Claude's file tools edits to .claude/settings.json, .claude/settings.local.json and .mcp.json, which narrows what the agent's file tools can do to this setup. A shell command outside the sandbox can still edit these files; with the sandbox on, shell writes to them are denied. Edit them by hand, or run `giraffe init` from your terminal.

- Rules and sandbox entries match paths. A command that can write the project folder can move or link a value file to a name no rule lists and read it there; path rules only narrow this.

- Local MCP servers, including giraffe's own (`giraffe mcp`), and hooks run outside the sandbox with your access, so the sandbox does not restrict them. Claude Code's docs do not say whether Read and Edit deny rules apply to MCP server processes. giraffe's MCP server is trusted code that never returns a whole secret value: Claude sees whether each secret is set, its length (a range if it is under 20 characters) and, for long ones, the last 4 characters. Values that are not secret are shown in full.

- The shared .claude/settings.json holds only project-relative rules. The sandbox switch, strict mode and the entry for giraffe's browser launch folder (an absolute path for you on this machine) go to your own .claude/settings.local.json, which giraffe adds to .gitignore; each teammate runs `giraffe init --sandbox` themselves. Managed (organisation) settings can override all of this, and giraffe does not see them.

- Sessions started from the Claude desktop app in a linked git worktree read .claude/settings.json and .mcp.json from the main checkout's root, so the deny rules and MCP registration in the worktree's copy do not apply there: run `giraffe init` in the main checkout too. Sessions started from a terminal read the project's own files.

- A Read deny on the value files means little without a write deny on .env.schema: whoever can rewrite the schema can mark a key `@sensitive=false`, and values that are not secret are shown in full to Claude. giraffe writes an Edit deny for .env.schema, and the sandbox's write deny covers shell writes only while the sandbox is on. Schema text (descriptions, decorators) and code paths reach Claude exactly as written in your files.

- giraffe's MCP server only tightens sensitivity while it runs, and only for keys it has already seen as secret. A key that a shell write declares `@sensitive=false` before it has a value is shown in full once you add one. Claude, with shell access, can also end the MCP process, and a restarted server trusts the schema as it then is; a schema changed before the server starts is trusted the same way. A key you make non-secret in your own editor stays hidden from Claude until the MCP server restarts.

- `giraffe check --docker` hands the value file to your local docker daemon (`docker run --env-file`), and a daemon in debug mode may log the values. giraffe uses only a local socket endpoint, but a unix:// socket can be forwarded over ssh to a remote daemon, which giraffe cannot see. `--varlock` runs `varlock load`, which executes the project's schema functions (exec(), plugins) and may contact secret backends. giraffe's tests never ran the real varlock CLI, so its output format is unverified (a bare `KEY=` probably reads as missing), and the quoting rules are tuned to docker 29.8.2 and docker compose v5.5.0.

More about the setup and its checks:

- **Worktrees.** Sessions started from the Claude desktop app in a linked git worktree read `.claude/settings.json` and
  `.mcp.json` from the MAIN checkout's root, so giraffe's deny rules and MCP registration in a worktree copy do not
  apply there: run `giraffe init` in the main checkout too. Terminal sessions read the project's own files.
- **A worktree's own `.claude/settings.local.json`.** The Claude Code docs promise only that Claude Code reads a
  starting-folder file an earlier version left there, and that the main checkout's file wins on single-value keys.
  giraffe has not confirmed this in a real session, which is why it reports a worktree's sandbox as unverified.
- **Detection limits.** `giraffe init --verify` detects linked worktrees and the git layout correctly on git 2.13 or
  newer. With older git, or when git is missing or does not answer, the result is
  "unverified", never "configured". Managed settings (organisation policy) are not read.
  `sandbox.filesystem.disabled` counts only when it is in your user settings file, where Claude Code reads it.

## The browser page and password managers

The local page is where you type values. A browser or extension password manager may offer to save a value typed into
the form: decline it. The page uses `type=password` inputs with `autocomplete=off` and password-manager opt-out
attributes (`data-1p-ignore`, `data-lpignore`, `data-bwignore`, `data-form-type=other`) and has no `<form>` element,
because a form of password fields that is submitted and cleared looks like a login. Whether Chrome, Firefox or Zen (a
Firefox-based browser) still show a save-login prompt was NOT verified: the browser automation used in testing cannot
see those prompts, and Zen was never tested. If a prompt is ever seen, the fallback design is a `type=text` input
masked with `-webkit-text-security: disc`, only where the browser supports it.

## Docker

`giraffe check --docker` compares how docker compose, `docker run --env-file` and (opt-in) varlock read one value
file, and reports statuses only.

- `docker run --env-file` hands the file's values to the local docker daemon, and a daemon in debug mode may log them.
- giraffe checks that the docker endpoint is a local socket (`unix://` or `npipe://`) and otherwise skips compose and
  docker run. A `unix://` endpoint can be an ssh-forwarded socket to a REMOTE daemon; giraffe's local-endpoint gate
  cannot see that.
- docker run uses only a local image you name, with `--pull never --network none --rm --log-driver none`.
- `giraffe check --docker --varlock` executes the project's schema functions (`exec()`, plugins) through `varlock
  load`, which may contact secret backends. giraffe prints this before running it.
- The varlock CLI was never run for real by giraffe's tests, so its JSON output shape is unverified, and a bare `KEY=`
  probably reads as `missing`.
- The quoting table's lists of which consumer misreads which value are tuned to docker 29.8.2 and docker compose v5.5.0.

## Out of scope

- Other processes running as your OS user, and anyone with your account or your disk.
- An agent with an unsandboxed shell (see above). giraffe reports this; it does not prevent it.
- Secret backends, encryption at rest and sharing values with a team: giraffe stores nothing outside your files.
- What your app, docker, compose or varlock do with values once they read them.
- Supply-chain attacks on your other tools. For giraffe itself: three runtime dependencies, a lockfile, SHA-pinned
  CI actions, and npm provenance for releases.

## Not verified

These were never checked for real and are listed here so nobody assumes otherwise: the save-login prompts of Chrome,
Firefox and Zen; the `open` hand-off to the real default browser; a real Claude Code session against the configuration
`giraffe init` generates; the real varlock CLI (runtime `@sensitive` default, load order, JSON output); git older than
2.13. Windows is not supported yet: the test suite ran there on 2026-12-23 and failed (see
[follow-ups](follow-ups.md#windows-support)).
