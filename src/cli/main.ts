#!/usr/bin/env node
import { checkCommand } from './check.js';
import { registerCommand, run } from './index.js';

registerCommand('check', checkCommand);

process.exitCode = await run(process.argv.slice(2), {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
});
