// What giraffe's Claude Code setup does NOT do. A leaf module with no imports: `giraffe check` and `giraffe init` print
// it, and nothing in the MCP entry's import graph may reach src/agent/claude-setup.ts through it.
//
// Every claim below is from the Claude Code docs (code.claude.com/docs, re-checked 2026-12-22) or is stated there as
// not documented. Task 17 reuses LIMITS_DETAILS in the README and docs/threat-model.md.

/** Printed by `giraffe init` (its last line) and `giraffe check`. Exact text from the Task 15 brief. */
export const LIMITS_STATEMENT =
  "Claude can still read .env with a shell command or a script if your sandbox allows it. A Read deny rule and sandbox settings narrow this; they are not a security boundary. Run `giraffe init --verify` to see what is in place.";

/** The honest limits of the generated setup, printed by `giraffe init --verify`. Plain language, one point each. */
export const LIMITS_DETAILS: readonly string[] = Object.freeze([
  "Claude Code reads .claude/settings.json from the folder you start it in, and `./` rules are relative to that folder. Start Claude Code in this project's root (the folder with .env.schema), or none of these rules apply. Claude Code may keep .claude/settings.local.json at the git repository root; giraffe reads the one in this project's root.",
  "Read and Edit deny rules cover Claude's own file tools. In shell commands they cover only redirections and the file commands Claude Code recognises (cat, head, tail, sed, tee). A command that reads files without naming them (grep -r) or a script (Python, Node) that opens files itself is not covered unless the sandbox is on.",
  "Sandbox settings apply only while the Claude Code sandbox is on (macOS, Linux and WSL2 only). With it on, Claude Code also applies the Read and Edit deny rules to sandboxed commands and the programs they start. giraffe can see what your settings files say, not whether the sandbox is actually running: check /sandbox or /status in Claude Code.",
  "Commands can still run outside the sandbox: a retry outside the sandbox (unless strict mode, sandbox.allowUnsandboxedCommands set to false, is on), commands you exclude, and commands you type after `!`. Claude Code's docs say Bash sandboxing is not a security boundary.",
  "On Linux and WSL2 a sandbox entry for a path that does not exist yet has no effect, and only a trailing /** wildcard works in write entries, so a value file created later (a new .env.<name>) is not covered until you re-run `giraffe init`, and the .giraffe/ entries do nothing until that folder exists (restart Claude Code after it is created). On macOS the `./.env.*` write entry is a wildcard (it also stops sandboxed commands from writing .env.example); whether it covers files created later is not documented.",
  "Claude Code's docs do not say whether rule paths match case-sensitively. On macOS (APFS) and Windows, a different spelling such as .ENV.LOCAL, or a Unicode look-alike such as .env.ſtaging, can open the real .env.local or .env.staging, and a rule that names the exact spelling may not cover it. The same applies to .env.schema and .giraffe/.",
  "giraffe also denies Claude's file tools edits to .claude/settings.json, .claude/settings.local.json and .mcp.json, which narrows what the agent's file tools can do to this setup. A shell command outside the sandbox can still edit these files; with the sandbox on, shell writes to them are denied. Edit them by hand, or run `giraffe init` from your terminal.",
  "Rules and sandbox entries match paths. A command that can write the project folder can move or link a value file to a name no rule lists and read it there; path rules only narrow this.",
  "Local MCP servers, including giraffe's own (`giraffe mcp`), and hooks run outside the sandbox with your access, so the sandbox does not restrict them. Claude Code's docs do not say whether Read and Edit deny rules apply to MCP server processes. giraffe's MCP server is trusted code that never returns stored values.",
  "The sandbox entry for giraffe's browser launch folder is an absolute path for this user on this machine; teammates who share .claude/settings.json need to run `giraffe init` themselves. Managed (organisation) settings can override all of this, and giraffe does not see them.",
]);
