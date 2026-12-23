// giraffe's browser value form. Served at /app.js by src/ui/server.ts under a strict CSP (script-src 'self').
//
// Rules (Task 13b; each is tested in test/ui/page.test.ts and test/ui/page-app.test.ts):
//  - the launch code in ?code= is exchanged ONCE at POST /api/session, then dropped from the address bar
//    (history.replaceState); the session token lives in this closure only (no storage, no cookie);
//  - plain fetch with the default mode: the server needs the browser's Origin header, and mode 'same-origin' or
//    'no-cors' would send `Origin: null` (403);
//  - every string from the server (keys, descriptions, notes, warnings, changes, errors) is rendered with textContent;
//  - a network error or an unexpected 401 stops the page: it tells the user to relaunch and makes no further call;
//    there are no retries and no keep-alive pings;
//  - the Show toggle calls /api/reveal only on a click; the value goes into a separate text node, never the input, and
//    is cleared on Hide, after 30 s, when the tab is hidden and on pagehide;
//  - saves go one at a time (the server's lock is non-blocking: a parallel save would be refused as busy);
//  - nothing is ever logged.

/** Fixed copy. Each entry equals the export of the same name in src/ui/copy.ts (pinned by test/ui/page.test.ts). */
export const COPY = Object.freeze({
  HELPER: "Claude is told whether each is set. For a secret it also sees the length (a range if it is under 20 characters) and, for long ones, the last 4 characters. Values that are not secret are shown to Claude in full.",
  SAVED: "Saved. Claude can continue.",
  QUOTING_WARNING:
    "This value contains a space, # or quote. giraffe will quote it. `docker run --env-file` will read the quote marks as part of the value. Save anyway, or change the value.",
  EMPTY_VALUE_WARNING: 'An empty value will be saved as "" so it overrides lower files. Save anyway?',
  MANAGED: "Managed by varlock. Change it in your .env.schema.",
  MULTILINE_INPUT: "The value had a line break, so giraffe did not save it. A value must be a single line. Nothing was saved.",
  // page variants of server copy that says "Reload": a reload ends this page's session (the token is in memory only)
  PAGE_FAILED: "giraffe couldn't complete this. Check your files, then try again.",
  PAGE_CONCURRENT: "The file changed while saving. This page now shows the current state. Try again.",
  PAGE_CHANGE_NOT_FOUND: "That change is no longer waiting for you. This page now shows the current list.",
  PAGE_SCHEMA_CONCURRENT: "The schema changed since this page showed it. Nothing was changed. This page now shows the current list: review it and try again.",
  REFRESH: "Refresh",
  NO_REQUEST_HEADING: "Your project's values",
  LINK_USED: 'This link was already used or has expired. Run "giraffe ui" again to get a new one.',
  SESSION_NEEDED: 'This page needs a fresh link. Run "giraffe ui" again to get a new one.',
  RELAUNCH: 'This page lost its connection to giraffe. Run "giraffe ui" again to get a new link. Anything not marked Saved was not saved.',
  LOADING: "Loading…",
  SHOW: "Show",
  HIDE: "Hide",
  SAVED_VALUE_LABEL: "Saved value:",
  SAVE_ANYWAY: "Save anyway",
  SAVE_IDLE: "Save values",
  APPROVE: "Approve",
  REJECT: "Reject",
  UNDO: "Undo",
  PENDING_HEADING: "Schema changes waiting for you",
  PENDING_HELP: "Claude proposed these changes. giraffe holds any change that could widen what Claude can see, and some only as a precaution. Nothing changes until you approve.",
  NO_PENDING: "No changes are waiting.",
  LOG_HEADING: "Recent schema changes",
  NO_LOG: "No schema changes yet.",
  CHANGE_APPROVED: "Approved. The change is applied.",
  CHANGE_REJECTED: "Rejected. Nothing was changed.",
  CHANGE_UNDONE: "Undone. The schema is back as it was before this change.",
  CHANGE_UNREADABLE: "giraffe can't read this held change any more. You can reject it.",
  VALUE_NOT_SAVABLE: "This value can't be saved: it is longer than 64 KiB, or it contains a NUL character or broken Unicode text.",
  SECRET_BADGE: "Secret",
  REQUESTED_BADGE: "Claude asked for this",
  UNDECLARED_BADGE: "Not in .env.schema",
  INVALID_TYPE: "The saved value doesn't match this key's type.",
  CHANGE_TITLE: Object.freeze({
    add: "Add a key",
    remove: "Remove a key",
    rename: "Rename a key",
    "set-description": "Change a description",
    "set-sensitive": "Change whether a key is secret",
    "set-constraint": "Change a key's validation",
  }),
  LOG_STATUS: Object.freeze({ applied: "Applied", pending: "Waiting for you", rejected: "Rejected", undone: "Undone" }),
  ACTOR: Object.freeze({ ai: "Claude", user: "You" }),
});

