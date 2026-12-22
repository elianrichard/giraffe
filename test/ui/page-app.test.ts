// Behaviour of src/ui/public/app.js, run in node against a minimal DOM stub (test/ui/dom-stub.ts) and a scripted
// fetch. Covers the launch-code exchange, the stop-on-401/network-error rule, the hash binding of approve/reject/undo,
// the needs-ack flow, reveal-only-on-click, sequential saves, the multi-line paste refusal and labels.
import { describe, expect, it } from "vitest";
import * as copy from "../../src/ui/copy.js";
import { createApp } from "../../src/ui/public/app.js";
import { FakeDocument, FakeWindow, fakeFetch, fakeTimers, flush, type FakeElement, type FakeReply } from "./dom-stub.js";

const TOKEN = "tok-123";
const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-9222-222222222222";

const STATE = {
  entries: [
    { key: "API_KEY", description: "Stripe <b>secret</b> key", type: "string", sensitive: true, required: true, managed: false, undeclared: false, valid: null, masked: { state: "set", length: 40, last4: "wxyz" } },
    { key: "DB_URL", description: "Database", type: "url", sensitive: true, required: true, managed: false, undeclared: false, valid: null, masked: { state: "unset" } },
    { key: "PORT", description: "Port", type: "port", sensitive: false, required: false, managed: false, undeclared: false, valid: true, masked: { state: "set", length: 4, full: "3000" } },
    { key: "MANAGED_ONE", description: "From a function", sensitive: true, required: false, managed: true, undeclared: false, valid: null, masked: { state: "set" } },
  ],
  notes: [],
  requests: [{ id: "r1", keys: ["DB_URL", "API_KEY"], set: [] }],
  warnings: [],
};
const CHANGES = {
  pending: [{ id: ID1, at: "2026-12-22T10:00:00.000Z", change: { kind: "set-sensitive", key: "PORT", sensitive: false }, hash: "hash-pending-1" }],
  log: [
    { id: ID2, at: "2026-12-22T09:00:00.000Z", actor: "ai", change: { kind: "add", key: "NEW_KEY", description: "x" }, status: "applied" },
    { id: ID1, at: "2026-12-22T10:00:00.000Z", actor: "ai", change: { kind: "set-sensitive", key: "PORT", sensitive: false }, status: "pending" },
  ],
  undoable: [{ id: ID2, hash: "hash-undo-2" }],
};

type Answer = (method: string, path: string, body: unknown) => FakeReply | Promise<FakeReply> | "reject" | undefined;

