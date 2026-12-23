// In-process paths, through `npx vitest bench --run`: `list_env` with 500 variables (MCP client and server linked in
// memory) and a form save (a real HTTP POST to the UI server on 127.0.0.1, writing the value file each time).
// With GIRAFFE_BENCH_OUT set, the raw samples (milliseconds) are also written there as JSON for bench/run.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { findProject } from "../src/core/project.js";
import { createGiraffeMcp } from "../src/mcp/server.js";
import { boot, closeAll } from "../test/ui/harness.js";
import { generateRepo, KEY_COUNT, keyName } from "./generate-fixtures.js";

let scratch: string;
let root: string;
const samples: Record<string, number[]> = {};
const OPTIONS = { retainSamples: true, iterations: 100, time: 1000 };

beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-bench-")));
  root = path.join(scratch, "project");
  generateRepo(root, 1);
});

afterAll(async () => {
  await closeAll();
  fs.rmSync(scratch, { recursive: true, force: true });
  if (process.env.GIRAFFE_BENCH_OUT) fs.writeFileSync(process.env.GIRAFFE_BENCH_OUT, JSON.stringify(samples));
});

test("list_env, 500 variables", async ({ bench }) => {
  const mcp = createGiraffeMcp(root);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "bench", version: "0.0.0" });
  await mcp.server.connect(serverSide);
  await client.connect(clientSide);
  const call = async () => (await client.callTool({ name: "list_env", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
  const first = await call();
  expect((JSON.parse(first.content[0]!.text) as { keys: unknown[] }).keys).toHaveLength(KEY_COUNT);
  const r = await bench("list_env", async () => {
    if ((await call()).isError) throw new Error("list_env failed");
  }).run(OPTIONS);
  samples.listEnv = [...r.latency.samples!];
  await client.close();
  await mcp.close();
}, 60_000);

test("form save", async ({ bench }) => {
  const f = await boot({ project: findProject(root), launchDir: scratch });
  const token = await f.login();
  let n = 0;
  const r = await bench("form save", async () => {
    // a new value every time, so every save really rewrites the file
    const res = await f.post("/api/value", { key: keyName(n % KEY_COUNT), value: `fake-placeholder-save-${n++}` }, { "X-Giraffe-Token": token });
    if (res.status !== 200 || !(JSON.parse(res.body) as { saved: boolean }).saved) throw new Error("save failed");
  }).run(OPTIONS);
  expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toContain(`fake-placeholder-save-${n - 1}\n`);
  samples.formSave = [...r.latency.samples!];
}, 60_000);
