# Follow-ups

What giraffe v0.1 does not do yet, what was left out of the design, and what must happen before the first publish.

The gaps come from the review notes kept while each part was built. Most were left because they fail safe or are small.
Not every entry was checked again at the last commit, so confirm one in the code before you work on it. "Unverified"
means nobody has tried it.

## Known gaps and deferred work

### First

- A folder named `.env/` (a common Python virtualenv name), or any other `.env.*` folder or dangling link, makes
  `giraffe check` exit 1 every time and blocks every save and reveal. It fails safe, but giraffe is hard to use in such
  a project.
- `src/core/schema-edit.ts` is over 1,600 lines and does five jobs: validate, classify, plan, keep state and
  orchestrate. Split it, with no change in behaviour, as its own reviewed piece of work.
- After an approved change is written but cannot be recorded (`LOG_FAILED`), the browser route does not run its approval
  callback. The MCP server then keeps treating the key as secret until it restarts, which fails safe. After a rename,
  the mark does not move to the new name. If the schema already calls the renamed key not secret, a value under 8
  characters is shown, and so is any value entered or rotated later, whatever its length. Smallest fix: catch
  `LOG_FAILED` in `src/ui/routes/changes.ts`, call the approval callback when the change kind is `rename`, then rethrow.
- `package.json` has no `private` flag and no prepublish check, so nothing stops an early `npm publish`.

- Release safety (found in the final re-review): merging the Changesets version pull request reaches `npm publish` in
  `.github/workflows/release.yml`. Today that should fail (no npm token, trusted publishing not set up, the name
  `giraffe` is taken), but this was reasoned, not tested. Add a guard before the first push to `main`: for example
  `if: needs.version.outputs.has-changesets == 'false' && vars.NPM_PUBLISH_ENABLED == 'true'` on the publish job, and a
  checklist line to set that variable. Setting `"private": true` also blocks a manual publish, but then
  `.changeset/config.json` needs `"privatePackages": { "version": true, "tag": false }` or versioning stops too.
- An approval that landed but could not be logged drops the pending entry while the log's last line for that id still
  says `pending`, so `list_env` keeps reporting `pending_user_approval` and the change cannot be undone from giraffe.
- The `LOG_FAILED` copy (`src/ui/copy.ts`) says the change "may have been made" even for a reject or a stale approval,
  where it was discarded. Suggested wording: "The change log couldn't be written. Check your schema to see whether the
  change was made."
- An unreadable `.giraffe/changes.jsonl` now blocks value saves with the "changed nothing" text. It fails safe and
  "changed nothing" is true, but the reason is wrong. Suggested wording: "giraffe can't use its state folder (.giraffe):
  something in it is not a plain file or can't be read. Nothing was changed."
- `docs/threat-model.md` (lines 27 and 126-128) says symlinks and odd names are refused for "writes". Value saves refuse
  them, but an approved key rename or its undo goes through `resolveAllowedPath` and edits the linked file. Say "value
  saves" and mention renames.
- A tracked `.claude/settings.local.json` makes plain `giraffe init` exit 1 (`src/cli/init.ts`), even when the user
  never turns the sandbox on, and the advice says the file "stays on disk", which is true only locally: teammates who
  pull that commit lose their copy.
- `src/agent/limits.ts:22` says the MCP server "never returns a whole secret value"; scope it to "for a secret key"
  (a non-secret URL that contains a 7-character password is shown in full).
- `README.md` and `docs/threat-model.md` say `npipe://` in general; the code accepts only `npipe:////./pipe/<name>`.

### Core: schema, values and files

Reading and listing:

- `giraffe check` reports `NODE_ENV`, `PATH`, `HOME` and similar names as undeclared when code uses them, and exits 1.
- The code scanner walks some build folders (`venv`, `env`, `build`, `out`, `target`, `vendor`, `.turbo`, `.svelte-kit`,
  `.nuxt`), ignores `.gitignore`, has no file cap, and says nothing about folders it cannot read or that are more than
  40 levels deep.
- `.env.example` staleness compares key names only. A changed description or `@example` reads as up to date.
- giraffe ignores `@import` everywhere: listing, `check`, and the check for secrets inside other values.
- Other varlock features giraffe does not model and does not mention: `@envFlag`, environment names that differ only in
  case, `@currentEnv` in the header of `.env`, and the `loadPath` setting in `package.json`.
