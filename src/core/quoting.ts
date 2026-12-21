// Value quoting: turn a raw value into text that can follow `KEY=` in a dotenv file.
//
// Docker parity: never `export`; quote values with spaces, `#` or `"` using single quotes;
// never silently alter a value. Every candidate form is verified read-only against
// @env-spec/parser (the real varlock parser) and against the line editor before it is returned.

import { ParsedEnvSpecStaticValue, parseEnvSpecDotEnvFile } from "@env-spec/parser";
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
    const z = items[1]!.value;
    if (!(z instanceof ParsedEnvSpecStaticValue) || String(z.value) !== "1") return null;
    const v = items[0]!.value;
    if (v === undefined) return "";
    return v instanceof ParsedEnvSpecStaticValue ? String(v.value) : null;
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

export function encodeValue(value: string): EncodedValue {
  const fallback: EncodedValue = {
    text: `"${value.replaceAll('"', '\\"')}"`,
    misreadBy: [...ALL],
    representable: false,
  };
  if (/[\r\n]/.test(value)) return fallback;
  for (const form of FORMS) {
    if (!form.applies(value)) continue;
    const text = form.wrap(value);
    if (parserReads(text) === value && editorAccepts(text)) {
      return { text, misreadBy: [...form.misreadBy], representable: true };
    }
  }
  return fallback;
}
