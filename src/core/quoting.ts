// Value quoting: turn a raw value into text that can follow `KEY=` in a dotenv file.
//
// Docker parity: never `export`; quote values with spaces, `#` or `"` using single quotes;
// never silently alter a value. Every candidate form is verified read-only against
// @env-spec/parser (the real varlock parser) and against the line editor before it is returned.

import { ParsedEnvSpecStaticValue, parseEnvSpecDotEnvFile } from "@env-spec/parser";
import { appendKey, findKeyLines, setLiteralValue } from "./line-editor.js";

export type Consumer = "varlock" | "compose" | "docker-run";

export interface EncodedValue {
  text: string;
  /** Consumers that read `text` differently from the value (e.g. docker run keeps quotes literally). */
  misreadBy: Consumer[];
  /** True only when varlock's parser reads `text` back as exactly the value and the line editor accepts it. */
  representable: boolean;
}

const ALL: Consumer[] = ["varlock", "compose", "docker-run"];

interface Form {
  wrap: (v: string) => string;
  misreadBy: (v: string) => Consumer[];
}

const FORMS: Form[] = [
  { wrap: (v) => v, misreadBy: () => [] },
  { wrap: (v) => `'${v}'`, misreadBy: () => ["docker-run"] },
  {
    wrap: (v) => `"${v.replaceAll('"', '\\"')}"`,
    misreadBy: (v) => (/[\\$]/.test(v) ? ["compose", "docker-run"] : ["docker-run"]),
  },
  { wrap: (v) => `\`${v}\``, misreadBy: () => ["compose", "docker-run"] },
];

const needsQuotes = (v: string): boolean => /[\s#"]/.test(v) || /^['`]/.test(v);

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
  // Docker parity wants single quotes, which cannot hold a `'`: no parity-safe form exists.
  if (value.includes("'") && needsQuotes(value)) return fallback;

  const quoted = needsQuotes(value) || value.includes("#");
  for (const form of quoted ? FORMS.slice(1) : FORMS) {
    const text = form.wrap(value);
    if (parserReads(text) === value && editorAccepts(text)) {
      return { text, misreadBy: form.misreadBy(value), representable: true };
    }
  }
  return fallback;
}
