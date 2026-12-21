import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { registerCommand, run } from '../../src/cli/index.js';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
  };
}

describe('cli', () => {
  it('prints version for --version', async () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    const { out, io } = capture();

    const code = await run(['--version'], io);

    expect(code).toBe(0);
    expect(out).toEqual([pkg.version]);
  });

  it('unknown command exits 2 and lists commands', async () => {
    registerCommand('fake', async () => 0);
    const { out, err, io } = capture();

    const code = await run(['bogus'], io);

    expect(code).toBe(2);
    expect(out).toEqual([]);
    const usage = err.join('\n');
    expect(usage).toContain('bogus');
    expect(usage).toContain('fake');
  });
});
