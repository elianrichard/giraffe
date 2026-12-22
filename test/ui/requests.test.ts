import { describe, expect, it } from "vitest";
import { InvalidRequestKeysError, RequestNotFoundError, RequestStore, RequestStoreFullError } from "../../src/ui/requests.js";

describe("RequestStore", () => {
  it("create returns distinct url-safe ids of at least 128 bits", () => {
    const s = new RequestStore();
    const ids = new Set(Array.from({ length: 50 }, () => s.create(["A"])));
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(Buffer.from(id, "base64url").length).toBeGreaterThanOrEqual(16);
    }
  });

  it("validates keys with a typed error", () => {
    const s = new RequestStore();
    const bad: unknown[] = [[], "A", null, undefined, [""], [1], ["a".repeat(129)], Array.from({ length: 101 }, (_, i) => `K${i}`), [["A"]]];
    for (const keys of bad) expect(() => s.create(keys as string[])).toThrow(InvalidRequestKeysError);
    expect(() => s.create(["a".repeat(128)])).not.toThrow();
    expect(() => s.create(Array.from({ length: 100 }, (_, i) => `K${i}`))).not.toThrow();
  });

  it("keys() returns a copy for a live id and undefined otherwise", () => {
    const s = new RequestStore();
    const id = s.create(["A", "B"]);
    const k = s.keys(id)!;
    expect(k).toEqual(["A", "B"]);
    k.push("C");
    expect(s.keys(id)).toEqual(["A", "B"]);
    expect(s.keys("nope")).toBeUndefined();
  });

  it("markSet only affects keys of that request and ignores unknowns", async () => {
    const s = new RequestStore();
    const a = s.create(["A"]);
    const b = s.create(["B"]);
    s.markSet(a, "B"); // not a key of a
    s.markSet("unknown", "A");
    s.markSet(b, "B");
    expect(await s.await(a, 0)).toEqual({ A: "not set" });
    expect(await s.await(b, 0)).toEqual({ B: "set" });
  });

  it("await resolves as soon as all keys are set, or at the timeout with the rest 'not set'", async () => {
    const s = new RequestStore();
    const id = s.create(["A", "B"]);
    const p = s.await(id, 10_000);
    s.markSet(id, "A");
    let resolved = false;
    void p.then(() => (resolved = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);
    s.markSet(id, "B");
    expect(await p).toEqual({ A: "set", B: "set" });
    // timeout path
    const id2 = s.create(["X", "Y"]);
    s.markSet(id2, "X");
    const t0 = Date.now();
    expect(await s.await(id2, 30)).toEqual({ X: "set", Y: "not set" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    // already complete: immediate, and repeatable
    expect(await s.await(id, 10_000)).toEqual({ A: "set", B: "set" });
  });

  it("several awaiters are all released", async () => {
    const s = new RequestStore();
    const id = s.create(["A"]);
    const ps = [s.await(id, 10_000), s.await(id, 10_000)];
    s.markSet(id, "A");
    expect(await Promise.all(ps)).toEqual([{ A: "set" }, { A: "set" }]);
  });

  it("unknown and expired ids reject with the same error (no oracle)", async () => {
    let t = 0;
    const s = new RequestStore({ now: () => t, ttlMs: 1000 });
    const id = s.create(["A"]);
    t = 1000;
    const errs = await Promise.all([s.await("unknown", 0).catch((e) => e), s.await(id, 0).catch((e) => e)]);
    expect(errs[0]).toBeInstanceOf(RequestNotFoundError);
    expect(errs[1]).toBeInstanceOf(RequestNotFoundError);
    expect(errs[0].message).toBe(errs[1].message);
    expect(s.keys(id)).toBeUndefined();
  });

  it("expires after the lifetime cap and caps await timeouts to it", async () => {
    const t = 0;
    const s = new RequestStore({ now: () => t, ttlMs: 50 });
    const id = s.create(["A"]);
    const t0 = Date.now();
    await s.await(id, 10 ** 9); // capped to 50 ms, not 11 days
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("limits live requests and never evicts a pending one", () => {
    const s = new RequestStore({ maxLive: 2 });
    s.create(["A"]);
    s.create(["B"]);
    expect(() => s.create(["C"])).toThrow(RequestStoreFullError);
  });

  it("keeps a completed request readable for the retention window, then evicts it only when the store is full", async () => {
    let t = 0;
    const s = new RequestStore({ now: () => t, maxLive: 2, completedRetentionMs: 1000 });
    const a = s.create(["A"]);
    s.create(["B"]); // stays pending
    s.markSet(a, "A");
    expect(() => s.create(["C"])).toThrow(RequestStoreFullError); // completed but still retained: not evictable
    expect(await s.await(a, 0)).toEqual({ A: "set" }); // a later await still says "set", never "unknown"
    t = 999;
    expect(() => s.create(["C"])).toThrow(RequestStoreFullError);
    t = 1000;
    expect(() => s.create(["C"])).not.toThrow(); // completed AND past retention: evicted
    await expect(s.await(a, 0)).rejects.toBeInstanceOf(RequestNotFoundError);
    expect(s.hasPending()).toBe(true); // B was never touched
  });

  it("an await never outlives its request: it resolves at the request's end of life", async () => {
    let t = 0;
    const s = new RequestStore({ now: () => t, ttlMs: 1000 });
    const id = s.create(["A"]);
    t = 950; // 50 ms of life left
    const t0 = Date.now();
    expect(await s.await(id, 10 ** 9)).toEqual({ A: "not set" });
    expect(Date.now() - t0).toBeLessThan(1000); // not a full ttl (1000 ms) from the call, and not 10**9
    t = 1000;
    expect(s.hasPending()).toBe(false);
    s.markSet(id, "A"); // ignored: expired
    await expect(s.await(id, 0)).rejects.toBeInstanceOf(RequestNotFoundError);
  });

  it("rejects keys outside the env-name grammar (control, bidi, HTML, spaces, leading digit)", () => {
    const s = new RequestStore();
    for (const k of ["A B", "1A", "A-B", "A.B", "A\n", "A\u0000", "A\u202EB", "\u200BA", "<script>", "A\"B", "é", "A=B", "$A", "A\u00a0"]) {
      expect(() => s.create([k]), JSON.stringify(k)).toThrow(InvalidRequestKeysError);
    }
    expect(() => s.create(["A", "bad key"])).toThrow(InvalidRequestKeysError);
    for (const k of ["A", "_", "_a1", "API_KEY", "a".repeat(128)]) expect(() => s.create([k]), k).not.toThrow();
  });

  it("hasPending reflects unset live requests only", () => {
    let t = 0;
    const s = new RequestStore({ now: () => t, ttlMs: 100 });
    expect(s.hasPending()).toBe(false);
    const id = s.create(["A"]);
    expect(s.hasPending()).toBe(true);
    s.markSet(id, "A");
    expect(s.hasPending()).toBe(false);
    s.create(["B"]);
    expect(s.hasPending()).toBe(true);
    t = 100;
    expect(s.hasPending()).toBe(false);
  });

  it("never holds values: markSet takes no value and the record only carries 'set'/'not set'", async () => {
    const s = new RequestStore();
    const id = s.create(["A"]);
    expect(s.markSet.length).toBe(2);
    s.markSet(id, "A");
    expect(JSON.stringify(await s.await(id, 0))).toBe('{"A":"set"}');
  });
});

describe("RequestStore: Task 13 additions", () => {
  it("openRequests lists live requests that still have unset keys (ids and key names only)", () => {
    let t = 0;
    const s = new RequestStore({ now: () => t });
    const a = s.create(["A", "B"]);
    const b = s.create(["C"]);
    expect(s.openRequests()).toEqual([
      { id: a, keys: ["A", "B"], set: [] },
      { id: b, keys: ["C"], set: [] },
    ]);
    s.markSet(b, "C");
    s.markSet(a, "A");
    expect(s.openRequests()).toEqual([{ id: a, keys: ["A", "B"], set: ["A"] }]);
    t += 60 * 60 * 1000;
    expect(s.openRequests()).toEqual([]);
  });

  it("markKeySet marks the key in every live request that contains it, and returns how many", async () => {
    const s = new RequestStore();
    const a = s.create(["A", "B"]);
    const b = s.create(["A"]);
    const c = s.create(["C"]);
    expect(s.markKeySet("A")).toBe(2);
    expect(await s.await(b, 0)).toEqual({ A: "set" });
    expect(await s.await(a, 0)).toEqual({ A: "set", B: "not set" });
    expect(await s.await(c, 0)).toEqual({ C: "not set" });
    expect(s.markKeySet("Z")).toBe(0);
  });

  it("prototype-named keys are plain data in requests and await results (read with Object.hasOwn)", async () => {
    const s = new RequestStore();
    const id = s.create(["__proto__", "constructor"]);
    s.markKeySet("__proto__");
    const r = await s.await(id, 0);
    expect(Object.hasOwn(r, "__proto__")).toBe(true);
    expect(Object.hasOwn(r, "constructor")).toBe(true);
    expect(Object.getPrototypeOf(r)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(r, "__proto__")?.value).toBe("set");
    expect(Object.getOwnPropertyDescriptor(r, "constructor")?.value).toBe("not set");
    expect(Object.hasOwn(r, "toString")).toBe(false);
  });
});
