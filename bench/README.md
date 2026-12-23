# Benchmarks

Timing lives here and only ever warns. The hard gates (dependency count, package size, import graphs, what `--version`
loads) are deterministic tests in `test/repo/budget.test.ts` and run with `npm test`. Nothing in this directory is
published: the package holds only `dist/`.

## Run

```sh
npm run bench                             # build, then everything (about 40 seconds on the machine below)
npm run bench -- --sizes 500,5000         # skip the 50,000-file project
npm run bench -- --json result.json       # also write the numbers as JSON
npx vitest bench --run                    # only the in-process paths
```

The scripts are TypeScript run directly by Node, which needs Node 22.18 or later.

| File | What it does |
|---|---|
| `run.ts` | the harness: `--version`, `check` on three project sizes, peak memory, then the two below |
| `mcp-latency.ts` | starts `giraffe mcp` over stdio, times `initialize` plus the first `list_env`, and reads its memory |
| `in-process.bench.ts` | `vitest bench`: `list_env` with 500 variables, and a form save over HTTP |
| `generate-fixtures.ts` | `generateRepo(dir, files)`: a deterministic fake project with placeholder values |
| `compare.ts` | compares a result with the median of recent `main` runs |

CLI timings use `hyperfine --warmup 3 --runs 30` when hyperfine is on `PATH`. When it is not, the harness prints that it
skipped hyperfine and uses a plain spawn loop: 1 warm-up, then 20 runs (`--version`), 10 runs (500 and 5,000 files) or
5 runs (50,000 files). With so few runs, p95 is close to the slowest run. Nothing is ever installed or downloaded.

The generated projects include shell files that use `${X}`, but the scanner does not read shell files, so they only add
directory entries.

## First baseline (2026-12-23)

macOS (darwin arm64), Apple M5, 24 GB, Node v22.23.2. hyperfine was not installed: **the CLI rows come from the fallback loop**.

| Metric | p50 | p95 | Runs | Measured with |
|---|---|---|---|---|
| `giraffe --version` | 19.7 ms | 21.1 ms | 20 | fallback loop |
| `giraffe check`, 500 files | 94.5 ms | 96.7 ms | 10 | fallback loop |
| `giraffe check`, 5,000 files | 157.8 ms | 159.3 ms | 10 | fallback loop |
| `giraffe check`, 50,000 files | 969.2 ms | 1042.6 ms | 5 | fallback loop |
| MCP cold start to first `list_env` | 131.4 ms | 133.2 ms | 20 | `mcp-latency.ts` |
| `list_env` over stdio, 500 variables | 16.4 ms | 19.0 ms | 100 | `mcp-latency.ts` |
| `list_env` in process, 500 variables | 16.8 ms | 20.1 ms | 100 | `vitest bench` |
| UI form save | 32.6 ms | 47.7 ms | 100 | `vitest bench` |

| Memory (one reading each) | Resident | Budget |
|---|---|---|
| `check` peak, 500 / 5,000 / 50,000 files | 80.5 / 82.4 / 111.0 MB | 300 MB at 50,000 |
| MCP server, 10 s after its first `list_env` | 70.4 MB | 80 MB |
| MCP server, right after 100 more `list_env` calls | 194.9 MB | none |

Every time is under the spec's ceiling. Memory after a burst is not idle memory, but it does not always fall back
quickly: in separate probes the server was at 77 MB ten seconds after 500 calls, and still at 156 MB ten seconds after
100 calls. So the idle budget is met after light use, not after every burst.

## In CI

The `bench` job in `.github/workflows/ci.yml` is `continue-on-error` and must not be made a required check.

- On a push to `main` it runs the harness and appends the p50 values to a history file of at most 20 runs, kept in the
  GitHub Actions cache.
- On a pull request it restores `main`'s history and prints a `::warning` for each metric more than 1.25 times the
  median. With fewer than 3 past runs it says there is not enough history. It never fails the job.

Verified locally: the harness with the fallback loop, and `compare.ts` (`test/bench/compare.test.ts`).

**Not verified, because the workflow cannot run locally:** the job itself, installing hyperfine with apt, the harness's
hyperfine path, and saving and restoring the cache. The 1.25 threshold is a guess until there are runs to calibrate it.

Known limits: GitHub drops caches that go unused for a while, so the history can restart from empty; two pushes to
`main` close together can lose one entry; and hosted runners vary in hardware, which the median only softens.
