#!/usr/bin/env node
import { checkCommand } from './check.js';
import { exampleCommand } from './example.js';
import { registerCommand, run } from './index.js';
import { setCommand } from './set.js';
import { uiCommand } from './ui.js';

registerCommand('check', checkCommand);
registerCommand('example', exampleCommand);
registerCommand('set', setCommand);
registerCommand('ui', uiCommand);

process.exitCode = await run(process.argv.slice(2), {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
});