function setup(opts: { search?: string; answer?: Answer } = {}) {
  const doc = new FakeDocument();
  const win = new FakeWindow();
  const timers = fakeTimers();
  const replaced: string[] = [];
  const fetch = fakeFetch((m, p, b) => {
    const custom = opts.answer?.(m, p, b);
    if (custom !== undefined) return custom;
    if (m === "POST" && p === "/api/session") return { status: 200, json: { token: TOKEN } };
    if (m === "GET" && p === "/api/state") return { status: 200, json: STATE };
    if (m === "GET" && p === "/api/changes") return { status: 200, json: CHANGES };
    if (m === "POST" && p === "/api/reveal") return { status: 200, json: { value: "sk_live_SENTINEL_wxyz" } };
    if (m === "POST" && p === "/api/value") return { status: 200, json: { saved: true, misreadBy: [], representable: true, durable: true, effective: true, message: copy.SAVED, warnings: [] } };
    if (m === "POST" && p.startsWith("/api/changes/")) return { status: 200, json: { ok: true } };
    return { status: 404, json: { error: "not found" } };
  });
  const app = createApp({
    document: doc,
    window: win,
    location: { search: opts.search ?? "?code=abc" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) },
    fetch: fetch.fn,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  const status = () => doc.getElementById("status")!.textContent;
  const paths = () => fetch.calls.map((c) => `${c.init.method ?? "GET"} ${c.url}`);
  const inputFor = (key: string): FakeElement => {
    const label = doc.byTag("label").find((l) => l.textContent === key)!;
    return doc.getElementById(label.getAttribute("for")!)!;
  };
  const rowOf = (el: FakeElement): FakeElement => {
    let p: FakeElement | null = el;
    while (p && !(p.getAttribute("class") ?? "").split(" ").includes("row")) p = p.parentNode;
    return p!;
  };
  const buttonIn = (root: FakeElement, text: string) => root.all().find((e) => e.tagName === "BUTTON" && e.textContent === text);
  const type = async (key: string, v: string) => {
    const i = inputFor(key);
    i.value = v;
    await i.fire("input");
  };
  return { doc, win, timers, replaced, fetch, app, status, paths, inputFor, rowOf, buttonIn, type };
}

describe("launch-code exchange", () => {
  it("exchanges ?code= once with a plain POST, drops it from the address bar, then loads state with the token header", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    expect(t.fetch.calls[0]!.url).toBe("/api/session");
    expect(t.fetch.calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(t.fetch.calls[0]!.init.body!)).toEqual({ code: "abc" });
    expect(t.fetch.calls[0]!.init.headers).toEqual({ "Content-Type": "application/json" });
    // default fetch mode: no mode/credentials/referrer options at all
    for (const c of t.fetch.calls) expect(Object.keys(c.init).sort()).toEqual(expect.arrayContaining(["headers", "method"]));
    for (const c of t.fetch.calls) for (const k of Object.keys(c.init)) expect(["method", "headers", "body"]).toContain(k);
    expect(t.replaced).toEqual(["/"]);
    expect(t.paths().filter((p) => p.startsWith("POST /api/session"))).toHaveLength(1);
    const later = t.fetch.calls.slice(1);
    expect(later.map((c) => c.url).sort()).toEqual(["/api/changes", "/api/state"]);
    for (const c of later) expect(c.init.headers!["X-Giraffe-Token"]).toBe(TOKEN);
    expect(t.doc.getElementById("app")!.textContent).toContain("Claude needs 2 values");
  });

  it("a refused exchange says the link was already used, drops ?code=, and makes no further call", async () => {
    const t = setup({ answer: (_m, p) => (p === "/api/session" ? { status: 401, json: { error: "unauthorized" } } : undefined) });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain(copy.LINK_USED);
    expect(t.replaced).toEqual(["/"]);
    expect(t.paths()).toEqual(["POST /api/session"]);
    expect(t.doc.byTag("input")).toHaveLength(0);
  });

  it("a network error during the exchange asks for a relaunch and drops ?code=", async () => {
    const t = setup({ answer: (_m, p) => (p === "/api/session" ? "reject" : undefined) });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain(copy.RELAUNCH);
    expect(t.replaced).toEqual(["/"]);
    expect(t.paths()).toEqual(["POST /api/session"]);
  });

  it("no code (a reload after the exchange) asks for a fresh link and calls nothing", async () => {
    const t = setup({ search: "" });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain(copy.SESSION_NEEDED);
    expect(t.fetch.calls).toHaveLength(0);
  });
});

describe("stop on an unexpected 401 or a network error (no retry loops)", () => {
  it("401 on state: relaunch copy, everything disabled, no further calls even when clicked", async () => {
    const t = setup({ answer: (_m, p) => (p === "/api/state" ? { status: 401, json: { error: "unauthorized" } } : undefined) });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain(copy.RELAUNCH);
    const n = t.fetch.calls.length;
    for (const b of t.doc.byTag("button")) await b.fire("click");
    await flush();
    expect(t.fetch.calls.length).toBe(n);
    expect(t.timers.pending.size).toBe(0);
  });

  it("a 401 on save stops: no retry, the typed values are cleared, relaunch copy shown", async () => {
    const t = setup({ answer: (_m, p) => (p === "/api/value" ? { status: 401, json: { error: "unauthorized" } } : undefined) });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "postgres://SENTINEL");
    await t.type("API_KEY", "sk_SENTINEL_2");
    await t.doc.buttons(copy.saveButton(2))[0]!.fire("click");
    await flush();
    expect(t.paths().filter((p) => p === "POST /api/value")).toHaveLength(1);
    expect(t.doc.text()).toContain(copy.RELAUNCH);
    for (const i of t.doc.byTag("input")) {
      expect(i.value).toBe("");
      expect(i.disabled).toBe(true);
    }
  });

  it("a network error on changes stops the page too", async () => {
    const t = setup({ answer: (_m, p) => (p === "/api/changes" ? "reject" : undefined) });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain(copy.RELAUNCH);
    const n = t.fetch.calls.length;
    for (const i of t.doc.byTag("input")) {
      i.value = "x";
      await i.fire("input");
    }
    for (const b of t.doc.byTag("button")) await b.fire("click");
    await flush();
    expect(t.fetch.calls.length).toBe(n);
  });
});

