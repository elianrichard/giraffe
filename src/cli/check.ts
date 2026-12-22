import { LIMITS_STATEMENT } from '../agent/limits.js';
import { formatCheck, hasProblems, runCheck } from '../core/check.js';
import { NoSchemaError, findProject } from '../core/project.js';
import type { Command, Io } from './index.js';

/** `giraffe check`: exit 0 when nothing is wrong, 1 on any problem or when a check could not be completed, 2 on bad arguments. */
export async function runCheckCommand(cwd: string, args: string[], io: Io): Promise<number> {
  if (args.length > 0) {
    io.err('Usage: giraffe check');
    return 2;
  }
  try {
    const report = runCheck(findProject(cwd));
    io.out(`${formatCheck(report)}\n\n${LIMITS_STATEMENT}`);
    return hasProblems(report) ? 1 : 0;
  } catch (e) {
    // Fixed text unless the error is the known "no schema" condition: an error message must never carry file content.
    io.err(e instanceof NoSchemaError ? e.message : 'giraffe check: cannot verify (unexpected error)');
    return 1;
  }
}

export const checkCommand: Command = (args, io) => runCheckCommand(process.cwd(), args, io);
