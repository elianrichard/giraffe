// A minimal DOM stand-in for running src/ui/public/app.js in node (no jsdom: no new dependency). It implements only
// the subset of the DOM the page uses; anything else is absent, so the page cannot quietly start using innerHTML,
// insertAdjacentHTML or storage APIs without these tests failing.

type Listener = (ev: FakeEvent) => unknown;

export interface FakeEvent {
  type: string;
  target?: FakeElement;
  defaultPrevented: boolean;
  preventDefault(): void;
  clipboardData?: { getData(t: string): string };
  dataTransfer?: { getData(t: string): string };
  key?: string;
}

export function makeEvent(type: string, extra: Partial<FakeEvent> = {}): FakeEvent {
  const ev: FakeEvent = {
    type,
    defaultPrevented: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    ...extra,
  };
  return ev;
}

const REFLECTED = ["id", "type", "class"] as const;

export class FakeElement {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  #text = "";
  readonly listeners = new Map<string, Listener[]>();
  value = "";
  focused = false;
  doc: FakeDocument;

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase();
    this.doc = doc;
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.attrs.set("id", String(v));
  }
  get type(): string {
    return this.attrs.get("type") ?? "";
  }
  set type(v: string) {
    this.attrs.set("type", String(v));
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", String(v));
  }
  get hidden(): boolean {
    return this.attrs.has("hidden");
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set("hidden", "");
    else this.attrs.delete("hidden");
  }
  get disabled(): boolean {
    return this.attrs.has("disabled");
  }
  set disabled(v: boolean) {
    if (v) this.attrs.set("disabled", "");
    else this.attrs.delete("disabled");
  }

  setAttribute(name: string, value: string): void {
    const n = name.toLowerCase();
    if (n.startsWith("on") || n === "style") throw new Error(`the page must not set ${n} attributes`);
    this.attrs.set(n, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  appendChild(c: FakeElement): FakeElement {
    if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  append(...cs: FakeElement[]): void {
    for (const c of cs) this.appendChild(c);
  }
  replaceChildren(...cs: FakeElement[]): void {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.#text = "";
    for (const c of cs) this.appendChild(c);
  }
  remove(): void {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
    this.parentNode = null;
  }

  get textContent(): string {
    return this.#text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.#text = String(v ?? "");
  }

  addEventListener(type: string, fn: Listener): void {
    const l = this.listeners.get(type) ?? [];
    l.push(fn);
    this.listeners.set(type, l);
  }
  /** Fires listeners like a browser would (target set); a disabled control gets no click. */
  async fire(type: string, extra: Partial<FakeEvent> = {}): Promise<FakeEvent> {
    const ev = makeEvent(type, { target: this, ...extra });
    if (type === "click" && this.disabled) return ev;
    for (const fn of this.listeners.get(type) ?? []) await fn(ev);
    // a click on a submit button submits its form
    if (type === "click" && this.tagName === "BUTTON" && (this.getAttribute("type") ?? "submit") === "submit") {
      let p = this.parentNode;
      while (p && p.tagName !== "FORM") p = p.parentNode;
      if (p) await p.fire("submit");
    }
    return ev;
  }
  focus(): void {
    this.doc.activeElement = this;
    this.focused = true;
  }

  /** Depth-first list of this element and its descendants. */
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
}

export class FakeDocument {
  readonly root: FakeElement;
  activeElement: FakeElement | null = null;
  visibilityState: "visible" | "hidden" = "visible";
  readonly listeners = new Map<string, Listener[]>();
  title = "giraffe";

  constructor() {
    this.root = new FakeElement("body", this);
    // what index.html provides
    const app = this.createElement("main");
    app.id = "app";
    const status = this.createElement("div");
    status.id = "status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    this.root.append(app, status);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  getElementById(id: string): FakeElement | null {
    return this.root.all().find((e) => e.id === id) ?? null;
  }
  addEventListener(type: string, fn: Listener): void {
    const l = this.listeners.get(type) ?? [];
    l.push(fn);
    this.listeners.set(type, l);
  }
  async fire(type: string): Promise<void> {
    for (const fn of this.listeners.get(type) ?? []) await fn(makeEvent(type));
  }
  /** Elements by tag name (upper or lower case). */
  byTag(tag: string): FakeElement[] {
    return this.root.all().filter((e) => e.tagName === tag.toUpperCase());
  }
  /** Buttons whose text is exactly `text`. */
  buttons(text: string): FakeElement[] {
    return this.byTag("button").filter((b) => b.textContent === text);
  }
  text(): string {
    return this.root.textContent;
  }
}

export class FakeWindow {
  readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener): void {
    const l = this.listeners.get(type) ?? [];
    l.push(fn);
    this.listeners.set(type, l);
  }
  async fire(type: string): Promise<void> {
    for (const fn of this.listeners.get(type) ?? []) await fn(makeEvent(type));
  }
}

export interface FetchCall {
  url: string;
  init: { method?: string; headers?: Record<string, string>; body?: string; [k: string]: unknown };
}

export interface FakeReply {
  status: number;
  json?: unknown;
}

/** A scripted fetch: `route(method, path)` answers, or a function decides. Records every call. */
export function fakeFetch(answer: (method: string, path: string, body: unknown) => FakeReply | Promise<FakeReply> | "reject") {
  const calls: FetchCall[] = [];
  const fn = async (url: string, init: FetchCall["init"] = {}) => {
    calls.push({ url, init });
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const r = await answer(init.method ?? "GET", url, body);
    if (r === "reject") throw new TypeError("Failed to fetch");
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.json,
    };
  };
  return { fn, calls };
}

export function fakeTimers() {
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    setTimeout: (fn: () => void, ms: number) => {
      const id = next++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      pending.delete(id);
    },
    /** Runs every pending timer once. */
    runAll: () => {
      const all = [...pending.values()];
      pending.clear();
      for (const t of all) t.fn();
    },
    pending,
  };
}

export const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
