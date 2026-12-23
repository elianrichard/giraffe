// The project's three runtime dependencies (spec: "runtime dependencies stay at exactly three"). One list, asserted by
// both test/repo/policy.test.ts and test/repo/budget.test.ts, so the two gates cannot drift apart.
export const RUNTIME_DEPENDENCIES: readonly string[] = ["@env-spec/parser", "@modelcontextprotocol/sdk", "zod"];
