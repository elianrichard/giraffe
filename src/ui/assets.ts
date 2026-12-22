// The browser page's static files (src/ui/public), read once into memory when the first UI server starts. server.ts
// serves them from a fixed map (it imports no fs). The build copies public/ next to this module
// (package.json "build"), so the same relative URL works from src/ (tests) and dist/ (the package).
// Read lazily, never at import: `giraffe set` imports the CLI, which imports this module, and must not need the page.
import { readFileSync } from "node:fs";

export interface Asset {
  readonly type: string;
  readonly body: Buffer;
}

const FILES: ReadonlyArray<readonly [path: string, file: string, type: string]> = [
  ["/", "index.html", "text/html; charset=utf-8"],
  ["/app.js", "app.js", "text/javascript; charset=utf-8"],
  ["/app.css", "app.css", "text/css; charset=utf-8"],
];

let cache: ReadonlyMap<string, Asset> | undefined;

/** The three page files keyed by URL path. Throws if any is missing (startUi then fails rather than serving nothing). */
export function pageAssets(): ReadonlyMap<string, Asset> {
  if (!cache) {
    cache = new Map(FILES.map(([p, file, type]) => [p, Object.freeze({ type, body: readFileSync(new URL(`./public/${file}`, import.meta.url)) })]));
  }
  return cache;
}
