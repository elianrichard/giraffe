// Value quoting: turn a raw value into text that can follow `KEY=` in a dotenv file.
//
// Docker parity: never `export`; quote values with spaces, `#` or `"` using single quotes;
// never silently alter a value. Every candidate form is verified read-only against
// @env-spec/parser (the real varlock parser) and against the line editor before it is returned.

import { parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { staticText } from "./parse-compare.js";
import { appendKey, findKeyLines, setLiteralValue } from "./line-editor.js";

export type Consumer = "varlock" | "compose" | "docker-run";

export interface EncodedValue {
  /**
   * Text to put after `KEY=`. MUST NOT be written to a file when `representable` is false:
   * it is for display/warnings only (it can even make the real parser reject the whole file).
   */
  text: string;
  /** Consumers that read `text` differently from the value (e.g. docker run keeps quotes literally). */
  misreadBy: Consumer[];
  /** True only when varlock's parser reads `text` back as exactly the value and the line editor accepts it. */
  representable: boolean;
}

const ALL: Consumer[] = ["varlock", "compose", "docker-run"];

/** Candidate forms in order of preference; `applies` keeps each form to values it can hold literally. */
const FORMS: { applies: (v: string) => boolean; wrap: (v: string) => string; misreadBy: Consumer[] }[] = [
  { applies: (v) => !needsQuotes(v), wrap: (v) => v, misreadBy: [] },
  { applies: (v) => !v.includes("'"), wrap: (v) => `'${v}'`, misreadBy: ["docker-run"] },
  // Compose reads a double-quoted value literally when it has no `"`, `\`, `$`, backtick or newline.
  { applies: (v) => !/["\\$`\r\n]/.test(v), wrap: (v) => `"${v}"`, misreadBy: ["docker-run"] },
];

// `$` is always quoted: compose interpolates it in plain and double-quoted values ($$, ${, \$a ...).
const needsQuotes = (v: string): boolean => /[\s#"$]/.test(v) || /^['`]/.test(v);

/** What varlock's parser reads for K, or null when it errors, swallows/changes keys, or yields a non-static value. */
function parserReads(text: string): string | null {
  try {
    const items = parseEnvSpecDotEnvFile(`K=${text}\nZ=1\n`).configItems;
    if (items.map((i) => i.key).join() !== "K,Z") return null;
    if (staticText(items[1]!.value) !== "1") return null;
    return staticText(items[0]!.value);
  } catch {
    return null;
  }
}

function editorAccepts(text: string): boolean {
  try {
    const probe = Buffer.from("K=old\nZ=1\n");
    const set = setLiteralValue(probe, "K", text);
    appendKey(Buffer.from("Z=1\n"), "K", text);
    return findKeyLines(set.bytes, "K").length === 1 && findKeyLines(set.bytes, "Z").length === 1;
  } catch {
    return false;
  }
}

/**
 * Which consumers misread the display fallback `"..."` (only `"` escaped). Observed in Task 16 with docker 29.8.2 and
 * docker compose v5.5.0 (the varlock column is @env-spec/parser 0.6.4, varlock's parser, not the varlock CLI):
 *  - docker run --env-file keeps the quotes and the backslashes: always a misread.
 *  - compose, in double quotes, interpolates `$NAME` / `${...}`, turns `$$` into `$` and reads backslash escapes;
 *    it leaves `$` before a digit, a trailing `$` and backticks alone (`"it's $5"` and `"it's a \"test\""` read exactly).
 *  - varlock: whatever its parser reads back.
 * A value with a line break keeps all three (the fallback text itself breaks the line).
 */
function fallbackMisreadBy(value: string, text: string): Consumer[] {
  if (/[\r\n]/.test(value)) return [...ALL];
  const out: Consumer[] = [];
  if (parserReads(text) !== value) out.push("varlock");
  if (/\\/.test(value) || /\$[A-Za-z_{$]/.test(value)) out.push("compose");
  out.push("docker-run");
  return out;
}

export function encodeValue(value: string): EncodedValue {
  const fallback = (): EncodedValue => {
    const text = `"${value.replaceAll('"', '\\"')}"`;
    return { text, misreadBy: fallbackMisreadBy(value, text), representable: false };
  };
  if (/[\r\n]/.test(value)) return fallback();
  for (const form of FORMS) {
    if (!form.applies(value)) continue;
    const text = form.wrap(value);
    if (parserReads(text) === value && editorAccepts(text)) {
      return { text, misreadBy: [...form.misreadBy], representable: true };
    }
  }
  return fallback();
}