- The list of root decorators used to spot typos in the schema header was not taken from varlock's own list. It has
  names varlock lacks and misses some it has, so a plugin's or a newer root decorator could be reported by mistake.
- Header typos in value files are not reported. The count of hidden unknown decorators counts a key once per file.
- An unknown decorator in a value file is printed when it is one or two letters from a built-in name (`@tg`). A very
  short secret pasted there could be shown. Consider a minimum length.
- Undeclared key names that look like tokens are hidden even when they are legitimate (long names with mixed case and
  digits). In a file that cannot be parsed, `D=""` and `D= # comment` are reported as set.
- `.env.swp`, `.env.bak`, `.env.sample` and `.env.template` count as value files. The last two can cause many schema
  changes to be held for approval.
- `findProject` walks up to the filesystem root, so a stray `.env.schema` in your home folder captures every project
  below it that has none.
- A value file that is a hard link to a file outside the project is read, and saving to a hard-linked value file breaks
  the link and leaves the old value under the other name.
- A symlinked value file inside the project is read for listings, but `check_env` does not say so.
- A git folder under another name inside the project (`--separate-git-dir`) is not covered by the rule that refuses
  paths under `.git`.
- Values are read several times per listing, and all value files are scanned twice per MCP call. Twenty large files took
  about 1.3 seconds.
- Internal listing entries are built by removing fields from schema items. An allowlist would be safer when a field is
  added.
- `inferFromPrefix` and an item-level `@defaultSensitive` are ignored when deciding what is secret. The key then stays
  secret by default.
- `@sensitive=false` still counts when the same item also has a decorator giraffe does not know. `simple-object(...)`
  types with arguments do not parse.
- The lists of decorators and types giraffe trusts match varlock 1.26.0 and parser 0.6.4. The README claims support for
  later 1.x versions, so check the lists again for each one.
- When the current environment is unknown, giraffe cannot tell that an environment-specific file overrides a value.
- giraffe leaves `.env.example` out of its scans, but varlock would load it for an environment named `example`.
- The protections against swapping a file for a link while it is read were checked with tests that force the timing, by
  reading, and with one probe by their author. Nobody else has tested them at run time. They do not cover a swapped
  parent folder, and Windows uses a weaker check.
- The helpers `redact`, `redactError` and `createRedactor` in `src/core/mask.ts` have no callers. Remove them or decide
  on a use. If they are used: the streaming one holds unlimited text and is slow on long overlapping runs, and errors
  lose their subclass.
- `check` decides its exit code by comparing its own printed text, and reads value files twice.

Writing:

- Every written file gets mode 0600, including the committed `.env.schema`, `.gitignore` and Claude Code settings.
- `..env.<random>.tmp` files can stay behind with secrets after a crash, and `.changes.jsonl.<random>.tmp` files are
  never cleaned up either.
- There is no fallback for filesystems without hard links (FAT), so creating a file there fails.
- When the folder cannot be opened for a durability sync, giraffe skips the sync without saying so.
- A lone carriage return is not treated as a line ending, and backslash escapes inside `"""` are not modelled.
- Renaming a multi-line value reports a wider changed range than needed, which makes the safety check on it weaker. That
  check also compares only parsed items, not blank lines, dividers or commented-out keys.
- A rename resolves a value file that is a symlink inside the project and edits the file it points to.
- Any non-ASCII `.env*` file name blocks every write and reveal, and so does a `.env.d/` folder.
- If closing or removing a temp file fails, that error can hide the first one.

Schema changes, the log and approvals:

- The change log keeps every entry, snapshots are never deleted, and each new entry rewrites the whole log.
- `.giraffe/lock` blocks the process for up to 1.5 seconds, a holder that takes more than 30 seconds loses it, and two
  processes can race to take over a stale lock. Anyone who can write `.giraffe/` can delete it: it is not a boundary.
- Snapshots are deleted even when a write could not be restored, which loses a recovery copy.
- A held change that can never be applied is dropped as stale when you approve it.
- An older giraffe running next to a newer one could lose log lines.
- The agent can learn one bit from the change log (whether an approved change applied), and by removing a declared key
  and adding another it can learn whether some value file refers to a name. Both were judged small.
