// giraffe's MCP server: the AI agent's ONLY interface to the project's env. Secret-blind by construction.
//
// THE RULE: only the human supplies values. No tool returns a whole secret, writes a value, or reads a value file for
// the model. For a sensitive value the model learns set / not set, and, at 20 or more code points, its exact length and
// last 4 characters (shorter: a length bucket). Never a prefix, a hash, a fingerprint or a validity verdict.
//
// HOW:
//  - Six tools, static descriptions and static input schemas. Arguments are validated here (never by a library whose
//    error text could echo input) and every refusal or failure is FIXED TEXT defined in this file (MCP_TEXT). A lower
//    layer's message, a UI or CLI copy string, a path or a file name never reaches the model.
//  - Results are built only from safe fields (masked EnvEntry fields, key names, counts, fixed text and labels), free
//    text is redacted before serialising, and every result passes toModelSafe (./safe.ts), which rejects it outright if
//    a registered secret is still inside.
//  - The project is re-read (projectAtRoot) on EVERY call: no Project snapshot is reused across calls.
//  - From schema-edit, only submitAiChange and readChangeLog are reachable; approval, rejection and undo are the
//    user's, in the browser. Holds and their outcomes are reported to the model collapsed (see aiChanges).
//  - The browser page (src/ui) and the code scanner (src/core/scan, via check) are loaded with dynamic import() on first
//    use, so the static import graph of the MCP entry holds neither (Task 18's budget; test/mcp/import-graph.test.ts).
//  - Nothing is ever written to stdout except protocol (the transport does that), and nothing is logged.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { gitignoreWarningsAsync, NoSchemaError, projectAtRoot, type Project } from "../core/project.js";
import { readChangeLog, SchemaChangeError, submitAiChange, type SchemaChange, type SchemaChangeCode } from "../core/schema-edit.js";
import { collectSecrets, isWithheldName, label, listEnvWithNotes, type EnvEntry } from "../core/status.js";
import { isUnsafeText } from "../core/text-safety.js";
import type { RequestStore, UiDeps, UiHandle } from "../ui/server.js";
import { makeSecretGuard, toModelSafe, UnsafeOutputError, Verbatim, type SecretGuard } from "./safe.js";

export { CHECK_MIN_CODE_POINTS, makeSecretGuard, toModelSafe, UnsafeOutputError, Verbatim, type SecretGuard } from "./safe.js";

export const TOOL_NAMES = ["list_env", "describe_env", "check_env", "propose_schema_change", "request_value", "await_value"] as const;
type ToolName = (typeof TOOL_NAMES)[number];

/** A browser tab opened this recently already shows the keys that were pending then: asking for them again opens nothing. */
export const OPEN_REUSE_MS = 60_000;
/** At most one open() per this interval; requests for new keys inside it are coalesced into ONE deferred open. */
export const OPEN_MIN_GAP_MS = 10_000;
export const DEFAULT_AWAIT_SECONDS = 600;
export const MAX_AWAIT_SECONDS = 3600;
const DEFAULT_POLL_MS = 1000;
const MAX_USED_IN = 50;
const MAX_CHANGES = 20;
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Every text the model can receive that is not built from data. Defined here, never borrowed from src/ui or src/cli. */
export const MCP_TEXT = {
  UNKNOWN_TOOL: "Unknown tool.",
  INVALID_ARGUMENTS: "The arguments are not valid for this tool. Check the tool's input schema.",
  UNKNOWN_KEY: "giraffe has no key by that name that can be used here. Call list_env to see the keys.",
  UNKNOWN_REQUEST: "Unknown or expired request. Call request_value again.",
  NO_PROJECT: "giraffe cannot find a usable .env.schema in this project right now. Ask the user to run `giraffe check` in a terminal.",
  FAILED: "giraffe could not complete this request. Ask the user to run `giraffe check` in a terminal.",
  UNSAFE_OUTPUT: "giraffe withheld this result because it could have contained a secret value. Ask the user to run `giraffe check` in a terminal.",
  BROWSER_UNAVAILABLE:
    "giraffe could not open the browser page. Ask the user to run `giraffe ui` in a terminal and enter the values there (or `giraffe set KEY`), then call await_value.",
  WITHHELD_TEXT: "(withheld: this line held characters giraffe does not show)",
  change: {
    INVALID_INPUT:
      "The schema change is malformed. Use one kind (add, remove, rename, set-description, set-sensitive, set-constraint) with exactly the fields that kind takes.",
    INVALID_TEXT:
      "The description is not allowed: no line breaks, control or invisible characters, no leading @ or whitespace, at most 500 characters.",
    INVALID_KEY: "The key name is not allowed: use letters, digits and _, not starting with a digit. Some token-like names are refused too.",
    INVALID_DECORATOR: "The decorator is not allowed: only @type (a varlock built-in type), @required and @example, each with a plain value.",
    KEY_EXISTS: "That key is already in the schema.",
    KEY_MISSING: "That key is not in the schema.",
    UNSUPPORTED: "giraffe cannot make this edit safely in the schema as it is written. Ask the user to edit .env.schema by hand.",
    TOO_MANY_PENDING: "Too many schema changes are waiting for the user's approval. Ask the user to review them in giraffe ui.",
    LOCKED: "Another giraffe process is changing the schema. Try again in a moment.",
    CONCURRENT: "The schema changed while giraffe was editing it. Nothing was changed; try again.",
  } as Readonly<Partial<Record<SchemaChangeCode, string>>>,
} as const;

