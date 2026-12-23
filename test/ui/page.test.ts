// Static checks of the browser page (Task 13b): what the shell loads, what app.js and app.css may contain, that the
// server serves exactly these files, and that the page's copy is the copy in src/ui/copy.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as copy from "../../src/ui/copy.js";
import * as page from "../../src/ui/public/app.js";
import { MAX_BODY_BYTES } from "../../src/ui/server.js";
import { boot, closeAll } from "./harness.js";

const PUB = path.resolve("src/ui/public");
const read = (n: string) => fs.readFileSync(path.join(PUB, n), "utf8");
const stripJsComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

afterEach(closeAll);

describe("index.html", () => {
  it("loads only /app.css and /app.js, nothing else", () => {
    const html = read("index.html");
    const refs = [...html.matchAll(/\s(?:src|href|action|data|poster|srcset|formaction)\s*=\s*"([^"]*)"/gi)].map((m) => m[1]);
    expect(refs.sort()).toEqual(["/app.css", "/app.js"]);
    expect(html.match(/<script\b/gi)?.length).toBe(1);
    expect(html).toMatch(/<script type="module" src="\/app\.js"><\/script>/);
    expect(html.match(/<link\b/gi)?.length).toBe(1);
    expect(html).toMatch(/<link rel="stylesheet" href="\/app\.css">/);
    expect(html).not.toMatch(/https?:|\/\/[a-z]|<iframe|<object|<embed|<img|<base|<meta http-equiv/i);
  });

  it("has no inline script, no inline style, no event-handler attributes", () => {
    const html = read("index.html");
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(html).not.toMatch(/<style\b|\sstyle\s*=|\son[a-z]+\s*=|javascript:/i);
  });

  it("every <input> in the shell has a label, and there is an aria-live status region", () => {
    const html = read("index.html");
    for (const m of html.matchAll(/<input\b[^>]*\bid="([^"]+)"[^>]*>/gi)) expect(html).toContain(`for="${m[1]}"`);
    expect(html.match(/<input\b/gi)?.length ?? 0).toBe([...html.matchAll(/<input\b[^>]*\bid="/gi)].length);
    expect(html).toMatch(/id="status"[^>]*aria-live="polite"|aria-live="polite"[^>]*id="status"/);
    expect(html).toMatch(/<html lang="en">/);
  });
});

describe("app.js", () => {
  const src = () => stripJsComments(read("app.js"));

  it("never parses HTML or evaluates strings", () => {
    expect(src()).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|\bFunction\s*\(|DOMParser|createContextualFragment|srcdoc/);
    expect(src()).not.toMatch(/setTimeout\s*\(\s*["'`]/);
  });

  it("uses no storage, cookies or keep-alive pings", () => {
    expect(src()).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|caches\.|serviceWorker|setInterval|sendBeacon|\/api\/ping/);
  });

  it("calls only same-origin /api paths with plain fetch (no mode, no credentials option)", () => {
    const s = src();
    expect(s).not.toMatch(/https?:\/\/|wss?:|XMLHttpRequest|EventSource|WebSocket|import\s*\(/);
    expect(s).not.toMatch(/\bmode\s*:|credentials\s*:|referrerPolicy|keepalive/);
    for (const m of s.matchAll(/["'`](\/[^"'`]*)["'`]/g)) expect(m[1], m[1]).toMatch(/^\/(api\/[a-z/]*)?$/);
  });

  it("never logs (no console)", () => {
    expect(src()).not.toMatch(/\bconsole\./);
  });

  it("does not set style attributes or inline styles", () => {
    expect(src()).not.toMatch(/\.style\b|["']style["']|cssText/);
  });
});

describe("app.css", () => {
  it("never hides the aria-live status region (an absent live region is not announced)", () => {
    const css = read("app.css").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (/\.status\b|#status\b/.test(m[1]!)) expect(m[2], m[1]).not.toMatch(/display\s*:\s*none|visibility\s*:\s*hidden|content-visibility/);
    }
    expect(read("index.html")).not.toMatch(/id="status"[^>]*hidden|hidden[^>]*id="status"/);
  });

  it("loads nothing (no url(), no @import) and has a visible focus style", () => {
    const css = read("app.css");
    expect(css).not.toMatch(/url\s*\(|@import|https?:|expression\s*\(/i);
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*(?!none)/);
  });
});

describe("the server serves exactly these files", () => {
  it("/ /app.js /app.css are the files in src/ui/public, byte for byte", async () => {
    const f = await boot();
    const shell = await f.call({ path: "/" });
    expect(shell.status).toBe(200);
    expect(shell.body).toBe(read("index.html"));
    expect((await f.call({ path: "/app.js" })).body).toBe(read("app.js"));
    expect((await f.call({ path: "/app.css" })).body).toBe(read("app.css"));
    expect((await f.call({ path: "/index.html" })).status).toBe(404);
    expect((await f.call({ path: "/app.d.ts" })).status).toBe(404);
  });
});

describe("copy: the page renders the strings in src/ui/copy.ts", () => {
  it("every fixed string the page carries equals copy.ts", () => {
    for (const [k, v] of Object.entries(page.COPY)) {
      expect(Object.hasOwn(copy, k), `copy.ts exports ${k}`).toBe(true);
      expect(v, k).toEqual((copy as Record<string, unknown>)[k]);
    }
    // the page carries every page-facing constant
    for (const k of [
      "HELPER", "SAVED", "QUOTING_WARNING", "EMPTY_VALUE_WARNING", "MANAGED", "MULTILINE_INPUT", "LINK_USED", "SESSION_NEEDED",
      "RELAUNCH", "LOADING", "SHOW", "HIDE", "SAVE_ANYWAY", "APPROVE", "REJECT", "UNDO", "PENDING_HEADING", "PENDING_HELP", "NO_PENDING",
      "LOG_HEADING", "NO_LOG", "CHANGE_APPROVED", "CHANGE_REJECTED", "CHANGE_UNDONE", "CHANGE_UNREADABLE", "VALUE_NOT_SAVABLE",
      "NO_REQUEST_HEADING", "SAVED_VALUE_LABEL", "SECRET_BADGE", "REQUESTED_BADGE", "UNDECLARED_BADGE", "INVALID_TYPE", "CHANGE_TITLE",
      "LOG_STATUS", "ACTOR", "PAGE_FAILED", "PAGE_CONCURRENT", "PAGE_CHANGE_NOT_FOUND", "PAGE_SCHEMA_CONCURRENT",
    ]) {
      expect(Object.hasOwn(page.COPY, k), `page carries ${k}`).toBe(true);
    }
  });

  it("heading, save button and masked text match copy.ts", () => {
    for (const n of [1, 2, 3, 10]) {
      expect(page.heading(n)).toBe(copy.heading(n));
      expect(page.saveButton(n)).toBe(copy.saveButton(n));
    }
    expect(page.heading(2)).toBe("Claude needs 2 values");
    expect(page.heading(1)).toBe("Claude needs 1 value");
    expect(page.saveButton(2)).toBe("Save 2 values");
    for (const m of [
      { state: "unset" },
      { state: "set" },
      { state: "set", length: 40, last4: "wxyz" },
      { state: "set", lengthRange: "<8" },
      { state: "set", lengthRange: "8-15" },
      { state: "set", lengthRange: "16-19" },
      { state: "set", length: 3, full: "abc" },
    ] as const) {
      expect(page.maskedText(m), JSON.stringify(m)).toBe(copy.maskedText(m));
    }
  });

  it("the plan's exact strings are unchanged", () => {
    expect(page.COPY.HELPER).toBe("Claude is told whether each is set. For a secret it also sees the length (a range if it is under 20 characters) and, for long ones, the last 4 characters. Values that are not secret are shown to Claude in full.");
    expect(page.COPY.SAVED).toBe("Saved. Claude can continue.");
    expect(page.COPY.MANAGED).toBe("Managed by varlock. Change it in your .env.schema.");
    for (const v of Object.values(copy)) {
      if (typeof v === "string") {
        expect(v).not.toMatch(/\boops\b/i);
        expect(v).not.toMatch(/^Error\b/);
      }
    }
  });
});

describe("INVALID_VALUE (carry from Task 13 rounds 3-4)", () => {
  it("says editing keys are not supported in giraffe set, and still names control characters", () => {
    expect(copy.INVALID_VALUE).toContain("control character");
    expect(copy.INVALID_VALUE).toMatch(/cursor and editing keys other than Backspace and Ctrl-U are not supported/i);
    expect(copy.INVALID_VALUE).toMatch(/Type or paste the value again\./);
    expect(copy.INVALID_VALUE).toMatch(/Nothing was saved\.$/);
  });
});

describe("diff lines (fix round 1, I4)", () => {
  it("set-constraint: a non-type decorator is additive (no before-line); a @type replacement shows the current type", () => {
    const entry = { key: "API_KEY", type: "string", sensitive: true };
    expect(page.diffLines({ kind: "set-constraint", key: "API_KEY", decorator: "@required" }, entry)).toEqual(["+ API_KEY @required"]);
    expect(page.diffLines({ kind: "set-constraint", key: "API_KEY", decorator: "@type=url" }, entry)).toEqual(["- API_KEY @type=string", "+ API_KEY @type=url"]);
    expect(page.diffLines({ kind: "set-constraint", key: "API_KEY", decorator: "@type=url" }, undefined)).toEqual(["+ API_KEY @type=url"]);
  });

  it("set-sensitive: the before-line is the entry's real sensitivity, absent when unknown or unchanged", () => {
    const c = { kind: "set-sensitive", key: "K", sensitive: false };
    expect(page.diffLines(c, { key: "K", sensitive: true })).toEqual(["- K @sensitive=true", "+ K @sensitive=false"]);
    expect(page.diffLines(c, { key: "K", sensitive: false })).toEqual(["+ K @sensitive=false"]);
    expect(page.diffLines(c, undefined)).toEqual(["+ K @sensitive=false"]);
  });
});

describe("password managers (fix round 1, I2)", () => {
  it("app.js creates no <form>, no submit button, no autocomplete=new-password, and pins the opt-out attributes", () => {
    const js = stripJsComments(read("app.js"));
    expect(js).not.toMatch(/el\(\s*"form"|createElement\(\s*"form"|"submit"|new-password/);
    for (const a of ['"data-1p-ignore": "true"', '"data-lpignore": "true"', '"data-bwignore": "true"', '"data-form-type": "other"', 'autocomplete: "off"']) {
      expect(js).toContain(a);
    }
    expect(js).not.toMatch(/el\(\s*"output"/);
  });
});

describe("request size: the page refuses only what the server's body gate would refuse", () => {
  it("the page's body limit is the server's MAX_BODY_BYTES", () => {
    expect(page.MAX_BODY_BYTES).toBe(MAX_BODY_BYTES);
  });

  it("the largest value the page accepts (128-character key, worst-case escaping) is not 413; one more is refused by both", async () => {
    const f = await boot();
    const token = await f.login();
    const key = "K".repeat(128);
    for (const unit of ["x", "\\", '"', "\u0001", "é", "😀"]) {
      let n = 0;
      // largest repeat count the page accepts
      let lo = 0, hi = 70_000;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (page.valueProblem(unit.repeat(mid), key) === null) lo = mid;
        else hi = mid - 1;
      }
      n = lo;
      expect(page.valueProblem(unit.repeat(n + 1), key), `${JSON.stringify(unit)} n+1`).toBe(page.COPY.VALUE_NOT_SAVABLE);
      const ok = await f.post("/api/value", { key, value: unit.repeat(n), acknowledged: true }, { "X-Giraffe-Token": token });
      expect(ok.status, `${JSON.stringify(unit)} x ${n}`).not.toBe(413);
      // the boundary is tight for plain ASCII: one more character is what the gate refuses
      if (unit === "x") {
        const over = await f
          .post("/api/value", { key, value: unit.repeat(n + 1), acknowledged: true }, { "X-Giraffe-Token": token })
          .then((r) => r.status)
          .catch(() => 413);
        expect(over).toBe(413);
      }
    }
  });
});

describe("gate errors", () => {
  it("the page knows every generic error string the server's gate can send (rendered as fixed copy instead)", () => {
    const src = fs.readFileSync(path.resolve("src/ui/server.ts"), "utf8");
    const block = /const ERR = \{([\s\S]*?)\n\}/.exec(src)![1]!;
    const strings = [...block.matchAll(/\[\d{3}, "([^"]+)"\]/g)].map((m) => m[1]);
    expect(strings.length).toBeGreaterThan(5);
    expect([...page.GATE_ERRORS].sort()).toEqual(strings.sort());
  });
});