- Setting a key to sensitive can make varlock refuse to load a numeric or boolean value. giraffe does not warn.
- After you approve making a key non-secret, a secret that a shell moved to that key is released with it. Fixing this
  needs tracking of where each secret came from.
- If `.giraffe` is replaced by a link to a folder between a check and a write, giraffe may not notice. The file names it
  writes are fixed, so this never reaches a value file.
- Emoji with a variation selector are refused in descriptions.
- Duplicated code to merge: the key-name pattern, line splitting and end-of-line detection, BOM detection, the
  duplicate-key message, and the two functions that decide where a file may be created.
- Constraints and set-sensitive are still allowed on composite types with numeric elements, and on very short values in
  the schema. `VARLOCK_*` references hold more changes than needed, and names inside a single-quoted `exec('...')` are
  not seen.
- The log can say `LOG_FAILED` when the entry was written but the folder sync failed. On Windows, replacing a log that
  another program has open may fail.
- Unapplied environment files make giraffe hold all renames and several other changes, which is broad.

`.env.example`:

- A `.env.example` that starts with a BOM needs `--force`. A hand edit below giraffe's header line is overwritten.
- Bidirectional control characters in a description from your own schema are copied into the comments.
- A plugin type marked `@sensitive=false` still gets its `@example` written out.

Messages:

- An atomic save by your editor while giraffe reads the schema can be reported as "is a link". So can a file named
  `.Env.Schema`. Both need their own text.
- An unreadable change log is reported as "not a plain folder of plain files", and it now also blocks saving values.
- "It was not applied" is also shown for a refused undo or reject. Some counts say "1 secret values".

### Browser page, `giraffe ui` and `giraffe set`

- A stored secret cannot be cleared from the page.
- Text you typed is dropped without a warning if a key's sensitivity changes while the page is open.
- The page does not mark, row by row, a requested value that Claude will see in full.
- Approving "not secret" for a key that already has a value does not say that Claude will then see that value. Some
  constraint changes show only the new line, not the old one.
- An unknown kind of change can still show an Approve button.
- The form can wait up to 5 seconds when git is slow, and so can the reply after a save.
- A revealed value hides after a fixed 30 seconds. If a reveal is refused, the row stays in its shown state.
- Accessibility: several Show and Save anyway buttons share one name, and repeated status text is not announced again.
- Enter during text composition in Safari may save. Autofill and input methods can drop line breaks.
- An error in one row does not stop the others from being saved. A row's error is checked again only when you type.
- Some messages are off: "check your files" for errors that are not about files, a size limit that ignores the request
  wrapper, and a hint about tabs that the page does accept.
- After the page stops, its session token stays in memory, and the used launch address stays in browser history.
- The browser opener and git are found through `PATH`, not by absolute path.
- Session times use the wall clock, so setting it back extends them.
- Five wrong launch attempts from another web page cancel the launch code. That only stops the page from opening.
- Listing changes reads every snapshot on each request.
- `giraffe set`: Ctrl-C at the yes/no question exits 1, not 130; a line typed more than 150 ms after the value can reach
  the shell; a byte-order mark counts as a space in the yes/no answer; link and odd-name refusals come only after you
  typed the value; when another file overrides the saved value, the `.gitignore` and durability notes are not shown.
- The size limit for a value cannot be reached over HTTP, because the request limit is met first.
- The page asks git again on every state request when git fails. A new `.gitignore` can take 5 seconds to show.
- The launch page can stay in the temp folder for about 65 seconds. Request and connection errors have small gaps: a
  `100 Continue` is sent before the declared length is checked.
- `.ENV` and similar names are called environment-specific in some places and unusually named in others.

### MCP server

- giraffe uses the SDK's low-level `Server`, which is marked deprecated, because the newer class passes on raw error
  text. Look at this again for SDK v2. Protocol-level errors from the SDK are not giraffe's fixed text.
- There is no total limit on tabs opened by `request_value`, only 10 seconds between them. Opening many can push out
  your own page session.
- The code scan in `check_env` and `describe_env` blocks the process on a very large project.
- A client's own timeout can cut a long `await_value` short, and a browser save waking `await_value` was not run end to
  end.