export const heading = (n) => (n === 1 ? "Claude needs 1 value" : `Claude needs ${n} values`);
export const saveButton = (n) => (n === 1 ? "Save 1 value" : `Save ${n} values`);

/** Same text as maskedText in src/ui/copy.ts: only the masked facts /api/state carries. */
export function maskedText(m) {
  if (m?.state !== "set") return "Not set";
  if (m.full !== undefined) return "Set";
  if (m.last4 !== undefined && m.length !== undefined) return `Set, ${m.length} characters, ends in ${m.last4}`;
  if (m.lengthRange === "<8") return "Set, fewer than 8 characters";
  if (m.lengthRange === "8-15") return "Set, 8 to 15 characters";
  if (m.lengthRange === "16-19") return "Set, 16 to 19 characters";
  return "Set";
}

const MAX_VALUE_BYTES = 64 * 1024;
/** The server's JSON-body gate (MAX_BODY_BYTES in src/ui/server.ts, pinned by test): a bigger POST gets 413 and a reset. */
export const MAX_BODY_BYTES = 64 * 1024;
/** The generic error strings of the server's gate (ERR in src/ui/server.ts, pinned by test): never shown as copy. */
export const GATE_ERRORS = Object.freeze([
  "bad request",
  "unauthorized",
  "forbidden",
  "not found",
  "method not allowed",
  "payload too large",
  "unsupported media type",
  "expectation failed",
  "misdirected request",
  "internal error",
]);
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/;
const LINE_BREAK = /[\r\n]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REVEAL_MS = 30_000;
const LOG_LIMIT = 30; // changes shown (latest line of each)

/** Server copy that says "Reload", mapped to the page variant (exact strings of src/ui/copy.ts; pinned by test). */
const PAGE_VARIANT = new Map([
  ["giraffe couldn't complete this. Reload and check before you try again.", "PAGE_FAILED"],
  ["The file changed while saving. Reload and try again.", "PAGE_CONCURRENT"],
  ["That change is no longer waiting for you. Reload to see the current list.", "PAGE_CHANGE_NOT_FOUND"],
  ["The schema changed since you loaded this page. Nothing was changed. Reload and try again.", "PAGE_SCHEMA_CONCURRENT"],
]);

/**
 * The text the page shows for a server error string: fixed route copy as is; the gate's generic strings and anything
 * missing become PAGE_FAILED; copy that tells the user to reload gets the page variant (never "Reload": a reload ends
 * the session, because ?code= is gone and the token lives in memory only).
 */
export function pageText(error) {
  if (typeof error !== "string" || error === "" || GATE_ERRORS.includes(error)) return COPY.PAGE_FAILED;
  const variant = PAGE_VARIANT.get(error);
  if (variant) return COPY[variant];
  return /reload/i.test(error) ? COPY.PAGE_FAILED : error;
}

/**
 * Why a typed value can't be sent for `key`, or null. Mirrors the server's limits and never invents a stricter rule:
 * the value itself (64 KiB, no NUL, well-formed Unicode) AND the whole request body with JSON escaping, which the
 * server's body gate caps at MAX_BODY_BYTES (a bigger body is answered 413 with the connection reset).
 */
