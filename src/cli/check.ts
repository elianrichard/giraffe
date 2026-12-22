import { LIMITS_STATEMENT } from '../agent/limits.js';
import { formatCheck, hasProblems, runCheck, type ParityFeed } from '../core/check.js';
import { NoSchemaError, findProject } from '../core/project.js';
import type { Command, Io } from './index.js';

const USAGE = 'Usage: giraffe check [--docker [--file <value file>] [--image <local image>] [--varlock]]';
/** Printed before varlock runs (fix round 1, I3), and in --help. Fixed text. */
export const VARLOCK_DISCLOSURE =
  "varlock check: varlock executes the project's schema functions (exec(), plugins) and may contact secret backends; giraffe cannot verify this behaviour.";
const HELP = [
  USAGE,
  '',
  '  --docker         also check how docker compose and docker run read one value file (statuses only, never values)',
  '  --file <name>    the value file to check (default .env)',
  "  --image <image>  a LOCAL image with an env command for docker run; never pulled. docker run hands the file's values",
  '                   to the local docker daemon (a remote endpoint is refused; a daemon in debug mode may log them)',
  '  --varlock        also run `varlock load` (off by default).',
  `                   ${VARLOCK_DISCLOSURE}`,
].join('\n');

interface CheckArgs {
  docker: boolean;
  varlock: boolean;
  file: string;
  image?: string;
}

function parseArgs(args: string[]): CheckArgs | null {
  const out: CheckArgs = { docker: false, varlock: false, file: '.env' };
  let fileGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--docker' && !out.docker) out.docker = true;
    else if (a === '--varlock' && !out.varlock) out.varlock = true;
    else if ((a === '--file' || a === '--image') && i + 1 < args.length) {
      const v = args[++i]!;
      if (a === '--file') {
        if (fileGiven) return null;
        fileGiven = true;
        out.file = v;
      } else {
        if (out.image !== undefined) return null;
        out.image = v;
      }
    } else return null;
  }
  if (!out.docker && (fileGiven || out.image !== undefined || out.varlock)) return null;
  return out;
}

/**
 * `giraffe check`: exit 0 when nothing is wrong, 1 on any problem or when a check could not be completed, 2 on bad arguments.
 * `--docker` (Task 16, CLI only) also runs the value-blind docker parity of one value file (default `.env`): docker
 * compose and, with `--image <local image>`, docker run (local daemon only); `--varlock` opts in to varlock, after the
 * disclosure is printed. docker-parity is loaded only then, with import().
 */
export async function runCheckCommand(cwd: string, args: string[], io: Io): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    io.out(HELP);
    return 0;
  }
  const parsed = parseArgs(args);
  if (parsed === null) {
    io.err(USAGE);
    return 2;
  }
  try {
    const project = findProject(cwd);
    let parity: ParityFeed | undefined;
    if (parsed.docker) {
      const { ParityRefusedError, runParityReport } = await import('../core/docker-parity.js');
      if (parsed.varlock) io.out(VARLOCK_DISCLOSURE); // before varlock runs
      try {
        parity = runParityReport(project, parsed.file, { image: parsed.image, varlock: parsed.varlock });
      } catch (e) {
        // ParityRefusedError carries fixed text only; anything else gets fixed text too.
        io.err(`giraffe check --docker: ${e instanceof ParityRefusedError ? e.message : 'cannot run parity checks (unexpected error)'}`);
        return 1;
      }
    }
    const report = runCheck(project, parity ? { parity } : {});
    io.out(`${formatCheck(report)}\n\n${LIMITS_STATEMENT}`);
    return hasProblems(report) ? 1 : 0;
  } catch (e) {
    // Fixed text unless the error is the known "no schema" condition: an error message must never carry file content.
    io.err(e instanceof NoSchemaError ? e.message : 'giraffe check: cannot verify (unexpected error)');
    return 1;
  }
}

export const checkCommand: Command = (args, io) => runCheckCommand(process.cwd(), args, io);