// ---------------------------------------------------------------------------------------------------
// Tool definitions: static text only.

const NO_ARGS = { type: "object", properties: {}, additionalProperties: false } as const;
const str = (description: string) => ({ type: "string", description });
const changeKind = (kind: string, props: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties: { kind: { const: kind }, ...props },
  required: ["kind", ...required],
  additionalProperties: false,
});

const TOOLS = [
  {
    name: "list_env",
    description:
      "List every key in the project's .env.schema (and keys found only in value files) with its description, type, sensitivity, whether it is required, and whether it is set. Secret values are never returned: a sensitive value shows only that it is set, plus its length and last 4 characters when it has 20 or more characters (otherwise a length range). Non-sensitive values are shown in full. Also lists the status of schema changes you proposed.",
    inputSchema: NO_ARGS,
  },
  {
    name: "describe_env",
    description: "Describe one key: the same masked facts as list_env, plus the code files that read it.",
    inputSchema: { type: "object", properties: { key: str("The key name, as list_env shows it.") }, required: ["key"], additionalProperties: false },
  },
  {
    name: "check_env",
    description:
      "Report drift between the code, .env.schema, the value files and .env.example: missing required values, keys used in code but not declared, declared keys never used, invalid non-sensitive values, values Docker may parse differently, value files git does not ignore, and checks that could not be completed. Never includes a value.",
    inputSchema: NO_ARGS,
  },
  {
    name: "propose_schema_change",
    description:
      "Change the structure of .env.schema: add, remove or rename a key, or set its description, its sensitivity, or one constraint (@type, @required or @example). This never sets a value. A change that could expose a secret (for example marking a key non-sensitive, or adding a non-sensitive key) is held as pending_user_approval until the user approves it in giraffe's browser page; list_env shows its status later.",
    inputSchema: {
      type: "object",
      properties: {
        change: {
          description: "Exactly one change.",
          oneOf: [
            changeKind("add", { key: str("New key name."), description: str("One-line description."), sensitive: { type: "boolean" }, type: str("A varlock built-in type, e.g. url or port.") }, ["key", "description"]),
            changeKind("remove", { key: str("Key to remove.") }, ["key"]),
            changeKind("rename", { from: str("Current key name."), to: str("New key name.") }, ["from", "to"]),
            changeKind("set-description", { key: str("Key name."), description: str("One-line description.") }, ["key", "description"]),
            changeKind("set-sensitive", { key: str("Key name."), sensitive: { type: "boolean" } }, ["key", "sensitive"]),
            changeKind("set-constraint", { key: str("Key name."), decorator: str("One of @type=..., @required, @example=...") }, ["key", "decorator"]),
          ],
        },
      },
      required: ["change"],
      additionalProperties: false,
    },
  },
  {
    name: "request_value",
    description:
      "Ask the user to enter values for these keys. giraffe opens its local browser page for the user and returns a requestId; you never see the values or the page's address. Then call await_value with the requestId.",
    inputSchema: {
      type: "object",
      properties: { keys: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100, description: "Key names from list_env." } },
      required: ["keys"],
      additionalProperties: false,
    },
  },
  {
    name: "await_value",
    description:
      'Wait until the user has set every requested key, or until the timeout (default 600 seconds, at most 3600). Returns only "set" or "not set" for each key.',
    inputSchema: {
      type: "object",
      properties: {
        requestId: str("The requestId from request_value."),
        timeoutSeconds: { type: "number", minimum: 0, maximum: MAX_AWAIT_SECONDS, description: "Seconds to wait (default 600)." },
      },
      required: ["requestId"],
      additionalProperties: false,
    },
  },
] as const satisfies ReadonlyArray<{ name: ToolName; description: string; inputSchema: object }>;

