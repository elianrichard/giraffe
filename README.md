# giraffe

giraffe lets you and an AI coding agent work on a project's environment variables without the agent reading your
secrets. You type values into a local browser page or a hidden terminal prompt. The agent changes the structure
(which keys exist, what they are for, how they are checked) through an MCP server that shows it only masked facts about
secret values.

giraffe is an **unofficial companion to varlock**. It reads and edits varlock's `.env.schema` format and the `.env`
files next to it. It is not part of the varlock project and is not endorsed by its maintainers.

[![CI](https://github.com/elianrichard/giraffe/actions/workflows/ci.yml/badge.svg)](https://github.com/elianrichard/giraffe/actions/workflows/ci.yml)
License: Apache-2.0. Status: 0.x, not yet published to npm.

- [What it is and is not](#what-it-is-and-is-not)
- [Limits: read this first](#limits-read-this-first)
- [Install](#install)
- [Quick start](#quick-start)
- [What the AI can see](#what-the-ai-can-see)
- [Docker](#docker)
- [Verify a release](#verify-a-release)
- [Not verified yet](#not-verified-yet)
- [More](#more)

## What it is and is not

giraffe is:

- a CLI: `init`, `check`, `example`, `ui`, `set` and `mcp`;
- a local browser page for entering values, with each key's description next to its input;
- an MCP server for Claude Code that lists keys, proposes schema changes and asks you for values, without returning a
  whole secret;
- a `.env.example` generator and a drift check across your schema, value files, code and `.env.example`.

giraffe is not:

- a secret store, a vault, a sync service or an encryption tool. Values stay in your local `.env` files;
- a replacement for varlock. It uses varlock's schema format and does not run your app;
- a security boundary against an agent that has a shell (see the next section);
- telemetry-enabled. giraffe makes no network requests of its own.

It supports varlock `>=1.26.0 <2` (the schema format, read with varlock's parser `@env-spec/parser`). It has not been
run against the varlock CLI itself. Agent setup covers Claude Code only.

It runs on macOS and Linux. Windows is not supported yet. The code has platform checks for it, but it has never passed
the test suite there; tracking in [docs/follow-ups.md](docs/follow-ups.md#windows-support).

## Limits: read this first

giraffe narrows what an agent sees. It does not make your secrets unreachable. This is the line `giraffe init` and
`giraffe check` print:

> Claude can still read .env with a shell command or a script if your sandbox allows it. A Read deny rule and sandbox settings narrow this; they are not a security boundary. Run `giraffe init --verify` to see what is in place.

In plain words:

- **The shell.** An agent running as you can read `.env` with a shell command or a script, unless the Claude Code
  sandbox blocks it. `giraffe init` writes deny rules and sandbox settings that narrow this. Claude Code's own docs say
  Bash sandboxing is not a security boundary.
- **Values that are not secret are shown in full.** With varlock's stock header (`# @defaultSensitive=false`), every key
  not marked `@sensitive` is treated as not secret, and the agent sees its whole value. Mark secrets `@sensitive`.
  Without that header, every key is secret by default.
- **The schema controls what is secret.** A read deny on `.env` means little without a write deny on `.env.schema`:
  whoever can rewrite the schema can mark a key `@sensitive=false`. `giraffe init` writes that deny for Claude's file
  tools; for shell writes it holds only while the sandbox is on.
- **The MCP server only tightens while it runs.** It keeps a key secret once it has seen it as secret, until it
  restarts. A key that a shell write declares `@sensitive=false` before it has a value is shown in full once you add
  one. An agent with a shell can end the MCP process, and a restarted server trusts the schema as it then is. If you
  make a key non-secret in your own editor, restart the MCP server for that to show.
- **Text reaches the model as written.** Descriptions, decorators and code paths from your files are shown to the agent
  verbatim. Treat a schema from an untrusted repository as untrusted input.
- **Claude desktop app and git worktrees.** Sessions started from the Claude desktop app in a linked git worktree read
  `.claude/settings.json` and `.mcp.json` from the main checkout's root, so giraffe's rules in the worktree do not apply
  there. Run `giraffe init` in the main checkout too. Terminal sessions read the project's own files.
- **Password managers.** A browser or extension password manager may offer to save a value you type into giraffe's
  page. Decline. The page uses password inputs with autofill turned off and no `<form>`, but whether Chrome, Firefox
  or Zen still offer to save was not verified. If you see such a prompt, please report it: the fallback is a text
  input masked with `-webkit-text-security: disc`, where browsers support it.
- **Docker.** `giraffe check --docker` hands a value file to your local docker daemon; see [Docker](#docker).
- **Detection on older git.** `giraffe init --verify` detects linked worktrees correctly on git 2.13 or newer. On older
  git, or when git is missing or does not answer, it reports the sandbox as "unverified", never "configured".

The full list, with what each rule covers, is in [docs/threat-model.md](docs/threat-model.md). `giraffe init --verify`
prints the Claude Code part of it for your project.

## Install

giraffe is not on npm yet, and the npm name `giraffe` belongs to an unrelated package: do not install `giraffe` from
npm. Until the first release, install from source (Node 22 or newer):

```sh
git clone https://github.com/elianrichard/giraffe.git
cd giraffe
npm ci --ignore-scripts
npm run build
npm install --global --ignore-scripts .
```

This puts a `giraffe` command on your PATH. The MCP entry that `giraffe init` writes runs that command.

## Quick start

In a project that has a `.env.schema` (run `varlock init` first if it does not). An example schema:

```sh
# @defaultSensitive=false
# ---

# Port the web server listens on
# @type=number
PORT=3000

# Stripe secret key for the billing service
# @sensitive @required
STRIPE_SECRET_KEY=
```

Then, from the project's root:

```sh
giraffe init                    # Claude Code deny rules, sandbox settings and the MCP server (asks before writing)
giraffe ui                      # opens a local page to enter values
giraffe set STRIPE_SECRET_KEY   # or type one value at a hidden terminal prompt
giraffe check                   # missing, unused and drifted keys; never prints a value
```

Add `.env`, `.env.*` (except `.env.schema` and `.env.example`) and `..env*` to `.gitignore`; `giraffe check` warns when
a value file is not ignored. The last pattern covers giraffe's own temp files (`..env.<random>.tmp`), which can hold
secrets if a save is cut off by a crash. Run `giraffe example` to write a `.env.example` from the schema. Start Claude
Code in the same folder and approve the giraffe MCP server when it asks.

## What the AI can see

What giraffe's MCP server tells the agent about each value:

| Value | What the agent sees |
|---|---|
| Not secret (`@sensitive=false`, or no `@sensitive` under `@defaultSensitive=false`) | The whole value |
| Secret, 20 characters or longer | That it is set, its exact length and its last 4 characters |
| Secret, shorter than 20 characters | That it is set, and a length range (under 8, 8-15 or 16-19) |
| Not set | That it is not set |
| A key in a value file but not in the schema | Treated as secret. Its name is listed, unless the name looks like a pasted token (best effort) |

Length counts Unicode code points. For a key treated as secret, giraffe's MCP server never returns the whole value, a
prefix, a hash or a fingerprint. A secret that is part of a value that is not secret (a password in a URL, for example)
is caught only when it is also the value of a secret key and is 8 characters or longer. No MCP tool writes a value: only
you do, in the browser page or with `giraffe set`.

The agent can propose schema changes (add, remove or rename a key, edit a description or a constraint). A change that
widens what the agent can learn, such as marking a key not secret or changing the validation of a secret that has a
value, is held until you approve it in the browser page. Every change the agent makes is logged with an undo.

MCP tools: `list_env`, `describe_env`, `check_env`, `propose_schema_change`, `request_value` and `await_value`.
`request_value` opens the browser page for you; the agent gets a request id and later only "set" or "not set".

## Docker

`giraffe check --docker [--file <value file>] [--image <local image>] [--varlock]` checks whether docker compose,
`docker run --env-file` and (with `--varlock`) varlock read each value the same way. It prints a status per key, never
a value.

- `docker run --env-file` hands the file's values to your local docker daemon, and a daemon in debug mode may log them.
- giraffe runs compose and docker only against a local socket endpoint (`unix://` or `npipe://`). A `unix://` socket can
  be forwarded over ssh to a remote daemon, which giraffe cannot see.
- giraffe never pulls an image. `--image` must name an image that is already local.
- `--varlock` runs `varlock load`, which executes the project's schema functions (`exec()`, plugins) and may contact
  secret backends. giraffe prints this before running it. giraffe's tests never ran the real varlock CLI, so its output
  format is unverified, and a bare `KEY=` probably reads as missing.
- Values with spaces, `#` or double quotes are single-quoted, which compose and varlock read correctly and
  `docker run --env-file` does not. giraffe tells you which consumers misread a value; it never changes it. These rules
  are tuned to docker 29.8.2 and docker compose v5.5.0.

## How giraffe edits your files

giraffe never rewrites a file through a parser. It changes the bytes of one line and checks the result:

- spacing around `=`, inline comments, quote style, `export`, a BOM and CRLF line endings are kept;
- a key defined twice in one file is refused, with the line numbers, and nothing changes;
- writes are atomic (a temp file in the same folder, then a rename) with mode 0600;
- values that use varlock functions, references or encryption are shown as managed by varlock and left alone.

varlock's own spec does not settle spaces around `=` or duplicate keys, so these rules are giraffe's.

## Verify a release

Releases are published from GitHub Actions with npm provenance, through npm trusted publishing (no stored token).
After installing a release, check its registry signatures and provenance attestations:

```sh
npm audit signatures
```

No release exists yet, so there is nothing to verify today.

## Not verified yet

These were never checked for real. Treat them as unknown until they are:

- the save-password prompt of Chrome, Firefox and Zen on giraffe's page;
- the browser hand-off (`open` on macOS) opening the right tab in a real default browser;
- a real Claude Code session using the configuration `giraffe init` generates;
- the real varlock CLI: its `@sensitive` default at runtime, its value-file load order and its JSON output;
- git older than 2.13.

## More

- [docs/threat-model.md](docs/threat-model.md): assets, trust boundaries, what the AI sees and every known limit
- [CONTRIBUTING.md](CONTRIBUTING.md): setup, tests and the rules for contributions
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately
- [SUPPORT.md](SUPPORT.md): where to ask for help
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [CHANGELOG.md](CHANGELOG.md)
- License: [Apache-2.0](LICENSE), see also [NOTICE](NOTICE)