export function valueProblem(v, key = "") {
  if (LINE_BREAK.test(v)) return COPY.MULTILINE_INPUT;
  if (v.includes("\u0000") || LONE_SURROGATE.test(v)) return COPY.VALUE_NOT_SAVABLE;
  if (v.length * 3 > MAX_VALUE_BYTES && new TextEncoder().encode(v).length > MAX_VALUE_BYTES) return COPY.VALUE_NOT_SAVABLE;
  if (v.length > MAX_BODY_BYTES / 8) {
    const body = JSON.stringify({ key: String(key), value: v, acknowledged: true });
    if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return COPY.VALUE_NOT_SAVABLE;
  }
  return null;
}

/** The schema-style diff lines for a held or logged change (text only). `entry` is the key's current state, if known. */
export function diffLines(change, entry) {
  switch (change.kind) {
    case "add": {
      const out = [`+ ${change.key}`];
      if (change.description) out.push(`+ # ${change.description}`);
      if (typeof change.sensitive === "boolean") out.push(`+ ${change.key} @sensitive=${change.sensitive}`);
      if (change.type) out.push(`+ ${change.key} @type=${change.type}`);
      return out;
    }
    case "remove":
      return [`- ${change.key}`];
    case "rename":
      return [`- ${change.from}`, `+ ${change.to}`];
    case "set-description":
      return [...(entry?.description ? [`- # ${entry.description}`] : []), `+ # ${change.description}`];
    case "set-sensitive": {
      // the before-line is the key's real sensitivity, shown only when known and different
      const before = entry && typeof entry.sensitive === "boolean" && entry.sensitive !== change.sensitive;
      return [...(before ? [`- ${change.key} @sensitive=${entry.sensitive}`] : []), `+ ${change.key} @sensitive=${change.sensitive}`];
    }
    case "set-constraint": {
      // only a @type decorator replaces something; any other decorator (@required, ...) is added
      const replacesType = /^@type\b/.test(String(change.decorator)) && entry?.type;
      return [...(replacesType ? [`- ${change.key} @type=${entry.type}`] : []), `+ ${change.key} ${change.decorator}`];
    }
    default:
      return [];
  }
}

const keyOf = (change) => (!change ? "" : change.kind === "rename" ? `${change.from} → ${change.to}` : String(change.key ?? ""));

function when(at) {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? String(at ?? "") : d.toLocaleString();
}

/**
 * The page, wired to injected browser objects so it can run against a DOM stub in tests.
 * env: { document, window, location, history, fetch, setTimeout, clearTimeout }
 */
