import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compare, HISTORY_LIMIT, median, record } from "../../bench/compare.js";

describe("rolling median comparison", () => {
  it("median of odd, even and empty lists", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("warns only above the threshold over the median, and never without enough history", () => {
    const h = [{ a: 100 }, { a: 110 }, { a: 1000 }]; // one outlier does not move the median (110)
    expect(compare({ a: 137 }, h)).toEqual([]);
    expect(compare({ a: 138 }, h)).toEqual([{ metric: "a", value: 138, median: 110, runs: 3 }]);
    expect(compare({ a: 9999 }, h.slice(0, 2))).toEqual([]);
    expect(compare({ fresh: 9999 }, h)).toEqual([]);
  });

  it("keeps the newest runs, up to the limit", () => {
    let h: Record<string, number>[] = [];
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) h = record(h, { a: i });
    expect(h).toHaveLength(HISTORY_LIMIT);
    expect(h.at(-1)).toEqual({ a: HISTORY_LIMIT + 4 });
  });
});

describe("compare.ts command line", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "giraffe-cmp-"));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.resolve("bench/compare.ts"), ...args], { encoding: "utf8" });

  it("prints a warning annotation and still exits 0; --record appends to the history", () => {
    const hist = path.join(tmp, "h", "history.json");
    const res = path.join(tmp, "r.json");
    fs.writeFileSync(res, JSON.stringify({ metrics: { "version p50 ms": 100 } }));
    for (let i = 0; i < 3; i++) expect(cli("--history", hist, "--record", res).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(hist, "utf8"))).toHaveLength(3);
    fs.writeFileSync(res, JSON.stringify({ metrics: { "version p50 ms": 300 } }));
    const r = cli("--history", hist, res);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^::warning title=Benchmark::version p50 ms/m);
    expect(JSON.parse(fs.readFileSync(hist, "utf8"))).toHaveLength(3); // no --record: untouched
  });

  it("a missing or corrupt history is treated as empty", () => {
    const res = path.join(tmp, "r.json");
    fs.writeFileSync(res, JSON.stringify({ metrics: { a: 1 } }));
    const bad = path.join(tmp, "bad.json");
    fs.writeFileSync(bad, "{not json");
    for (const h of [bad, path.join(tmp, "none.json")]) {
      const r = cli("--history", h, res);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("not enough history");
    }
  });
});
