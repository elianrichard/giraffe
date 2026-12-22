// `giraffe mcp`: the secret-blind MCP server over stdio, for the agent (Claude Code) to launch.
//
// STDOUT CARRIES ONLY PROTOCOL. This command never prints to stdout itself, silences console.* (a stray console.log
// would corrupt the stream and could carry text), and never writes a path, a value or a stack to stderr: the only
// stderr lines are the fixed usage text and the fixed "no schema" text, before the server starts. An uncaught error
// ends the process silently.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NoSchemaError, findProject } from "../core/project.js";
import { createGiraffeMcp } from "../mcp/server.js";
import type { Command, Io } from "./index.js";

export interface McpCommandDeps {
  stdin: NodeJS.ReadableStream & { on(event: "end" | "close", fn: () => void): unknown };
  stdout: NodeJS.WritableStream;
}

/** Runs until stdin ends or the transport closes. Exit 0 then; 1 when there is no usable schema; 2 on bad arguments. */
export async function runMcpCommand(cwd: string, args: string[], io: Io, deps?: McpCommandDeps): Promise<number> {
  if (args.length > 0) {
    io.err("Usage: giraffe mcp");
    return 2;
  }
  let root: string;
  try {
    root = findProject(cwd).root;
  } catch (e) {
    io.err(e instanceof NoSchemaError ? e.message : "giraffe mcp: could not start."); // fixed text, never a path
    return 1;
  }
  const mcp = createGiraffeMcp(root);
  const stdin = deps?.stdin ?? process.stdin;
  const transport = deps ? new StdioServerTransport(deps.stdin as never, deps.stdout as never) : new StdioServerTransport();
  transport.onerror = () => {};
  const done = new Promise<void>((resolve) => {
    const inner = mcp.server.onclose;
    mcp.server.onclose = () => {
      inner?.();
      resolve();
    };
    const end = () => void transport.close().catch(() => {});
    stdin.on("end", end);
    stdin.on("close", end);
  });
  await mcp.server.connect(transport);
  await done;
  await mcp.close();
  return 0;
}

/** Process-wide hygiene for the stdio server: no console output, no default crash report (it prints paths). */
function quietProcess(): void {
  const silent = () => {};
  for (const m of ["log", "info", "debug", "warn", "error", "trace", "dir", "table"] as const) (console as unknown as Record<string, unknown>)[m] = silent;
  process.on("uncaughtException", () => process.exit(1));
  process.on("unhandledRejection", () => process.exit(1));
  process.stdout.on("error", () => process.exit(0)); // the client went away (EPIPE)
}

export const mcpCommand: Command = async (args, io) => {
  if (args.length === 0) quietProcess();
  const code = await runMcpCommand(process.cwd(), args, io);
  if (code === 0) process.exit(0); // timers or sockets of the in-process UI must not keep a finished server alive
  return code;
};