describe("approve, reject and undo send the hash the user saw", () => {
  it("approve posts {hash} from pending[].hash to the change's approve path", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.doc.buttons(copy.APPROVE)[0]!.fire("click");
    await flush();
    const c = t.fetch.calls.find((x) => x.url === `/api/changes/${ID1}/approve`)!;
    expect(c.init.method).toBe("POST");
    expect(JSON.parse(c.init.body!)).toEqual({ hash: "hash-pending-1" });
    expect(c.init.headers!["X-Giraffe-Token"]).toBe(TOKEN);
    expect(t.status()).toBe(copy.CHANGE_APPROVED);
  });

  it("reject posts {hash} from pending[].hash", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.doc.buttons(copy.REJECT)[0]!.fire("click");
    await flush();
    const c = t.fetch.calls.find((x) => x.url === `/api/changes/${ID1}/reject`)!;
    expect(JSON.parse(c.init.body!)).toEqual({ hash: "hash-pending-1" });
    expect(t.status()).toBe(copy.CHANGE_REJECTED);
  });

  it("undo posts {hash} from undoable[].hash, only on undoable entries", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    expect(t.doc.buttons(copy.UNDO)).toHaveLength(1);
    await t.doc.buttons(copy.UNDO)[0]!.fire("click");
    await flush();
    const c = t.fetch.calls.find((x) => x.url === `/api/changes/${ID2}/undo`)!;
    expect(JSON.parse(c.init.body!)).toEqual({ hash: "hash-undo-2" });
    expect(t.status()).toBe(copy.CHANGE_UNDONE);
  });

  it("a refused approve shows the server's fixed copy and reloads the list", async () => {
    const changed = copy.CHANGE_COPY.CHANGED;
    const t = setup({ answer: (_m, p) => (p.endsWith("/approve") ? { status: 409, json: { error: changed } } : undefined) });
    await t.app.start();
    await flush();
    const before = t.paths().filter((p) => p === "GET /api/changes").length;
    await t.doc.buttons(copy.APPROVE)[0]!.fire("click");
    await flush();
    expect(t.status()).toBe(changed);
    expect(t.paths().filter((p) => p === "GET /api/changes").length).toBe(before + 1);
  });

  it("a held change that no longer parses can still be rejected", async () => {
    const t = setup({
      answer: (m, p) =>
        m === "GET" && p === "/api/changes"
          ? { status: 200, json: { pending: [{ id: ID1, at: "", change: null, hash: "h-null" }], log: [], undoable: [] } }
          : undefined,
    });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain(copy.CHANGE_UNREADABLE);
    expect(t.doc.buttons(copy.APPROVE)).toHaveLength(0);
    await t.doc.buttons(copy.REJECT)[0]!.fire("click");
    await flush();
    expect(JSON.parse(t.fetch.calls.find((x) => x.url === `/api/changes/${ID1}/reject`)!.init.body!)).toEqual({ hash: "h-null" });
  });

  it("the change feed shows only the latest line of each change (the log is append-only)", async () => {
    const t = setup({
      answer: (m, p) =>
        m === "GET" && p === "/api/changes"
          ? {
              status: 200,
              json: {
                pending: [],
                log: [
                  { id: ID1, at: "2026-12-22T10:00:00.000Z", actor: "ai", change: { kind: "set-sensitive", key: "PORT", sensitive: false }, status: "pending" },
                  { id: ID1, at: "2026-12-22T10:05:00.000Z", actor: "user", change: { kind: "set-sensitive", key: "PORT", sensitive: false }, status: "applied" },
                ],
                undoable: [{ id: ID1, hash: "h1" }],
              },
            }
          : undefined,
    });
    await t.app.start();
    await flush();
    const text = t.doc.text();
    expect(text).toContain(`${copy.LOG_STATUS.applied}:`);
    expect(text).not.toContain(`${copy.LOG_STATUS.pending}:`);
    expect(t.doc.buttons(copy.UNDO)).toHaveLength(1);
  });

  it("the pending change is shown as a diff with the change's key, rendered as text", async () => {
    // Fix round 1 (I4): the before-line comes from the key's real state. PORT is already non-secret in STATE, so a
    // set-sensitive=false shows no invented "- PORT @sensitive=true" line.
    const t = setup();
    await t.app.start();
    await flush();
    const text = t.doc.text();
    expect(text).toContain(copy.CHANGE_TITLE["set-sensitive"]);
    expect(text).toContain("+ PORT @sensitive=false");
    expect(text).not.toContain("- PORT @sensitive");
  });

  it("set-sensitive shows the key's actual sensitivity as the before-line", async () => {
    const t = setup({
      answer: (m, p) =>
        m === "GET" && p === "/api/changes"
          ? { status: 200, json: { pending: [{ id: ID1, at: "", change: { kind: "set-sensitive", key: "API_KEY", sensitive: false }, hash: "h" }], log: [], undoable: [] } }
          : undefined,
    });
    await t.app.start();
    await flush();
    const lines = t.doc.root.all().filter((e) => (e.getAttribute("class") ?? "") === "del" || (e.getAttribute("class") ?? "") === "add").map((e) => e.textContent);
    expect(lines).toEqual(["- API_KEY @sensitive=true", "+ API_KEY @sensitive=false"]);
  });
});