- A description edit on a key that is not secret is held for approval, although the design calls it safe.
- Shortly after hundreds of quick `list_env` calls the process used 155 to 210 MB. The live heap stayed flat, so this
  looks like delayed garbage collection.
- `timeoutSeconds: null` is treated as the default instead of being refused.
- If a shell declares a key not secret and you then type a secret for it, the agent sees the whole value.

### Init and the Claude Code setup

- `.gitignore` is written after the user's local settings file. If that last write fails, the file stays unignored, and
  a second run does not repair it.
- `giraffe init --verify` does not check that the browser launch folder still exists. On Linux its sandbox entry has no
  effect without it.
- A settings file you track in git on purpose makes `giraffe init --verify` exit 1.
- The settings name value files literally, so a name such as `.env.production` ends up in a committed file.
- Verify does not read the main checkout's local file from a linked worktree, does not look at `allowRead`, does not
  warn about your own rules that hide `.env.schema` or `.env.example`, treats a non-boolean `filesystem.disabled` as
  sandbox on, and does not name your user settings file when that is what it could not read.
- Your own `~/.claude/settings.json` is not protected from the agent. This was a decision: such a rule would block
  legitimate requests.
- `Edit(./.giraffe/**)` is not written, so notebook edits to other files there are not denied.
- The `Edit(!.env.example)` exception is not documented by Claude Code, and can reopen a nested `.env.example` that you
  denied.
- A repository path with `*`, `?`, `[` or `\` in it may not match its own rule, while verify still says it is present.
- `init` prints "Written." when durability could not be confirmed, does nothing without saying so when `--sandbox` finds
  existing keys, prints some paths without cleaning control characters, can print the worktree note several times, and
  gives a wrong reason for a settings file over 2 MB.
- Git older than 2.13 can report a nested project as a linked worktree. The result is "unverified", never "configured".
- If a later file is refused after the shared files were written, `init` prints only the error. It does not say what was
  already written.
- A project path reached through a symlink could be taken for a linked worktree. The current caller always passes the
  real path.
- On macOS the sandbox entry `./.env.*` also stops sandboxed commands from writing `.env.example`.
- Claude Code's docs disagree about which settings files may hold sandbox settings. giraffe has not checked this.

### Docker and varlock parity

- `giraffe check --docker` exits 0 with no problems when nothing could be compared.
- One `export` line gives one docker error per key instead of one note. A sensitive key can be counted twice.
- A value of `undefined` is labelled as computed and is not compared.
- The `PATH` passed to docker and varlock can keep relative entries, so a program in the project folder could be run.
- For varlock, `HOME`, `PATH` and `DOCKER_*` keys do not get a note that the environment shadows them.
- The note about handing values to docker is printed before docker accepts the file.
- `giraffe check --docker --help` works only when `--help` is the only argument.
- The endpoint pin was checked on macOS with docker 29.8.2. A Windows named pipe was never tried.
- The quoting rules come from one version of docker and compose. Retest them when either changes.

### Repository, tests and CI

- `.github/workflows/release.yml` runs `npm ci` and `npm test` in the job that holds `id-token: write` (see the
  checklist).
- `biome.jsonc` turns off some rules for the whole repository; limit them to the files that need it.
- The policy tests miss `docker compose pull`, `docker buildx` and a `docker run` without `--pull never`, and check only
  that some cache-saving step is guarded, not each one.
- Running the whole test suite needs Node 22.18 or newer, although the package supports 22. CONTRIBUTING.md does not say.
- The real docker tests can fail, not skip, where docker points at a remote endpoint.
- Some test helpers use the machine's own git configuration, and one test touches the real browser launch folder.
- Missing or weak tests: temp-name retries; file mode when the target exists; the no-hard-link and git-timeout paths;
  array and object forms of undeclared references; `.env.<name>` files in decorator checks; focus after Enter; a git
  that prints unexpected flags; a `DOCKER_HOST` check. A few assertions can never fail.
  `test/core/atomic-write.test.ts:17` resets its hook in the wrong place.
- `bench/compare.ts` can say that no metric is slower when it skipped some. A comment in `bench/generate-fixtures.ts`
  about `--out` is wrong. `list_env` is close to its budget (16.8 ms of 20 ms), which the benchmark notes do not say.
- The budget limits are loose, up to about 12 times the measured time. The CI comparison is what should catch a slowdown.
- CodeQL and dependency review need repository features turned on. The checksum of the gitleaks download in `ci.yml` was
  not checked against its publisher.
- The full suite ran once on Linux, before the last changes. Tests added since then ran only on macOS.

### Missing documentation

- `@example` is plain text. It goes to `.env.example` and to the agent, so never put a real value there.
- Renaming a key to a `NEXT_PUBLIC_`, `VITE_` or `EXPO_PUBLIC_` name can put its value in a browser bundle.
- giraffe ignores `@import`.
- An agent that controls your browser can use the open giraffe page. The terminal check in `giraffe set` does not prove
  that a person is typing. A program running as you can read the launch page before the browser does.
- With secret-by-default, many ordinary keys such as `LOG_LEVEL` are not validated until they are marked non-secret.
- A comment such as `# @sensitive=false` directly above a commented-out key applies to the next real key when no blank
  line separates them. This is how varlock's parser reads it.
