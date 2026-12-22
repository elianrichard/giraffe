# Contributing to giraffe

Thanks for helping. giraffe handles secrets, so the bar for tests and for honest docs is high. Small, focused pull
requests are easiest to review.

## Setup

You need Node 22 or newer and git.

```sh
git clone https://github.com/OWNER/giraffe.git
cd giraffe
npm ci --ignore-scripts
```

Install scripts are never needed; always install with `--ignore-scripts`.

## Commands

| Command | What it does |
|---|---|
| `npm test` | The whole test suite (vitest) |
| `npx vitest run test/core/mask.test.ts` | One test file |
| `npm run lint` | Biome lint (lint only; formatting is not enforced) |
| `npm run typecheck` | TypeScript, no output |
| `npm run build` | Compiles to `dist/` and copies the browser page |

Run `npm test`, `npm run lint` and `npm run typecheck` before opening a pull request. CI runs the same commands on
Linux, macOS and Windows with Node 22 and 24.

## Tests that skip, and why

Some tests need things a machine may not have. They skip with a printed reason instead of failing:

- **Real-terminal tests** (`test/cli/set-pty.test.ts`) need python3 with the `pty` module and bash with `read -t`.
  They skip on Windows (no pty) and where either is missing.
- **Real docker tests** (`test/core/docker-parity.test.ts`) need docker, docker compose, a local socket endpoint and an
  image that is already local (set `GIRAFFE_TEST_IMAGE`, or have `alpine:latest`, `busybox:latest`, `node:24-alpine`,
  `node:22-alpine`, `python:3.12-slim` or `debian:stable-slim`). Tests never pull an image, and CI has no pull step, so
  these skip on CI unless the runner already has one of those images.
- **One case-variant test** (`.Env` in `test/core/value-write-fix2.test.ts`) skips on a case-insensitive filesystem
  (macOS APFS, Windows), where `.Env` and `.env` are the same file. The other case-variant tests run on both kinds.
- **Permission tests** skip when run as root, where file modes do not stop reads.

## Rules for contributions

- **No secret values in tests, logs or fixtures.** Use obviously fake values or sentinel strings such as
  `s3ntinel_..._DO_NOT_LEAK`, and assert they never appear in output. Never paste a real key, even a revoked one.
- **Every security rule has a test.** If you change what the agent can see, what is written, or what is printed, add or
  update the test that pins it. A rule that is only documented does not count.
- **Errors never print values.** State what failed, where and how to fix it, with fixed text.
- **Do not claim more than was verified**, in docs, CLI help, comments or the pull request. If you could not test
  something (a browser prompt, Windows, a real varlock), say so.
- **Runtime dependencies stay at three** (`@env-spec/parser`, `@modelcontextprotocol/sdk`, `zod`). A new runtime
  dependency needs a strong reason and a discussion first. Development dependencies are fine when they earn their place.
- **No network calls and no telemetry** in giraffe's code. A test enforces this.
- **Add a changeset** for any user-facing change: run `npx changeset`, pick the bump and write a short, plain summary.
  giraffe is 0.x, so a breaking change is a minor bump.
- **Sign-off (DCO)**: from v0.2, commits must carry a `Signed-off-by` line (`git commit -s`). You are welcome to start
  now.

## Secret scanning

CI runs gitleaks over the whole git history. The test suite contains fake secrets on purpose (to prove they never
leak), and each reviewed false positive is listed by fingerprint in `.gitleaksignore`. If gitleaks flags a value you
added, change the value so it no longer looks like a real credential if you can; if it must look real, confirm it is
fake and add its fingerprint with a comment.

## Linux and Windows

Development happened on macOS. The full suite was also run once on Linux in a `node:24-alpine` container; the result
is recorded below. Windows has never been run: expect failures there on the first CI run (for example, the docker test
shims are shebang scripts and some tests use POSIX file modes), and please report what you see.


## Reporting security problems

Do not open an issue. Follow [SECURITY.md](SECURITY.md).