describe("saving values", () => {
  it("needs-ack: the warning is shown with Save anyway, which re-sends with acknowledged:true", async () => {
    let n = 0;
    const t = setup({
      answer: (_m, p, b) => {
        if (p !== "/api/value") return undefined;
        n++;
        const body = b as { acknowledged?: boolean };
        if (!body.acknowledged) return { status: 200, json: { saved: false, misreadBy: ["docker-run"], representable: true, message: copy.QUOTING_WARNING } };
        return { status: 200, json: { saved: true, misreadBy: ["docker-run"], representable: true, durable: true, effective: true, message: copy.SAVED, warnings: [] } };
      },
    });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "has space");
    await t.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    expect(n).toBe(1);
    const row = t.rowOf(t.inputFor("DB_URL"));
    expect(row.textContent).toContain(copy.QUOTING_WARNING);
    const anyway = t.buttonIn(row, copy.SAVE_ANYWAY)!;
    expect(anyway).toBeDefined();
    await anyway.fire("click");
    await flush();
    const bodies = t.fetch.calls.filter((c) => c.url === "/api/value").map((c) => JSON.parse(c.init.body!));
    expect(bodies).toEqual([{ key: "DB_URL", value: "has space" }, { key: "DB_URL", value: "has space", acknowledged: true }]);
    expect(t.rowOf(t.inputFor("DB_URL")).textContent).toContain(copy.SAVED);
  });

  it("the empty-value acknowledgement works the same way (clearing a non-secret value)", async () => {
    const t = setup({
      answer: (_m, p, b) =>
        p === "/api/value" && !(b as { acknowledged?: boolean }).acknowledged
          ? { status: 200, json: { saved: false, misreadBy: ["docker-run"], representable: true, message: copy.EMPTY_VALUE_WARNING } }
          : undefined,
    });
    await t.app.start();
    await flush();
    expect(t.inputFor("PORT").value).toBe("3000");
    await t.type("PORT", "");
    await t.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    expect(t.rowOf(t.inputFor("PORT")).textContent).toContain(copy.EMPTY_VALUE_WARNING);
    await t.buttonIn(t.rowOf(t.inputFor("PORT")), copy.SAVE_ANYWAY)!.fire("click");
    await flush();
    expect(JSON.parse(t.fetch.calls.filter((c) => c.url === "/api/value").at(-1)!.init.body!)).toEqual({ key: "PORT", value: "", acknowledged: true });
  });

  it("saves one value at a time (the lock is non-blocking): the second POST waits for the first reply", async () => {
    let release: (() => void) | undefined;
    const t = setup({
      answer: (_m, p) => {
        if (p !== "/api/value") return undefined;
        return new Promise<FakeReply>((res) => {
          release = () => res({ status: 200, json: { saved: true, misreadBy: [], representable: true, durable: true, effective: true, message: copy.SAVED, warnings: [] } });
        });
      },
    });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "a");
    await t.type("API_KEY", "b");
    void t.doc.buttons(copy.saveButton(2))[0]!.fire("click");
    await flush();
    expect(t.paths().filter((p) => p === "POST /api/value")).toHaveLength(1);
    release!();
    await flush();
    expect(t.paths().filter((p) => p === "POST /api/value")).toHaveLength(2);
    release!();
    await flush();
    expect(t.status()).toBe(copy.SAVED);
  });

  it("SAVED_NOT_EFFECTIVE and warnings from the reply are shown as text", async () => {
    const t = setup({
      answer: (_m, p) =>
        p === "/api/value"
          ? { status: 200, json: { saved: true, misreadBy: [], representable: true, durable: true, effective: false, message: copy.SAVED_NOT_EFFECTIVE, warnings: [".env is not covered by .gitignore"] } }
          : undefined,
    });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "v");
    await t.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    const row = t.rowOf(t.inputFor("DB_URL"));
    expect(row.textContent).toContain(copy.SAVED_NOT_EFFECTIVE);
    expect(row.textContent).toContain(".env is not covered by .gitignore");
  });

  it("an odd value file refusal is rendered as the API's fixed copy", async () => {
    const odd = copy.oddValueFile("an unusually named value file");
    const t = setup({ answer: (_m, p) => (p === "/api/value" ? { status: 409, json: { saved: false, misreadBy: [], representable: true, error: odd } } : undefined) });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "v");
    await t.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    expect(t.rowOf(t.inputFor("DB_URL")).textContent).toContain(odd);
  });

  it("a gate error (413 'payload too large') is shown as fixed copy, never the raw gate string", async () => {
    const t = setup({ answer: (_m, p) => (p === "/api/value" ? { status: 413, json: { error: "payload too large" } } : undefined) });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "v");
    await t.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    expect(t.rowOf(t.inputFor("DB_URL")).textContent).toContain(copy.PAGE_FAILED);
    expect(t.doc.text()).not.toContain("payload too large");
  });

  it("inline validation while typing: an unsavable value disables Save and shows the reason", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.type("DB_URL", "a\u0000b");
    expect(t.rowOf(t.inputFor("DB_URL")).textContent).toContain(copy.VALUE_NOT_SAVABLE);
    const save = t.doc.byTag("button").find((b) => (b.getAttribute("class") ?? "").includes("primary"))!;
    expect(save.disabled).toBe(true);
    await t.type("DB_URL", "fine");
    expect(t.rowOf(t.inputFor("DB_URL")).textContent).not.toContain(copy.VALUE_NOT_SAVABLE);
    expect(save.disabled).toBe(false);
    for (const bad of ["\ud800", "x".repeat(64 * 1024 + 1)]) {
      await t.type("DB_URL", bad);
      expect(save.disabled, JSON.stringify(bad.slice(0, 3))).toBe(true);
    }
    // a tab is accepted by the server (it decides representability); the page does not invent a stricter rule
    await t.type("DB_URL", "a\tb");
    expect(save.disabled).toBe(false);
  });

  it("a multi-line paste is refused instead of silently losing the line breaks", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    const input = t.inputFor("API_KEY");
    const ev = await input.fire("paste", { clipboardData: { getData: () => "line1\nline2" } });
    expect(ev.defaultPrevented).toBe(true);
    expect(t.rowOf(input).textContent).toContain(copy.MULTILINE_INPUT);
    const ok = await input.fire("paste", { clipboardData: { getData: () => "one line" } });
    expect(ok.defaultPrevented).toBe(false);
    const drop = await input.fire("drop", { dataTransfer: { getData: () => "a\r\nb" } });
    expect(drop.defaultPrevented).toBe(true);
  });

  it("no <form> (a password-only form submission looks like a login to password managers); Enter in a field saves", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    expect(t.doc.byTag("form")).toHaveLength(0);
    for (const b of t.doc.byTag("button")) expect(b.getAttribute("type")).toBe("button");
    await t.type("DB_URL", "typed-value");
    const ev = await t.inputFor("DB_URL").fire("keydown", { key: "Enter" });
    expect(ev.defaultPrevented).toBe(true);
    await flush();
    expect(JSON.parse(t.fetch.calls.find((c) => c.url === "/api/value")!.init.body!)).toEqual({ key: "DB_URL", value: "typed-value" });
    // other keys do nothing, even with an unsaved value in the field
    await t.type("DB_URL", "another-value");
    const before = t.fetch.calls.length;
    const other = await t.inputFor("DB_URL").fire("keydown", { key: "a" });
    await flush();
    expect(other.defaultPrevented).toBe(false);
    expect(t.fetch.calls.length).toBe(before);
  });

  it("Refresh re-reads state and changes in place and keeps typed values (a browser reload would end the session)", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.type("DB_URL", "typed");
    const before = t.paths().filter((x) => x.startsWith("GET ")).length;
    await t.doc.buttons(copy.REFRESH)[0]!.fire("click");
    await flush();
    expect(t.paths().filter((x) => x.startsWith("GET ")).length).toBe(before + 2);
    expect(t.inputFor("DB_URL").value).toBe("typed");
  });

  // Fix round 2: Enter (or any other entry point) must not save while Save is disabled, and never announce SAVED when
  // a changed row was skipped because of an inline problem.
  it("Enter with one valid and one invalid changed row sends no POST and does not announce SAVED", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.type("API_KEY", "valid-value");
    await t.type("DB_URL", "bad\u0000value");
    const save = t.doc.byTag("button").find((b) => (b.getAttribute("class") ?? "").includes("primary"))!;
    expect(save.disabled).toBe(true);
    const ev = await t.inputFor("API_KEY").fire("keydown", { key: "Enter" });
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(t.paths()).not.toContain("POST /api/value");
    expect(t.status()).not.toBe(copy.SAVED);
    expect(t.rowOf(t.inputFor("DB_URL")).textContent).toContain(copy.VALUE_NOT_SAVABLE);
    // clicking the disabled Save does nothing either
    await save.fire("click");
    await flush();
    expect(t.paths()).not.toContain("POST /api/value");
  });

  it("saveAll itself refuses while a changed row has a problem (no POST, no SAVED), and focuses that row", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.type("API_KEY", "valid-value");
    await t.type("DB_URL", "bad\u0000value");
    await t.app.saveAll();
    await flush();
    expect(t.paths()).not.toContain("POST /api/value");
    expect(t.status()).not.toBe(copy.SAVED);
    expect(t.doc.activeElement).toBe(t.inputFor("DB_URL"));
  });

  it("Enter while a save is in flight (Save disabled, busy) sends nothing more", async () => {
    let release: (() => void) | undefined;
    const t = setup({
      answer: (_m, p) =>
        p === "/api/value"
          ? new Promise<FakeReply>((res) => {
              release = () => res({ status: 200, json: { saved: true, misreadBy: [], representable: true, durable: true, effective: true, message: copy.SAVED, warnings: [] } });
            })
          : undefined,
    });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "first");
    void t.inputFor("DB_URL").fire("keydown", { key: "Enter" });
    await flush();
    expect(t.paths().filter((x) => x === "POST /api/value")).toHaveLength(1);
    await t.type("API_KEY", "second");
    const ev = await t.inputFor("API_KEY").fire("keydown", { key: "Enter" });
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(t.paths().filter((x) => x === "POST /api/value")).toHaveLength(1);
    // and saveAll called directly while busy sends nothing either (no entry point bypasses the busy state)
    await t.app.saveAll();
    await flush();
    expect(t.paths().filter((x) => x === "POST /api/value")).toHaveLength(1);
    release!();
    await flush();
  });

  it("Enter with all changed rows valid saves exactly once and announces SAVED", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.type("API_KEY", "valid-1");
    await t.type("DB_URL", "valid-2");
    await t.inputFor("DB_URL").fire("keydown", { key: "Enter" });
    await flush();
    const bodies = t.fetch.calls.filter((c) => c.url === "/api/value").map((c) => JSON.parse(c.init.body!));
    expect(bodies).toEqual([{ key: "DB_URL", value: "valid-2" }, { key: "API_KEY", value: "valid-1" }]);
    expect(t.status()).toBe(copy.SAVED);
  });

  it("the Save button saves on click", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    await t.type("DB_URL", "v");
    await t.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    expect(t.paths()).toContain("POST /api/value");
  });
});