- `docs/threat-model.md` says some things twice (worktrees and docker).

## Not delivered from the v0.1 spec

These are in the [design](superpowers/specs/2026-12-21-env-manager-design.md) but were not built:

- **Docker files in the drift report.** `giraffe check` compares the schema, value files, code and `.env.example`. It
  reads neither Dockerfiles nor compose files.
- **`RUN --mount=type=secret` snippets.** giraffe does not write them.
- **`describe_env` saying which environments need a key.** It does not.
- **Type validation while you type.** The page checks only line breaks, NUL, broken Unicode and size as you type. A type
  mismatch shows after saving.
- **Redaction in a logging layer.** There is no logging layer. Errors are fixed text, and the MCP server withholds a
  field that contains a known secret of 8 characters or more.
- **A warning for secrets under 12 characters.** giraffe warns under 16. Do not lower it to 12: `check_env` would then
  tell the agent more exactly how long a secret is.

## Before the first publish

- [ ] Replace `OWNER` in every file that contains it: `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `README.md`, `SECURITY.md`,
      `SUPPORT.md`, `package.json`, `.github/ISSUE_TEMPLATE/config.yml` and
      `docs/superpowers/specs/2026-12-21-env-manager-design.md`. Find them again with
      `grep -rl OWNER . --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.superpowers` (it also lists this
      file, and `dist/` if it is built).
- [ ] Choose the npm name (`giraffe` is taken) and update `package.json`, the docs and the tests that mention it.
- [ ] Enable GitHub private vulnerability reporting. SECURITY.md depends on it.
- [ ] Set up npm trusted publishing for the repository and `release.yml`.
- [ ] Turn on branch protection for `main`.
- [ ] Move `npm ci` and `npm test` out of the release job that holds `id-token: write`.
- [ ] Before anything is pushed to `main`, finish the items above. A push to `main` starts `release.yml`, whose publish job
      runs `npm publish` when no changesets are pending. It can be a real publish once trusted publishing is set up.
- [ ] Turn on the repository features CodeQL and dependency review need.
- [ ] Run every workflow once and fix what breaks. None has ever run, including the inputs and outputs of the actions they
      use. Expect Windows to fail first. The real-terminal tests have not run on Linux.
- [ ] Decide what to do with `.gitleaksignore` if history is rewritten. Its fingerprints contain commit SHAs, so a squash
      merge or a rebase makes them stale and the gitleaks job fails. The alternative is a `.gitleaks.toml` allowlist
      limited to `test/**`.
- [ ] Test against a real varlock 1.26: the default for `@sensitive`, the value-file load order, duplicate keys, the JSON
      output, and that both read the same files the same way.
- [ ] Tell the varlock maintainers about giraffe before announcing it.
- [ ] Run `giraffe ui` in your real browser (Zen), type a made-up value and save it. Confirm that no save-password prompt
      appears and that the right tab opened. A person has to do this: browser automation cannot see that prompt. If it
      appears, use the text-input design described in the threat model.
- [ ] Run real Claude Code sessions with the configuration `giraffe init` writes: in a normal checkout, a linked worktree
      and the desktop app, with the sandbox on and off.
- [ ] Check that `NOTICE`, `LICENSE` and the `files` list in `package.json` still agree with what `npm pack` contains.