export function createApp(env) {
  const doc = env.document;
  const root = doc.getElementById("app");
  const statusEl = doc.getElementById("status");
  let token = null;
  let dead = false;
  let busy = false;
  let seq = 0;
  const rows = new Map(); // key -> row
  let order = []; // keys in display order
  let entriesByKey = new Map();
  let actionButtons = [];
  let ui = null;

  function el(tag, attrs, text) {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs ?? {})) if (v !== undefined && v !== null) e.setAttribute(k, String(v));
    if (text !== undefined) e.textContent = String(text);
    return e;
  }
  const say = (text) => {
    statusEl.textContent = String(text);
  };
  // the routes' errors are fixed copy; the gate's generic strings ("payload too large", ...) are not shown as copy
  const errorText = (json) => pageText(json ? json.error : undefined);

  /** Before a session exists: a single message, nothing else on the page. */
  function fatal(text) {
    dead = true;
    root.replaceChildren(el("p", { class: "fatal" }, text));
    say(text);
  }

  /** Mid-session stop: clear secrets from the DOM, disable everything, say why. No further call is made. */
  function kill(text) {
    if (dead) return;
    dead = true;
    for (const row of rows.values()) {
      hideReveal(row);
      if (row.input) {
        row.input.value = "";
        row.input.disabled = true;
      }
    }
    disableAll(root);
    root.replaceChildren(el("p", { class: "fatal" }, text), ...Array.from(root.children));
    say(text);
  }
  function disableAll(node) {
    for (const c of Array.from(node.children ?? [])) {
      if (c.tagName === "BUTTON" || c.tagName === "INPUT") c.disabled = true;
      disableAll(c);
    }
  }

  async function call(method, path, body) {
    if (dead) return null;
    const headers = { "X-Giraffe-Token": token };
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await env.fetch(path, init);
    } catch {
      kill(COPY.RELAUNCH);
      return null;
    }
    if (dead) return null;
    if (res.status === 401) {
      kill(COPY.RELAUNCH);
      return null;
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json: json && typeof json === "object" ? json : {} };
  }

  function setBusy(b) {
    busy = b;
    for (const btn of actionButtons) btn.disabled = b || dead;
    updateSave();
  }

  // ---------- shell ----------
  function buildShell() {
    const headingEl = el("h1", { id: "heading" }, COPY.LOADING);
    const helper = el("p", { class: "helper" }, COPY.HELPER);
    const notes = el("ul", { class: "notes" });
    notes.hidden = true;
    const rowsBox = el("div", { class: "rows" });
    // No <form>: a form whose only fields are passwords, submitted and then cleared, is what password managers treat
    // as a login ("Save password?" for a real API key). Saving is a plain button click or Enter in a field.
    const saveBtn = el("button", { type: "button", class: "primary" }, COPY.SAVE_IDLE);
    saveBtn.disabled = true;
    saveBtn.addEventListener("click", () => saveAll());
    const refreshBtn = el("button", { type: "button", class: "secondary" }, COPY.REFRESH);
    refreshBtn.addEventListener("click", () => refresh());
    const form = el("section", { id: "values", "aria-labelledby": "heading" });
    const actions = el("div", { class: "actions" });
    actions.append(saveBtn, refreshBtn);
    form.append(rowsBox, actions);

    const pendingSec = el("section", { class: "panel", "aria-labelledby": "pending-h" });
    const pendingList = el("ul", { class: "changes" });
    pendingSec.append(el("h2", { id: "pending-h" }, COPY.PENDING_HEADING), el("p", { class: "helper" }, COPY.PENDING_HELP), pendingList);
    const logSec = el("section", { class: "panel", "aria-labelledby": "log-h" });
    const logList = el("ul", { class: "log" });
    logSec.append(el("h2", { id: "log-h" }, COPY.LOG_HEADING), logList);

    root.replaceChildren(headingEl, helper, notes, form, pendingSec, logSec);
    ui = { headingEl, notes, rowsBox, saveBtn, pendingList, logList };
  }

  // ---------- values ----------
  function setRowMsg(row, lines, kind) {
    row.msg.replaceChildren(...lines.map((t) => el("p", {}, t)));
    row.msg.setAttribute("class", `msg ${kind ?? ""}`.trim());
    if (row.input) {
      if (kind === "error") row.input.setAttribute("aria-invalid", "true");
      else row.input.removeAttribute("aria-invalid");
    }
  }

  const isDirty = (row) => !!row.input && !row.input.disabled && row.input.value !== row.initial;

  function updateSave() {
    if (!ui) return;
    const dirty = order.map((k) => rows.get(k)).filter((r) => r && isDirty(r));
    const n = dirty.length;
    ui.saveBtn.textContent = n === 0 ? COPY.SAVE_IDLE : saveButton(n);
    ui.saveBtn.disabled = dead || busy || n === 0 || dirty.some((r) => r.problem);
  }

  function hideReveal(row) {
    if (!row.showBtn) return;
    row.shown = false;
    if (row.timer !== null) {
      env.clearTimeout(row.timer);
      row.timer = null;
    }
    row.out.textContent = "";
    row.revealBox.hidden = true;
    if (row.input) row.input.type = "password";
    row.showBtn.textContent = COPY.SHOW;
    row.showBtn.setAttribute("aria-pressed", "false");
  }
  const hideAll = () => {
    for (const row of rows.values()) hideReveal(row);
  };

  async function toggleReveal(row) {
    if (dead) return;
    if (row.shown) {
      hideReveal(row);
      return;
    }
    row.shown = true;
    row.input.type = "text";
    row.showBtn.textContent = COPY.HIDE;
    row.showBtn.setAttribute("aria-pressed", "true");
    row.timer = env.setTimeout(() => hideReveal(row), REVEAL_MS);
    if (!row.stored) return; // nothing saved yet: Show only unmasks what is being typed
    const r = await call("POST", "/api/reveal", { key: row.key });
    if (!r || !row.shown) return;
    if (r.status === 200 && typeof r.json.value === "string") {
      row.out.textContent = r.json.value;
      row.revealBox.hidden = false;
    } else {
      setRowMsg(row, [errorText(r.json)], "error");
    }
  }

  function refusePaste(row, e, data) {
    const text = data && typeof data.getData === "function" ? data.getData("text/plain") || data.getData("text") : "";
    if (LINE_BREAK.test(text ?? "")) {
      e.preventDefault();
      setRowMsg(row, [COPY.MULTILINE_INPUT], "error");
      say(COPY.MULTILINE_INPUT);
    }
  }

  function makeRow(entry) {
    const n = ++seq;
    const row = {
      key: entry.key,
      sensitive: !!entry.sensitive,
      managed: !!entry.managed,
      stored: false,
      initial: "",
      problem: null,
      shown: false,
      timer: null,
      input: null,
      showBtn: null,
      out: null,
      revealBox: null,
      ack: null,
    };
    row.el = el("div", { class: "row" });
    const head = el("div", { class: "row-head" });
    row.keyEl = row.managed ? el("span", { class: "key" }, entry.key) : el("label", { for: `v${n}`, class: "key" }, entry.key);
    row.badges = el("span", { class: "badges" });
    head.append(row.keyEl, row.badges);
    row.desc = el("p", { id: `d${n}`, class: "desc" });
    row.current = el("p", { id: `c${n}`, class: "current" });
    row.msg = el("div", { id: `m${n}`, class: "msg" });
    row.el.append(head, row.desc, row.current);
    if (row.managed) {
      row.el.append(el("p", { class: "managed" }, COPY.MANAGED), row.msg);
      return row;
    }
    const field = el("div", { class: "field" });
    row.input = el("input", {
      id: `v${n}`,
      type: row.sensitive ? "password" : "text",
      // keep password managers out: no autofill, no "suggest strong password", no capture of the secret
      autocomplete: "off",
      "data-1p-ignore": "true",
      "data-lpignore": "true",
      "data-bwignore": "true",
      "data-form-type": "other",
      spellcheck: "false",
      autocapitalize: "off",
      autocorrect: "off",
      "aria-describedby": `d${n} c${n} m${n}`,
    });
    field.appendChild(row.input);
    if (row.sensitive) {
      row.showBtn = el("button", { type: "button", class: "toggle", "aria-pressed": "false", "aria-controls": `v${n}` }, COPY.SHOW);
      row.showBtn.addEventListener("click", () => toggleReveal(row));
      field.appendChild(row.showBtn);
    }
    row.el.appendChild(field);
    if (row.sensitive) {
      // a plain span: an <output> is an implicit polite live region, and a screen reader would read the secret aloud
      row.out = el("span", { id: `o${n}`, class: "revealed-value" });
      row.revealBox = el("p", { class: "revealed" });
      row.revealBox.append(el("span", { class: "revealed-label" }, COPY.SAVED_VALUE_LABEL), row.out);
      row.revealBox.hidden = true;
      row.el.appendChild(row.revealBox);
    }
    row.ack = el("button", { type: "button", class: "secondary" }, COPY.SAVE_ANYWAY);
    row.ack.hidden = true;
    row.ack.addEventListener("click", () => acknowledge(row));
    actionButtons.push(row.ack);
    row.el.append(row.msg, row.ack);

    row.input.addEventListener("input", () => {
      row.problem = valueProblem(row.input.value, row.key);
      row.ack.hidden = true;
      if (row.problem) setRowMsg(row, [row.problem], "error");
      else setRowMsg(row, [], "");
      updateSave();
    });
    row.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        // Enter does exactly what the Save button would: nothing while it is disabled (busy, nothing typed, a problem)
        if (!ui || ui.saveBtn.disabled) return;
        return saveAll();
      }
    });
    row.input.addEventListener("paste", (e) => refusePaste(row, e, e.clipboardData));
    row.input.addEventListener("drop", (e) => refusePaste(row, e, e.dataTransfer));
    return row;
  }

  function updateRow(row, entry, requested) {
    row.desc.textContent = entry.description ?? "";
    row.desc.hidden = !entry.description;
    const badges = [];
    if (requested) badges.push(el("span", { class: "badge requested" }, COPY.REQUESTED_BADGE));
    if (entry.sensitive) badges.push(el("span", { class: "badge" }, COPY.SECRET_BADGE));
    if (entry.undeclared) badges.push(el("span", { class: "badge" }, COPY.UNDECLARED_BADGE));
    if (entry.type) badges.push(el("span", { class: "badge type" }, entry.type));
    row.badges.replaceChildren(...badges);
    const masked = entry.masked ?? { state: "unset" };
    row.current.replaceChildren(el("span", {}, maskedText(masked)), ...(entry.valid === false ? [el("span", { class: "invalid" }, ` ${COPY.INVALID_TYPE}`)] : []));
    row.stored = masked.state === "set";
    if (row.input && !row.sensitive && !isDirty(row)) {
      row.input.value = masked.full !== undefined ? String(masked.full) : "";
      row.initial = row.input.value;
    }
  }

  function renderState(s) {
    if (dead || !ui) return;
    const entries = Array.isArray(s.entries) ? s.entries : [];
    entriesByKey = new Map(entries.map((e) => [e.key, e]));
    const needed = [];
    for (const r of Array.isArray(s.requests) ? s.requests : []) {
      const done = new Set(Array.isArray(r.set) ? r.set : []);
      for (const k of Array.isArray(r.keys) ? r.keys : []) if (!done.has(k) && !needed.includes(k)) needed.push(k);
    }
    ui.headingEl.textContent = needed.length > 0 ? heading(needed.length) : COPY.NO_REQUEST_HEADING;
    const notes = [...(Array.isArray(s.notes) ? s.notes : []), ...(Array.isArray(s.warnings) ? s.warnings : [])];
    ui.notes.replaceChildren(...notes.map((t) => el("li", {}, String(t))));
    ui.notes.hidden = notes.length === 0;

    const keys = [...needed.filter((k) => entriesByKey.has(k)), ...entries.map((e) => e.key).filter((k) => !needed.includes(k))];
    for (const [k, row] of rows) {
      const e = entriesByKey.get(k);
      if (!e || !!e.sensitive !== row.sensitive || !!e.managed !== row.managed) {
        hideReveal(row);
        actionButtons = actionButtons.filter((b) => b !== row.ack);
        row.el.remove();
        rows.delete(k);
      }
    }
    for (const k of keys) {
      let row = rows.get(k);
      if (!row) {
        row = makeRow(entriesByKey.get(k));
        rows.set(k, row);
      }
      updateRow(row, entriesByKey.get(k), needed.includes(k));
    }
    if (keys.join("\n") !== order.join("\n") || ui.rowsBox.children.length !== keys.length) ui.rowsBox.replaceChildren(...keys.map((k) => rows.get(k).el));
    order = keys;
    setBusy(busy);
  }

  async function loadState() {
    const r = await call("GET", "/api/state");
    if (!r || dead) return;
    if (r.status !== 200) {
      ui.headingEl.textContent = COPY.NO_REQUEST_HEADING;
      say(errorText(r.json));
      return;
    }
    renderState(r.json);
  }

  /** In-page refresh: re-reads state and changes; typed values stay (a browser reload would end the session). */
  async function refresh() {
    if (busy || dead) return;
    await Promise.all([loadState(), loadChanges()]);
  }

  /** One POST; returns "saved" | "ack" | "refused" | "busy" | "dead", and the row's message. */
  async function saveRow(row, acknowledged) {
    const value = row.input.value;
    const body = { key: row.key, value };
    if (acknowledged) body.acknowledged = true;
    const r = await call("POST", "/api/value", body);
    if (!r) return { kind: "dead" };
    const j = r.json;
    row.ack.hidden = true;
    if (r.status === 200 && j.saved === true) {
      const message = typeof j.message === "string" ? j.message : COPY.SAVED;
      const warnings = Array.isArray(j.warnings) ? j.warnings.map(String) : [];
      setRowMsg(row, [message, ...warnings], message === COPY.SAVED && warnings.length === 0 ? "ok" : "warn");
      hideReveal(row);
      if (row.sensitive) row.input.value = "";
      row.initial = row.sensitive ? "" : value;
      return { kind: "saved", message };
    }
    if (r.status === 200 && j.saved === false) {
      const message = typeof j.message === "string" ? pageText(j.message) : COPY.PAGE_FAILED;
      setRowMsg(row, [message], "warn");
      row.ack.hidden = false;
      row.ack.disabled = false;
      return { kind: "ack", message };
    }
    const message = errorText(j);
    setRowMsg(row, [message], "error");
    return { kind: r.status === 503 ? "busy" : "refused", message };
  }

  async function saveAll() {
    if (busy || dead || !ui) return;
    const changed = order.map((k) => rows.get(k)).filter((r) => r && isDirty(r));
    // refuse the whole save while any changed row has a problem: never save part of it and then announce success;
    // the row's inline error stays the only message, and focus goes to it
    const bad = changed.find((r) => r.problem);
    if (bad) {
      bad.input.focus();
      return;
    }
    const list = changed;
    if (list.length === 0) return;
    setBusy(true);
    const results = [];
    for (const row of list) {
      const res = await saveRow(row, false);
      if (res.kind === "dead") return;
      results.push(res);
      if (res.kind === "ack") {
        row.ack.focus();
        break;
      }
      if (res.kind === "busy") break;
    }
    setBusy(false);
    const notable = results.find((r) => r.kind !== "saved") ?? results.find((r) => r.message !== COPY.SAVED);
    say(notable ? notable.message : COPY.SAVED);
    await loadState();
  }

  async function acknowledge(row) {
    if (busy || dead) return;
    setBusy(true);
    const res = await saveRow(row, true);
    if (res.kind === "dead") return;
    setBusy(false);
    say(res.message);
    updateSave();
    await loadState();
  }

  // ---------- schema changes ----------
  function actionButton(text, describedBy, fn) {
    const b = el("button", { type: "button", "aria-describedby": describedBy }, text);
    b.disabled = busy || dead;
    b.addEventListener("click", fn);
    actionButtons.push(b);
    return b;
  }

  async function act(id, action, hash, okText) {
    if (busy || dead) return;
    if (typeof id !== "string" || !UUID.test(id) || typeof hash !== "string") {
      say(COPY.PAGE_FAILED);
      return;
    }
    setBusy(true);
    const r = await call("POST", "/api/changes/" + id + "/" + action, { hash });
    if (!r) return;
    setBusy(false);
    say(r.status === 200 ? okText : errorText(r.json));
    await Promise.all([loadChanges(), loadState()]);
  }

  function renderChanges(c) {
    if (dead || !ui) return;
    const keep = new Set([...rows.values()].map((r) => r.ack));
    actionButtons = actionButtons.filter((b) => keep.has(b));
    const pending = Array.isArray(c.pending) ? c.pending : [];
    const items = pending.map((p) => {
      const li = el("li", { class: "change" });
      const titleId = `p${++seq}`;
      const title = p.change ? COPY.CHANGE_TITLE[p.change.kind] ?? COPY.CHANGE_UNREADABLE : COPY.CHANGE_UNREADABLE;
      li.appendChild(el("h3", { id: titleId }, p.change ? `${title}: ${keyOf(p.change)}` : title));
      if (p.at) li.appendChild(el("p", { class: "meta" }, `${COPY.ACTOR.ai} · ${when(p.at)}`));
      if (p.change) {
        const diff = el("div", { class: "diff" });
        for (const line of diffLines(p.change, entriesByKey.get(p.change.key))) {
          diff.appendChild(el("p", { class: line.startsWith("+") ? "add" : "del" }, line));
        }
        li.appendChild(diff);
      }
      const buttons = el("div", { class: "buttons" });
      if (p.change) buttons.appendChild(actionButton(COPY.APPROVE, titleId, () => act(p.id, "approve", p.hash, COPY.CHANGE_APPROVED)));
      buttons.appendChild(actionButton(COPY.REJECT, titleId, () => act(p.id, "reject", p.hash, COPY.CHANGE_REJECTED)));
      li.appendChild(buttons);
      return li;
    });
    ui.pendingList.replaceChildren(...(items.length ? items : [el("li", { class: "empty" }, COPY.NO_PENDING)]));

    const undoHash = new Map((Array.isArray(c.undoable) ? c.undoable : []).map((u) => [u.id, u.hash]));
    const log = (Array.isArray(c.log) ? c.log : []).slice().reverse();
    const seen = new Set();
    const lines = log.filter((e) => !seen.has(e.id) && seen.add(e.id)).slice(0, LOG_LIMIT).map((e) => {
      const li = el("li", {});
      const textId = `g${++seq}`;
      const title = e.change ? COPY.CHANGE_TITLE[e.change.kind] ?? "" : "";
      li.appendChild(el("span", { id: textId }, `${COPY.LOG_STATUS[e.status] ?? ""}: ${title} ${keyOf(e.change)}`.trim()));
      li.appendChild(el("span", { class: "meta" }, ` ${COPY.ACTOR[e.actor] ?? ""} · ${when(e.at)}`));
      if (e.status === "applied" && undoHash.has(e.id)) {
        li.appendChild(actionButton(COPY.UNDO, textId, () => act(e.id, "undo", undoHash.get(e.id), COPY.CHANGE_UNDONE)));
      }
      return li;
    });
    ui.logList.replaceChildren(...(lines.length ? lines : [el("li", { class: "empty" }, COPY.NO_LOG)]));
  }

  async function loadChanges() {
    const r = await call("GET", "/api/changes");
    if (!r || dead) return;
    if (r.status !== 200) {
      ui.pendingList.replaceChildren(el("li", { class: "empty" }, errorText(r.json)));
      return;
    }
    renderChanges(r.json);
  }

  // ---------- start ----------
  async function start() {
    const search = String(env.location.search ?? "");
    const code = new URLSearchParams(search).get("code");
    // the code is single use: never leave it in the address bar, history or a bookmark, whatever happens next
    if (search !== "") env.history.replaceState(null, "", "/");
    if (!code) {
      fatal(COPY.SESSION_NEEDED);
      return;
    }
    say(COPY.LOADING);
    let res;
    try {
      res = await env.fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    } catch {
      fatal(COPY.RELAUNCH);
      return;
    }
    let j = null;
    if (res.ok) {
      try {
        j = await res.json();
      } catch {
        j = null;
      }
    }
    if (!j || typeof j.token !== "string" || j.token === "") {
      fatal(COPY.LINK_USED);
      return;
    }
    token = j.token;
    buildShell();
    env.window.addEventListener("pagehide", hideAll);
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "hidden") hideAll();
    });
    say("");
    await Promise.all([loadState(), loadChanges()]);
  }

  return { start, saveAll };
}

if (typeof document !== "undefined" && typeof window !== "undefined" && document.getElementById("app")) {
  createApp({
    document,
    window,
    location: window.location,
    history: window.history,
    fetch: (u, i) => window.fetch(u, i),
    setTimeout: (f, ms) => window.setTimeout(f, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  }).start();
}