// ---------------------------------------------------------------------------------------------------

export interface GiraffeMcpDeps {
  /** Default: startUi from src/ui/server.ts, loaded on first use. */
  startUi?: (project: Project, deps: UiDeps) => Promise<UiHandle>;
  /** Passed to startUi (tests: a quiet opener, a private launch directory, no idle timer). */
  ui?: Pick<UiDeps, "opener" | "spawn" | "launchDir" | "schedule" | "limits">;
  /** Clock for the open() policy and the request store. Default Date.now. */
  now?: () => number;
  /** How often await_value re-reads the project. Default 1000 ms. */
  pollMs?: number;
  /** One-shot timer for a deferred open(). Default: an unref'd setTimeout. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Test seams for the lower layers (a failing or misbehaving core). */
  core?: {
    submitAiChange?: (project: Project, c: SchemaChange) => { status: "applied" | "pending"; id: string };
    listEnvWithNotes?: (project: Project) => { entries: EnvEntry[]; notes: string[] };
  };
}

export interface GiraffeMcp {
  server: Server;
  /** Closes the UI server (if started) and cancels timers. Idempotent. */
  close(): Promise<void>;
}

interface UiModule {
  startUi: (project: Project, deps: UiDeps) => Promise<UiHandle>;
  RequestStore: new (options?: { now?: () => number }) => RequestStore;
}
interface UiState {
  handle: UiHandle;
  /** Key -> when a tab was opened while that key was pending. Cleared with the handle. */
  shown: Map<string, number>;
  lastOpenAt: number;
  cancelDeferred: (() => void) | null;
}

class ToolError extends Error {
  constructor(readonly text: string) {
    super("tool error");
  }
}

const defaultTimer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const hasOnly = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).every((k) => allowed.includes(k));

