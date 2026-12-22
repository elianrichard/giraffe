import { readFileSync } from 'node:fs';

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

export type Command = (args: string[], io: Io) => Promise<number>;

const commands = new Map<string, Command>();

export function registerCommand(name: string, cmd: Command): void {
  commands.set(name, cmd);
}

function readVersion(): string {
  // Resolves to the package root from both src/cli and dist/cli.
  const pkgUrl = new URL('../../package.json', import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version: string };
  return pkg.version;
}

/** First line of `giraffe --help`. */
export const ABOUT = 'giraffe: env files for humans and AI agents. An unofficial companion to varlock; not part of the varlock project.';

function usage(unknown: string | undefined): string {
  const lines: string[] = [];
  if (unknown !== undefined) lines.push(`giraffe: unknown command '${unknown}'`, '');
  else lines.push(ABOUT, '');
  lines.push('Usage: giraffe <command> [args]', '', 'Commands:');
  for (const name of [...commands.keys()].sort()) lines.push(`  ${name}`);
  lines.push('', 'Options:', '  --help     print this help', '  --version  print the version');
  return lines.join('\n');
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [name, ...args] = argv;
  if (name === '--version') {
    io.out(readVersion());
    return 0;
  }
  if (name === '--help' || name === '-h') {
    io.out(usage(undefined));
    return 0;
  }
  const cmd = name === undefined ? undefined : commands.get(name);
  if (cmd === undefined) {
    io.err(usage(name));
    return 2;
  }
  return cmd(args, io);
}
