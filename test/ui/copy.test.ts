// Fixed copy the page (Task 13b) and `giraffe set` render. Exact strings from the brief.
import { describe, expect, it } from "vitest";
import { NoSchemaError } from "../../src/core/project.js";
import * as copy from "../../src/ui/copy.js";

describe("copy", () => {
  it("has the exact brief strings", () => {
    expect(copy.heading(2)).toBe("Claude needs 2 values");
    expect(copy.heading(1)).toBe("Claude needs 1 value");
    expect(copy.HELPER).toBe("Claude is told whether each is set. For a secret it also sees the length (a range if it is under 20 characters) and, for long ones, the last 4 characters. Values that are not secret are shown to Claude in full.");
    expect(copy.saveButton(2)).toBe("Save 2 values");
    expect(copy.saveButton(1)).toBe("Save 1 value");
    expect(copy.SAVED).toBe("Saved. Claude can continue.");
    expect(copy.SAVED_NOT_DURABLE).toBe("Saved, but your system could not confirm it reached disk.");
    expect(copy.QUOTING_WARNING).toBe(
      "This value contains a space, # or quote. giraffe will quote it. `docker run --env-file` will read the quote marks as part of the value. Save anyway, or change the value.",
    );
    expect(copy.MANAGED).toBe("Managed by varlock. Change it in your .env.schema.");
    expect(copy.BUSY).toBe("giraffe is busy. Try again in a moment.");
    expect(copy.CONCURRENT).toBe("The file changed while saving. Reload and try again.");
    expect(copy.CANT_SAFELY_EDIT).toMatch(/^giraffe can't safely edit this file\./);
    expect(copy.NO_SCHEMA).toBe(new NoSchemaError(false).message);
    expect(copy.NO_SCHEMA_REFUSED).toBe(new NoSchemaError(true).message);
    expect(copy.duplicate("API_KEY", ".env", 3, 7)).toBe("API_KEY is defined more than once in .env (lines 3 and 7). Remove one, then try again.");
  });

  it("never says oops, a bare Error, or 'save failed' (WRITE_RESTORED leaves the file intact)", () => {
    const all = Object.values(copy).flatMap((v) => (typeof v === "string" ? [v] : typeof v === "function" ? [] : Object.values(v as Record<string, string>)));
    all.push(copy.heading(3), copy.saveButton(3), copy.duplicate("K", "f", 1, 2));
    expect(all.length).toBeGreaterThan(20);
    for (const s of all) {
      expect(s).not.toMatch(/oops/i);
      expect(s).not.toMatch(/^error\b|\berror:?$/i);
      expect(s).not.toMatch(/save failed/i);
    }
    expect(copy.WRITE_RESTORED).toMatch(/unchanged|as it was/);
  });

  it("every value-write refusal code and every schema change code has copy", () => {
    for (const code of [
      "INVALID_KEY", "INVALID_VALUE", "UNKNOWN_KEY", "MANAGED", "NOT_REPRESENTABLE", "NO_SCHEMA", "NO_SCHEMA_REFUSED",
      "UNREADABLE", "SCHEMA_UNREADABLE", "BUSY", "STATE_UNSAFE", "NOT_ALLOWED", "SPAN_DISHONEST", "VALIDATION_FAILED",
      "CONCURRENT_MODIFICATION", "WRITE_RESTORED", "RESTORE_FAILED", "SYMLINK_TARGET", "ORIGINAL_UNPARSEABLE", "READ_FAILED",
      "CANT_SAFELY_EDIT", "WRITE_FAILED", "FAILED",
    ]) {
      expect(typeof copy.VALUE_REFUSAL_COPY[code as keyof typeof copy.VALUE_REFUSAL_COPY], code).toBe("string");
    }
    expect(copy.VALUE_REFUSAL_COPY.SPAN_DISHONEST).toBe(copy.CANT_SAFELY_EDIT);
    expect(copy.VALUE_REFUSAL_COPY.ORIGINAL_UNPARSEABLE).toBe(copy.CANT_SAFELY_EDIT);
    expect(copy.VALUE_REFUSAL_COPY.CONCURRENT_MODIFICATION).toBe(copy.CONCURRENT);
    expect(copy.CHANGE_COPY.LOCKED).toBe(copy.BUSY);
    expect(copy.CHANGE_COPY.NOT_FOUND).toBe(copy.CHANGE_COPY.NOT_UNDOABLE); // unknown id and wrong state: same text
  });
});