describe("reveal", () => {
  it("calls /api/reveal only on a click, shows the value as text outside the input, and Hide removes it", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    expect(t.paths()).not.toContain("POST /api/reveal");
    const row = t.rowOf(t.inputFor("API_KEY"));
    const show = t.buttonIn(row, copy.SHOW)!;
    expect(show.getAttribute("aria-pressed")).toBe("false");
    await show.fire("click");
    await flush();
    const reveals = t.fetch.calls.filter((c) => c.url === "/api/reveal");
    expect(reveals).toHaveLength(1);
    expect(JSON.parse(reveals[0]!.init.body!)).toEqual({ key: "API_KEY" });
    expect(row.textContent).toContain("sk_live_SENTINEL_wxyz");
    expect(t.inputFor("API_KEY").value).toBe(""); // never put into the input
    // Fix round 1 (I1): the revealed secret sits in a NON-live element (an <output> is an implicit polite live region,
    // so a screen reader would announce the secret aloud)
    const holder = row.all().find((e) => e.children.length === 0 && e.textContent === "sk_live_SENTINEL_wxyz")!;
    for (let e: typeof holder | null = holder; e && e !== row.parentNode; e = e.parentNode) {
      expect(e.tagName, "no <output> around the secret").not.toBe("OUTPUT");
      expect(["status", "alert", "log", "marquee", "timer"]).not.toContain(e.getAttribute("role") ?? "");
      expect(e.getAttribute("aria-live") ?? "off").toBe("off");
    }
    expect(show.textContent).toBe(copy.HIDE);
    expect(show.getAttribute("aria-pressed")).toBe("true");
    await show.fire("click");
    await flush();
    expect(row.textContent).not.toContain("SENTINEL");
    expect(t.inputFor("API_KEY").type).toBe("password");
    expect(t.fetch.calls.filter((c) => c.url === "/api/reveal")).toHaveLength(1);
  });

  it("a revealed value is cleared on pagehide, when the tab is hidden, and after the idle timer", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    const row = t.rowOf(t.inputFor("API_KEY"));
    const show = () => t.buttonIn(row, copy.SHOW) ?? t.buttonIn(row, copy.HIDE)!;
    await show().fire("click");
    await flush();
    expect(row.textContent).toContain("SENTINEL");
    await t.win.fire("pagehide");
    expect(row.textContent).not.toContain("SENTINEL");
    await show().fire("click");
    await flush();
    t.doc.visibilityState = "hidden";
    await t.doc.fire("visibilitychange");
    expect(row.textContent).not.toContain("SENTINEL");
    t.doc.visibilityState = "visible";
    await show().fire("click");
    await flush();
    expect(row.textContent).toContain("SENTINEL");
    t.timers.runAll();
    expect(row.textContent).not.toContain("SENTINEL");
    expect(show().textContent).toBe(copy.SHOW);
  });

  it("an unset secret has Show (to see what you type) but never calls reveal", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    const row = t.rowOf(t.inputFor("DB_URL"));
    await t.buttonIn(row, copy.SHOW)!.fire("click");
    await flush();
    expect(t.inputFor("DB_URL").type).toBe("text");
    expect(t.paths()).not.toContain("POST /api/reveal");
  });
});

