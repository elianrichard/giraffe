// The ONE place that decides how a parsed value is compared. Both the value encoder (quoting.ts)
// and the write guard (guarded-write.ts) use it, so they can never disagree about what
// "the parser reads exactly this" means.
//
// Read-only use of @env-spec/parser: never its serializer or `toString`.

import {
  ParsedEnvSpecArrayLiteral,
  ParsedEnvSpecFunctionArgs,
  ParsedEnvSpecFunctionCall,
  ParsedEnvSpecKeyValuePair,
  ParsedEnvSpecObjectLiteral,
  ParsedEnvSpecStaticValue,
} from "@env-spec/parser";

/**
 * The text a static value reads as, or null when the node is not static or has no text. A missing
 * value (`KEY=`) reads as "". Compared through String() because the parser coerces `true`, `007`, `1.0`.
 * A JS `undefined` value (the bare word `undefined`) has NO text: it is not the string "undefined".
 */
export function staticText(node: unknown): string | null {
  if (node === undefined) return "";
  if (!(node instanceof ParsedEnvSpecStaticValue)) return null;
  // The resolved value (what varlock hands to the app), not the raw text: `"a\\nb"` resolves to a newline.
  return node.value === undefined ? null : String(node.unescapedValue);
}

/** Thrown for a node kind this module does not know how to compare; the guard treats it as a mismatch. */
export class UnknownNodeError extends Error {
  constructor() {
    super("unknown parsed node kind");
    this.name = "UnknownNodeError";
  }
}

export type Shape = string | Shape[];

/**
 * A plain, comparable description of a parsed value: static text, or node kind plus arguments,
 * recursively. Function calls (`exec(...)`, `ref(...)`, `${X}`) are never skipped and never
 * stringified through the parser.
 */
export function valueShape(node: unknown): Shape {
  // Type-aware: `@sensitive="false"` (string) and `@sensitive=false` (boolean) must differ.
  if (node === undefined) return ["s", "string", ""];
  if (node instanceof ParsedEnvSpecStaticValue) {
    // Raw value, quote kind AND resolved value: a quote rewrite changes what the app receives.
    return ["s", typeof node.value, node.data.quote ?? "", String(node.value), String(node.unescapedValue)];
  }
  if (node instanceof ParsedEnvSpecFunctionCall) return ["f", node.name, valueShape(node.data.args)];
  if (node instanceof ParsedEnvSpecFunctionArgs) return ["args", ...node.values.map(valueShape)];
  if (node instanceof ParsedEnvSpecArrayLiteral) return ["a", ...node.values.map(valueShape)];
  if (node instanceof ParsedEnvSpecObjectLiteral) return ["o", ...node.values.map(valueShape)];
  if (node instanceof ParsedEnvSpecKeyValuePair) return ["kv", node.key, valueShape(node.value)];
  throw new UnknownNodeError();
}
