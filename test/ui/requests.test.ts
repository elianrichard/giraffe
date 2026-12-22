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
    let t = 0;
    const s = new RequestStore({ now: () => t, ttlMs: 50 });
    const id = s.create(["A"]);
    const t0 = Date.now();
    await s.await(id, 10 ** 9); // capped to 50 ms, not 11 days
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("limits live requests, evicting only completed ones", () => {
    const s = new RequestStore({ maxLive: 2 });
    const a = s.create(["A"]);
    s.create(["B"]);
    expect(() => s.create(["C"])).toThrow(RequestStoreFullError);
    s.markSet(a, "A"); // completed: evictable
    expect(() => s.create(["C"])).not.toThrow();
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