describe("form structure and accessibility", () => {
  it("one row per key, every input has a label and a description, masked secrets, autocomplete off for managers", async () => {
    const t = setup();
    await t.app.start();
    await flush();
    const inputs = t.doc.byTag("input");
    expect(inputs).toHaveLength(3); // the managed key has no input
    const labels = t.doc.byTag("label");
    for (const i of inputs) {
      expect(i.id).not.toBe("");
      expect(labels.filter((l) => l.getAttribute("for") === i.id)).toHaveLength(1);
      // Fix round 1 (I2): no password-manager generation or capture of a secret
      expect(i.getAttribute("autocomplete")).toBe("off");
      for (const [a, v] of [["data-1p-ignore", "true"], ["data-lpignore", "true"], ["data-bwignore", "true"], ["data-form-type", "other"], ["autocapitalize", "off"], ["autocorrect", "off"]]) {
        expect(i.getAttribute(a!), a).toBe(v);
      }
      expect(i.getAttribute("spellcheck")).toBe("false");
      for (const id of (i.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean)) expect(t.doc.getElementById(id), id).not.toBeNull();
    }
    expect(t.inputFor("API_KEY").type).toBe("password");
    expect(t.inputFor("DB_URL").type).toBe("password");
    expect(t.inputFor("PORT").type).toBe("text");
    // description rendered as text (markup in it stays text)
    expect(t.doc.text()).toContain("Stripe <b>secret</b> key");
    expect(t.doc.byTag("b")).toHaveLength(0);
    expect(t.doc.text()).toContain(copy.MANAGED);
    expect(t.doc.text()).toContain(copy.HELPER);
    expect(t.doc.text()).toContain(copy.maskedText({ state: "set", length: 40, last4: "wxyz" }));
    const status = t.doc.getElementById("status")!;
    expect(status.getAttribute("aria-live")).toBe("polite");
  });

  it("with no open request the heading is the neutral one (never 'Claude needs 0 values')", async () => {
    const t = setup({ answer: (m, p) => (m === "GET" && p === "/api/state" ? { status: 200, json: { ...STATE, requests: [] } } : undefined) });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain(copy.NO_REQUEST_HEADING);
    expect(t.doc.text()).not.toMatch(/Claude needs 0/);
  });

  it("notes and warnings from state are rendered as text", async () => {
    const t = setup({
      answer: (m, p) =>
        m === "GET" && p === "/api/state" ? { status: 200, json: { ...STATE, notes: ["<i>note</i>"], warnings: [copy.oddValueFile("an unusually named value file")] } } : undefined,
    });
    await t.app.start();
    await flush();
    expect(t.doc.text()).toContain("<i>note</i>");
    expect(t.doc.text()).toContain(copy.oddValueFile("an unusually named value file"));
  });
});