export function createGiraffeMcp(root: string, deps: GiraffeMcpDeps = {}): GiraffeMcp {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const setTimer = deps.setTimer ?? defaultTimer;
  const listEnvFn = deps.core?.listEnvWithNotes ?? ((p: Project) => listEnvWithNotes(p));
  const submitFn = deps.core?.submitAiChange ?? submitAiChange;

  let uiModule: Promise<UiModule> | null = null;
  let store: RequestStore | null = null;
  /** Per request: the keys that were NOT set when it was created. Only these are ever marked set by a file poll. */
  const unsetAtCreate = new Map<string, Set<string>>();
  let ui: UiState | null = null;
  let uiStarting: Promise<UiState> | null = null;
  let closed = false;

  const server = new Server({ name: "giraffe", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.onerror = () => {}; // never logged: an error can quote a message

  // ----- project and guard ------------------------------------------------------------------------
  const fresh = (): Project => projectAtRoot(root); // EVERY call: never a snapshot

  const guardFor = (project: Project, entries: EnvEntry[] | null, extraNames: Iterable<string> = []): SecretGuard => {
    let names: string[] = [];
    try {
      names = (entries ?? listEnvFn(project).entries).map((e) => e.key);
    } catch {
      // no names: nothing is exempt, which only makes the gate stricter
    }
    return makeSecretGuard(collectSecrets(project), [...names, ...extraNames]);
  };

  /** Text that may carry value-file or lower-layer content: redacted, then checked by toModelSafe. */
  const text = (s: string, guard: SecretGuard) => (isUnsafeText(s) ? MCP_TEXT.WITHHELD_TEXT : guard.redact(s));
  /**
   * Text read verbatim from .env.schema or a code-scan path (ruling on concern 1): never redacted or checked, since the AI
   * can write and read it anyway and redaction would be a guessing oracle. Unprintable text is still replaced (that
   * does not depend on any secret).
   */
  const schemaText = (s: string): Verbatim | string => (isUnsafeText(s) ? MCP_TEXT.WITHHELD_TEXT : new Verbatim(s));

  /** One entry, field by field. A sensitive entry never carries a full value or a validity verdict. */
  const entryOut = (e: EnvEntry, guard: SecretGuard) => {
    const m = e.masked;
    const masked: Record<string, unknown> = { state: m.state === "set" ? "set" : "unset" };
    if (m.state === "set") {
      if (e.sensitive) {
        if (m.length !== undefined && m.last4 !== undefined && m.length >= 20) {
          masked.length = m.length;
          masked.last4 = m.last4;
        } else if (m.lengthRange !== undefined) masked.lengthRange = m.lengthRange;
      } else {
        if (m.length !== undefined) masked.length = m.length;
        if (m.full !== undefined) masked.full = guard.redact(m.full);
      }
    }
    return {
      key: e.key,
      // EnvEntry.description and .type come only from .env.schema items (an undeclared entry has "" and no type)
      description: e.undeclared ? text(e.description, guard) : schemaText(e.description),
      ...(e.type !== undefined ? { type: e.undeclared ? text(e.type, guard) : schemaText(e.type) } : {}),
      sensitive: e.sensitive,
      required: e.required,
      managed: e.managed,
      undeclared: e.undeclared,
      valid: e.sensitive ? null : e.valid,
      masked,
    };
  };

  // ----- schema change log, collapsed for the AI --------------------------------------------------
  /**
   * The AI's own changes, newest last, as {id, kind, status}. A HELD change reports only `pending_user_approval` or
   * `decided_by_user`: whether the user approved, rejected, or approved something that no longer applied (STALE, which
   * can depend on value-file content) is one status, so the log is no oracle on value files (Task 11 carry 4).
   */
  const aiChanges = (project: Project): Array<{ id: string; kind: string; status: string }> | null => {
    let log;
    try {
      log = readChangeLog(project);
    } catch {
      return null;
    }
    const kinds = new Set(["add", "remove", "rename", "set-description", "set-sensitive", "set-constraint"]);
    const byId = new Map<string, { ai: boolean; kind: string; statuses: string[] }>();
    for (const e of log) {
      if (typeof e.id !== "string" || !UUID.test(e.id)) continue;
      let g = byId.get(e.id);
      if (!g) {
        const k = isPlainObject(e.change) ? e.change.kind : undefined;
        g = { ai: e.actor === "ai", kind: typeof k === "string" && kinds.has(k) ? k : "unknown", statuses: [] };
        byId.set(e.id, g);
      }
      g.statuses.push(e.status);
    }
    const out: Array<{ id: string; kind: string; status: string }> = [];
    for (const [id, g] of byId) {
      if (!g.ai) continue;
      const last = g.statuses.at(-1);
      const status = g.statuses.includes("pending")
        ? last === "pending"
          ? "pending_user_approval"
          : "decided_by_user"
        : last === "applied"
          ? "applied"
          : last === "undone"
            ? "undone_by_user"
            : "not_applied";
      out.push({ id, kind: g.kind, status });
    }
    return out.slice(-MAX_CHANGES);
  };

  // ----- tools ----------------------------------------------------------------------------------
  const listEnvTool = () => {
    const project = fresh();
    const { entries, notes } = listEnvFn(project);
    const guard = guardFor(project, entries);
    return {
      guard,
      result: {
        keys: entries.map((e) => entryOut(e, guard)),
        notes: notes.map((n) => text(n, guard)),
        schemaChanges: aiChanges(project),
      },
    };
  };

  /** The listed entry for `key`, or ToolError(UNKNOWN_KEY): unknown, withheld and malformed names get the same text. */
  const lookup = (entries: EnvEntry[], key: unknown): EnvEntry => {
    if (typeof key !== "string" || key.length > 128 || !KEY.test(key) || isWithheldName(key)) throw new ToolError(MCP_TEXT.UNKNOWN_KEY);
    const e = entries.find((x) => x.key === key);
    if (!e) throw new ToolError(MCP_TEXT.UNKNOWN_KEY);
    return e;
  };

  const describeEnvTool = async (args: Record<string, unknown>) => {
    if (!hasOnly(args, ["key"])) throw new ToolError(MCP_TEXT.INVALID_ARGUMENTS);
    const project = fresh();
    const { entries } = listEnvFn(project);
    const entry = lookup(entries, args.key);
    const guard = guardFor(project, entries);
    const { scanCodeForKeys } = await import("../core/scan.js");
    const files = scanCodeForKeys(project.root).get(entry.key) ?? [];
    const shown = files.filter((f) => !isUnsafeText(f)).slice(0, MAX_USED_IN);
    return { guard, result: { ...entryOut(entry, guard), usedIn: shown.map((f) => schemaText(f)), usedInFiles: files.length } };
  };

  const checkEnvTool = async () => {
    const project = fresh();
    const { runCheck } = await import("../core/check.js");
    const r = runCheck(project, { gitignore: false }); // the synchronous git check would stall the in-process UI server
    const gitignore = await gitignoreWarningsAsync(project, label); // env-specific file names are never printed
    let sensitive: Set<string> | null = null;
    let entries: EnvEntry[] | null = null;
    try {
      entries = listEnvFn(project).entries;
      sensitive = new Set(entries.filter((e) => e.sensitive).map((e) => e.key));
    } catch {
      // the invalid-value list is dropped below
    }
    const keys = (xs: string[]) => xs.filter((k) => KEY.test(k));
    const keyLists = {
      missingValue: keys(r.missingValue),
      // runCheck lists only non-sensitive keys here; never trusted blindly: a verdict on a secret is an oracle
      invalidValue: sensitive === null ? [] : keys(r.invalidValue).filter((k) => !sensitive.has(k)),
      undeclaredInCode: keys(r.undeclaredInCode),
      unusedInSchema: keys(r.unusedInSchema),
      undeclaredInValues: keys(r.undeclaredInValues),
      shortSecrets: keys(r.shortSecrets),
      dockerMisreadKeys: sensitive === null ? [] : keys(r.parserSensitive).filter((k) => !sensitive.has(k)),
    };
    const guard = guardFor(project, entries, Object.values(keyLists).flat());
    const texts = (xs: string[]) => xs.map((x) => text(x, guard));
    return {
      guard,
      result: {
        complete: r.cannotVerify.length === 0,
        cannotVerify: texts(r.cannotVerify),
        ...keyLists,
        dockerMisreadSecretCount: r.secretParserWarnings,
        unknownDecorators: texts(r.unknownDecorators),
        hiddenUnknownDecorators: r.hiddenUnknownDecorators,
        headerDecoratorIssues: r.headerDecoratorIssues.map(schemaText), // decorator names from the schema header only
        // unknownDecorators stays filtered: it mixes schema items with value-file decorator names
        exportLines: texts(r.exportLines),
        gitignoreWarnings: texts(gitignore),
        exampleOutOfDate: r.exampleOutOfDate,
        oddValueFiles: r.oddValueFiles,
        notes: texts(r.valueFileNotes),
      },
    };
  };

  const proposeTool = (args: Record<string, unknown>) => {
    if (!hasOnly(args, ["change"]) || !Object.hasOwn(args, "change")) throw new ToolError(MCP_TEXT.INVALID_ARGUMENTS);
    const project = fresh();
    let r: { status: "applied" | "pending"; id: string };
    try {
      r = submitFn(project, args.change as SchemaChange); // hostile input: parseChange inside rebuilds and validates it
    } catch (e) {
      throw new ToolError((e instanceof SchemaChangeError && MCP_TEXT.change[e.code]) || MCP_TEXT.FAILED);
    }
    const status = r.status === "applied" ? "applied" : r.status === "pending" ? "pending_user_approval" : null;
    if (status === null) throw new ToolError(MCP_TEXT.FAILED);
    return { guard: guardFor(fresh(), null), result: { status, id: r.id } };
  };

  const loadUi = (): Promise<UiModule> => {
    uiModule ??= import("../ui/server.js").then(
      (m) => ({ startUi: m.startUi, RequestStore: m.RequestStore }),
      (e: unknown) => {
        uiModule = null;
        throw e;
      },
    );
    return uiModule;
  };

  const ensureUi = async (mod: UiModule, project: Project, requests: RequestStore): Promise<UiState> => {
    if (ui && ui.handle.isOpen()) return ui;
    ui = null;
    if (uiStarting) return uiStarting;
    const starting = (async () => {
      let mine: UiState | null = null;
      const handle = await (deps.startUi ?? mod.startUi)(project, {
        ...deps.ui,
        ...(deps.now ? { now: deps.now } : {}),
        requests,
        isTTY: () => false, // never a printable URL from this process
        onClose: () => {
          // idle shutdown or close(): drop the cached handle so the next request_value starts the UI again
          if (mine && ui === mine) {
            mine.cancelDeferred?.();
            ui = null;
          }
        },
      });
      mine = { handle, shown: new Map(), lastOpenAt: -Infinity, cancelDeferred: null };
      if (closed) await handle.close();
      else ui = mine;
      return mine;
    })();
    uiStarting = starting;
    try {
      return await starting;
    } finally {
      uiStarting = null;
    }
  };

  /** open() with a fresh code; records which pending keys the new tab shows. */
  const doOpen = (state: UiState, requests: RequestStore): boolean => {
    if (!state.handle.isOpen()) return false;
    const ok = state.handle.open();
    if (ok) {
      state.lastOpenAt = now();
      for (const r of requests.openRequests()) for (const k of r.keys) if (!r.set.includes(k)) state.shown.set(k, state.lastOpenAt);
    }
    return ok;
  };

  /**
   * The open() policy (Task 12 carry: no tab per call; every open() mints a new code and a new session).
   *  1. Every requested key was pending when a tab was opened within OPEN_REUSE_MS: that tab shows them; open nothing.
   *  2. Otherwise, if the last open() was at least OPEN_MIN_GAP_MS ago: open now.
   *  3. Otherwise schedule ONE deferred open() at the end of the gap (later calls join it); the new tab shows every
   *     request still pending then.
   * Returns false only when an open() attempted now failed.
   */
  const openFor = (state: UiState, requests: RequestStore, keys: string[]): boolean => {
    const t = now();
    if (keys.every((k) => t - (state.shown.get(k) ?? -Infinity) < OPEN_REUSE_MS)) return true;
    if (t - state.lastOpenAt >= OPEN_MIN_GAP_MS) return doOpen(state, requests);
    if (!state.cancelDeferred) {
      state.cancelDeferred = setTimer(() => {
        state.cancelDeferred = null;
        if (ui === state && requests.hasPending()) doOpen(state, requests);
      }, state.lastOpenAt + OPEN_MIN_GAP_MS - t);
    }
    return true;
  };

  const requestValueTool = async (args: Record<string, unknown>) => {
    if (!hasOnly(args, ["keys"]) || !Array.isArray(args.keys) || args.keys.length === 0 || args.keys.length > 100) {
      throw new ToolError(MCP_TEXT.INVALID_ARGUMENTS);
    }
    const project = fresh();
    const { entries } = listEnvFn(project);
    // Checked against the FRESH listing BEFORE anything is created: an unknown, withheld, malformed or managed key
    // (the browser cannot set a managed one) gets one fixed text, so the answer is no existence oracle.
    const keys = [...new Set(args.keys.map((k) => lookup(entries, k)).map((e) => {
      if (e.managed) throw new ToolError(MCP_TEXT.UNKNOWN_KEY);
      return e.key;
    }))];
    const mod = await loadUi();
    store ??= new mod.RequestStore({ now });
    const requests = store;
    const requestId = requests.create(keys);
    for (const id of unsetAtCreate.keys()) if (!requests.keys(id)) unsetAtCreate.delete(id); // expired: forget
    // A key that is ALREADY set when asked for (a re-entry) is completed only by the browser's own save: a file poll
    // would read the old value as "set" and silently drop the row from the browser page.
    const byKey = new Map(entries.map((e) => [e.key, e]));
    unsetAtCreate.set(requestId, new Set(keys.filter((k) => byKey.get(k)?.masked.state !== "set")));
    let opened = false;
    try {
      const state = await ensureUi(mod, project, requests);
      opened = openFor(state, requests, keys);
      if (!opened && state.lastOpenAt === -Infinity) await state.handle.close(); // nobody can ever reach it
    } catch {
      opened = false;
    }
    const guard = guardFor(project, entries);
    return { guard, result: opened ? { requestId } : { requestId, note: MCP_TEXT.BROWSER_UNAVAILABLE } };
  };

  /** set / not set per key, from a FRESH read of the project (a value set with `giraffe set` lives in another process). */
  const statusOf = (keys: string[]): Map<string, "set" | "not set"> => {
    const out = new Map<string, "set" | "not set">();
    let byKey = new Map<string, EnvEntry>();
    try {
      byKey = new Map(listEnvFn(fresh()).entries.map((e) => [e.key, e]));
    } catch {
      // unreadable right now: everything reads "not set" until the next poll
    }
    for (const k of keys) out.set(k, byKey.get(k)?.masked.state === "set" ? "set" : "not set");
    return out;
  };

  const awaitValueTool = async (args: Record<string, unknown>, signal: AbortSignal) => {
    if (!hasOnly(args, ["requestId", "timeoutSeconds"]) || typeof args.requestId !== "string") throw new ToolError(MCP_TEXT.INVALID_ARGUMENTS);
    const t = args.timeoutSeconds ?? DEFAULT_AWAIT_SECONDS;
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0 || t > MAX_AWAIT_SECONDS) throw new ToolError(MCP_TEXT.INVALID_ARGUMENTS);
    const id = args.requestId;
    const requests = store;
    const keys = REQUEST_ID.test(id) && requests ? requests.keys(id) : undefined;
    if (!requests || !keys) throw new ToolError(MCP_TEXT.UNKNOWN_REQUEST);
    const deadline = performance.now() + t * 1000; // real time: the injectable clock is for the open() policy
    for (;;) {
      const status = statusOf(keys);
      // a key that went from unset to set elsewhere (giraffe set): the browser stops asking; idle shutdown can resume
      const watch = unsetAtCreate.get(id);
      for (const [k, s] of status) if (s === "set" && watch?.has(k)) requests.markSet(id, k);
      const remaining = deadline - performance.now();
      if ([...status.values()].every((s) => s === "set") || remaining <= 0 || signal.aborted || closed) {
        const project = fresh();
        return { guard: guardFor(project, null, keys), result: Object.fromEntries(keys.map((k) => [k, status.get(k)!])) };
      }
      await new Promise<void>((resolve) => {
        const wait = Math.max(1, Math.min(pollMs, remaining));
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, wait);
        signal.addEventListener("abort", done, { once: true });
        requests.await(id, wait).then(done, done); // wakes as soon as the browser saves the last key
      });
    }
  };

  // ----- dispatch -------------------------------------------------------------------------------
  const fail = (s: string): CallToolResult => ({ content: [{ type: "text", text: s }], isError: true });

  const run = async (name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ guard: SecretGuard; result: unknown }> => {
    switch (name as ToolName) {
      case "list_env":
        if (!hasOnly(args, [])) throw new ToolError(MCP_TEXT.INVALID_ARGUMENTS);
        return listEnvTool();
      case "describe_env":
        return describeEnvTool(args);
      case "check_env":
        if (!hasOnly(args, [])) throw new ToolError(MCP_TEXT.INVALID_ARGUMENTS);
        return checkEnvTool();
      case "propose_schema_change":
        return proposeTool(args);
      case "request_value":
        return requestValueTool(args);
      case "await_value":
        return awaitValueTool(args, signal);
      default:
        throw new ToolError(MCP_TEXT.UNKNOWN_TOOL);
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map((t) => ({ ...t })) }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    try {
      const name = request.params.name;
      const raw = request.params.arguments ?? {};
      if (!(TOOL_NAMES as readonly string[]).includes(name)) return fail(MCP_TEXT.UNKNOWN_TOOL);
      if (!isPlainObject(raw)) return fail(MCP_TEXT.INVALID_ARGUMENTS);
      const { guard, result } = await run(name, raw, extra.signal);
      const safe = toModelSafe(result, guard); // throws UnsafeOutputError: the whole result is withheld
      return { content: [{ type: "text", text: JSON.stringify(safe, null, 2) }] };
    } catch (e) {
      if (e instanceof ToolError) return fail(e.text);
      if (e instanceof UnsafeOutputError) return fail(MCP_TEXT.UNSAFE_OUTPUT);
      if (e instanceof NoSchemaError) return fail(MCP_TEXT.NO_PROJECT);
      return fail(MCP_TEXT.FAILED); // never e.message: a lower layer's text can hold a path, a file name or content
    }
  });

  const close = async (): Promise<void> => {
    closed = true;
    const state = ui;
    ui = null;
    state?.cancelDeferred?.();
    if (state) await state.handle.close();
  };
  server.onclose = () => void close();

  return { server, close };
}
