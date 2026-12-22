// `giraffe init [--yes] [--sandbox]` and `giraffe init --verify`: Claude Code setup for this project.
//
// Shows the proposed changes, asks before writing (--yes skips that prompt), and asks SEPARATELY before turning the
// sandbox on: only --sandbox or a second explicit yes does that, never --yes alone. Without a terminal and without
// --yes it refuses. Output is fixed text plus labelled file names; never a value. The last line is LIMITS_STATEMENT.
import { createInterface } from "node:readline/promises";
import {
  ClaudeSetupError,
  formatSetupStatus,
  planClaudeSetup,
  setupIncomplete,
  verifyClaudeSetup,
  WORKTREE_NOTE,
  type SetupEnv,
} from "../agent/claude-setup.js";
import { LIMITS_DETAILS, LIMITS_STATEMENT } from "../agent/limits.js";
import { NoSchemaError, findProject, type Project } from "../core/project.js";
import type { Command, Io } from "./index.js";

/** Where the yes/no answers come from. Injectable for tests. */
export interface InitTerminal {
  isTTY: boolean;
  /** One typed line, or null (end of input). */
  ask(prompt: string): Promise<string | null>;
}

const USAGE = "Usage: giraffe init [--yes] [--sandbox] | giraffe init --verify";
export const NOT_A_TERMINAL =
  "giraffe init: not running in a terminal, so it cannot ask before writing. Run `giraffe init --yes` to write the Claude Code setup (add --sandbox to also turn the sandbox on).";

const yes = (a: string | null) => a !== null && /^\s*y(es)?\s*$/i.test(a);

const processTerminal = (): InitTerminal => ({
  isTTY: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  ask: async (prompt) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    try {
      return await rl.question(prompt);
    } catch {
      return null;
    } finally {
      rl.close();
    }
  },
});

function verifyText(project: Project, env: SetupEnv | undefined): { text: string; bad: boolean } {
  const status = verifyClaudeSetup(project, env);
  return { text: formatSetupStatus(status), bad: setupIncomplete(status) };
}

export async function runInitCommand(cwd: string, args: string[], io: Io, term: InitTerminal = processTerminal(), env?: SetupEnv): Promise<number> {
  const flags = new Set(args);
  if (flags.size !== args.length || args.some((a) => !["--yes", "--sandbox", "--verify"].includes(a)) || (flags.has("--verify") && args.length > 1)) {
    io.err(USAGE);
    return 2;
  }
  let project: Project;
  try {
    project = findProject(cwd);
  } catch (e) {
    io.err(e instanceof NoSchemaError ? e.message : "giraffe init: could not find the project (unexpected error)");
    return 1;
  }

  if (flags.has("--verify")) {
    try {
      const v = verifyText(project, env);
      io.out([v.text, "", "What this setup does not do:", ...LIMITS_DETAILS.map((d) => `- ${d}`), "", LIMITS_STATEMENT].join("\n"));
      return v.bad ? 1 : 0;
    } catch {
      io.err("giraffe init --verify: could not check the setup (unexpected error)");
      return 1;
    }
  }

  const auto = flags.has("--yes");
  if (!auto && !term.isTTY) {
    io.err(NOT_A_TERMINAL);
    return 2;
  }
  try {
    const plan = planClaudeSetup(project, { env });
    if (plan.changed) {
      io.out(plan.diff);
      if (plan.sandboxProposal) io.out(`\n${plan.sandboxProposal}`);
      if (!auto && !yes(await term.ask("\nWrite these changes? [y/N] "))) {
        io.out(`Nothing was written.\n\n${LIMITS_STATEMENT}`);
        return 1;
      }
      plan.apply();
      io.out("Written.");
    } else {
      if (plan.diff) io.out(plan.diff);
      io.out("The Claude Code setup files already have every giraffe entry.");
      if (plan.sandboxProposal) io.out(`\n${plan.sandboxProposal}`);
    }

    if (plan.sandboxProposal) {
      let consent = flags.has("--sandbox");
      if (!consent && !auto && term.isTTY) consent = yes(await term.ask("\nTurn the Claude Code sandbox on for this project, with strict mode? [y/N] "));
      if (consent) {
        const sb = planClaudeSetup(findProject(project.root), { env, enableSandbox: true });
        if (sb.changed) {
          io.out(sb.diff);
          sb.apply();
          if (sb.worktree) io.out(WORKTREE_NOTE);
          io.out(
            "Sandbox settings written. Restart Claude Code so it picks them up (on Linux and WSL2 a sandbox path must exist when Claude Code starts, and bubblewrap and socat must be installed).",
          );
        }
      } else {
        io.out("The sandbox was not turned on. Run `giraffe init --sandbox`, or use /sandbox in Claude Code, to turn it on.");
      }
    }

    const v = verifyText(findProject(project.root), env);
    io.out(
      [
        "",
        v.text,
        "",
        "Next: start Claude Code in this project's root (the folder with .env.schema) and approve the giraffe MCP server when it asks (or run /mcp).",
        "Run `giraffe init` again whenever you add a value file.",
        ...((env?.platform ?? process.platform) === "linux"
          ? ["On Linux and WSL2, sandbox entries for files or folders that do not exist yet (a new .env.<name>, .giraffe/) have no effect: re-run `giraffe init` after adding a value file, and restart Claude Code once .giraffe/ exists."]
          : []),
        "",
        LIMITS_STATEMENT,
      ].join("\n"),
    );
    return v.bad ? 1 : 0;
  } catch (e) {
    io.err(e instanceof ClaudeSetupError || e instanceof NoSchemaError ? e.message : "giraffe init: could not write the setup (unexpected error)");
    return 1;
  }
}

export const initCommand: Command = (args, io) => runInitCommand(process.cwd(), args, io);
