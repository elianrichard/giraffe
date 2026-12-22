#!/usr/bin/env node
import { registerCommand, run, type Command } from './index.js';

// Every command is loaded on first use, so one command never loads (or statically reaches) another's modules:
// `giraffe mcp` must not pull in src/ui at startup, and `giraffe --version` loads nothing heavy.
const lazy =
  <K extends string>(load: () => Promise<Record<K, Command>>, name: K): Command =>
  async (args, io) =>
    (await load())[name](args, io);

registerCommand('check', lazy(() => import('./check.js'), 'checkCommand'));
registerCommand('init', lazy(() => import('./init.js'), 'initCommand'));
registerCommand('example', lazy(() => import('./example.js'), 'exampleCommand'));
registerCommand('mcp', lazy(() => import('./mcp.js'), 'mcpCommand'));
registerCommand('set', lazy(() => import('./set.js'), 'setCommand'));
registerCommand('ui', lazy(() => import('./ui.js'), 'uiCommand'));

process.exitCode = await run(process.argv.slice(2), {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
});
