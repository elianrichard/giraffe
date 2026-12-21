# Task 10 report
Status: DONE. RED recorded (test import of missing src/core/example.ts + src/cli/example.ts failed, "no tests"). GREEN: 21 new tests; full suite 455 pass; tsc clean.
Mutations (edit+revert): removing `item.sensitive` guard -> 2 failures; disabling the no-clobber check -> 2 failures.
Design: schema-only content; sensitive keys always `KEY=`; non-sensitive @example via encodeValue (empty if unrepresentable); duplicate keys deduped; new resolveExamplePath in project.ts (resolveCreatablePath untouched); header check reads only first header-length bytes; fixed-text CLI.
Concerns: header detection is a byte-prefix match (no BOM tolerance, so a BOM'd generated file counts as hand-written -> needs --force); file mode 0o644 (committed file).
