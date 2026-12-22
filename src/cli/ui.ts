import { NoSchemaError, findProject, type Project } from '../core/project.js';
import * as copy from '../ui/copy.js';
import { startUi, type UiDeps, type UiHandle } from '../ui/server.js';
import type { Command, Io } from './index.js';

type Signal = 'SIGINT' | 'SIGTERM';

/** Injectable for tests. Defaults: the real server and process signal handlers. */
export interface UiCommandDeps {
  start: (project: Project, deps: UiDeps) => Promise<UiHandle>;
  onSignal: (sig: Signal, fn: () => void) => void;
  offSignal: (sig: Signal, fn: () => void) => void;
}

const defaults: UiCommandDeps = {
  start: startUi,
  onSignal: (sig, fn) => void process.on(sig, fn),
  offSignal: (sig, fn) => void process.off(sig, fn),
};

/**
 * `giraffe ui`: start the local UI, open the browser (open() FIRST, so the launch page exists before anything is
 * printed), then print the tokenized URL only when stdout is a TTY (printableUrl() is null otherwise, and a fixed line
 * with no URL is printed). Runs until the server shuts itself down when idle, or SIGINT/SIGTERM closes it. Exit 0.
 */
export async function runUiCommand(cwd: string, args: string[], io: Io, deps: UiCommandDeps = defaults): Promise<number> {
  if (args.length > 0) {
    io.err('Usage: giraffe ui');
    return 2;
  }
  let project: Project;
  try {
    project = findProject(cwd);
  } catch (e) {
    io.err(e instanceof NoSchemaError ? e.message : 'giraffe ui: could not start (unexpected error)');
    return 1;
  }
  let stopped!: () => void;
  const finished = new Promise<void>((resolve) => (stopped = resolve));
  let handle: UiHandle;
  try {
    handle = await deps.start(project, { onClose: () => stopped() });
  } catch {
    io.err('giraffe ui: could not start the local server.');
    return 1;
  }
  const stop = () => void handle.close();
  deps.onSignal('SIGINT', stop);
  deps.onSignal('SIGTERM', stop);
  const opened = handle.open();
  const url = handle.printableUrl();
  if (!opened) {
    io.err(copy.LAUNCH_FAILED);
    if (url === null) {
      // no terminal to print the URL on: nobody can reach this server, so stop it
      deps.offSignal('SIGINT', stop);
      deps.offSignal('SIGTERM', stop);
      await handle.close();
      return 1;
    }
    io.out(`giraffe ui is running. Visit:\n${url}`);
  } else {
    io.out(url === null ? 'giraffe ui is running. Check your browser.' : `giraffe ui is running. If your browser did not open, visit:\n${url}`);
  }
  await finished;
  deps.offSignal('SIGINT', stop);
  deps.offSignal('SIGTERM', stop);
  await handle.close();
  return 0;
}

export const uiCommand: Command = (args, io) => runUiCommand(process.cwd(), args, io);