describe("copy the page renders never says Reload (a reload ends the session: the token is in memory only)", () => {
  it("every server error the page can receive is mapped to reload-free text", async () => {
    const { pageText } = await import("../../src/ui/public/app.js");
    const server: string[] = [];
    for (const v of Object.values(copy)) {
      if (typeof v === "string") server.push(v);
      else if (v && typeof v === "object") server.push(...Object.values(v as Record<string, string>));
    }
    server.push(copy.duplicate("K", ".env", 1, 2), copy.oddValueFile(copy.VALUE_REFUSAL_COPY.FAILED), "payload too large", "forbidden", "something unknown with Reload");
    expect(server.some((x) => /reload/i.test(x))).toBe(true); // the test is not vacuous
    for (const e of server) expect(pageText(e), e).not.toMatch(/reload/i);
    expect(pageText(copy.CONCURRENT)).toBe(copy.PAGE_CONCURRENT);
    expect(pageText(copy.FAILED)).toBe(copy.PAGE_FAILED);
    expect(pageText(copy.CHANGE_NOT_FOUND)).toBe(copy.PAGE_CHANGE_NOT_FOUND);
    expect(pageText(copy.CHANGE_COPY.CONCURRENT)).toBe(copy.PAGE_SCHEMA_CONCURRENT);
    expect(pageText(copy.BUSY)).toBe(copy.BUSY); // reload-free server copy passes through unchanged
    expect(pageText(undefined)).toBe(copy.PAGE_FAILED);
  });

  it("no fixed page string says Reload, and a CONCURRENT refusal on save is shown as the page variant", async () => {
    const { COPY } = await import("../../src/ui/public/app.js");
    for (const [k, v] of Object.entries(COPY)) {
      for (const s of typeof v === "string" ? [v] : Object.values(v)) expect(s, k).not.toMatch(/reload/i);
    }
    const t = setup({ answer: (_m, p) => (p === "/api/value" ? { status: 409, json: { saved: false, misreadBy: [], representable: true, error: copy.CONCURRENT } } : undefined) });
    await t.app.start();
    await flush();
    await t.type("DB_URL", "v");
    await t.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    expect(t.doc.text()).toContain(copy.PAGE_CONCURRENT);
    expect(t.doc.text()).not.toMatch(/reload/i);
    // the page re-fetched state in place (what PAGE_CONCURRENT promises)
    expect(t.paths().filter((x) => x === "GET /api/state").length).toBe(2);
    // a needs-ack or saved reply's message goes through the same mapping
    const w = setup({ answer: (_m, p) => (p === "/api/value" ? { status: 200, json: { saved: false, misreadBy: [], representable: true, message: copy.CONCURRENT } } : undefined) });
    await w.app.start();
    await flush();
    await w.type("DB_URL", "v");
    await w.doc.buttons(copy.saveButton(1))[0]!.fire("click");
    await flush();
    expect(w.doc.text()).toContain(copy.PAGE_CONCURRENT);
    expect(w.doc.text()).not.toMatch(/reload/i);
    // a failed state load says no Reload either
    const u = setup({ answer: (m, p) => (m === "GET" && p === "/api/state" ? { status: 500, json: { error: copy.FAILED } } : undefined) });
    await u.app.start();
    await flush();
    expect(u.doc.text()).toContain(copy.PAGE_FAILED);
    expect(u.doc.text()).not.toMatch(/reload/i);
  });
});
