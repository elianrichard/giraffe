// Fixed user-facing copy. The browser page (Task 13b) renders these strings, the API routes return them, and
// `giraffe set` prints them. Every error path uses one of these per code: never err.message, never a submitted value.
// No "oops", no bare "Error", and a failed write that left the file intact never says "save failed".

import type { SchemaChangeCode } from "../core/schema-edit.js";
import type { ValueWriteRefusal } from "../core/value-write.js";
import { GITIGNORE_CAPPED_NOTE } from "../core/project.js";

export const heading = (n: number) => (n === 1 ? "Claude needs 1 value" : `Claude needs ${n} values`);
export const HELPER = "Only you can see these. Claude is told whether each is set, plus the last 4 characters of long secrets.";
export const saveButton = (n: number) => (n === 1 ? "Save 1 value" : `Save ${n} values`);
export const SAVED = "Saved. Claude can continue.";
export const SAVED_NOT_DURABLE = "Saved, but your system could not confirm it reached disk.";
export const QUOTING_WARNING =
  "This value contains a space, # or quote. giraffe will quote it. `docker run --env-file` will read the quote marks as part of the value. Save anyway, or change the value.";
export const EMPTY_VALUE_WARNING = 'An empty value will be saved as "" so it overrides lower files. Save anyway?';
export const MANAGED = "Managed by varlock. Change it in your .env.schema.";
export const BUSY = "giraffe is busy. Try again in a moment.";
export const CONCURRENT = "The file changed while saving. Reload and try again.";
export const CANT_SAFELY_EDIT = "giraffe can't safely edit this file. Nothing was changed.";
export const UNREADABLE = "giraffe can't read one of your value files, so it changed nothing. Check the file and try again.";
export const SCHEMA_UNREADABLE = "giraffe can't read your .env.schema, so it changed nothing. Check that it parses, then try again.";
export const WRITE_RESTORED = "giraffe couldn't save this value. Your file is unchanged.";
export const WRITE_FAILED = "giraffe couldn't save this value. Your file is unchanged.";
export const RESTORE_FAILED =
  "giraffe couldn't finish saving and couldn't put the file back as it was. Check the file before you continue.";
export const SYMLINK_TARGET =
  "A value file here is a symbolic link, so giraffe won't write any value until it is a regular file. Nothing was changed.";
export const NOT_REPRESENTABLE =
  "giraffe can't save this value so every tool reads it the same way. Remove any line break, or avoid mixing quote marks with spaces, # or $. Nothing was saved.";
export const UNKNOWN_KEY = "giraffe doesn't know this key. Add it to your .env.schema first.";
export const INVALID_KEY = "That is not a valid key name. Use letters, digits and _, not starting with a digit.";
export const INVALID_VALUE =
  "This value can't be saved: it is longer than 64 KiB, or it contains a control character (such as a tab) or broken Unicode text. Nothing was saved.";
export const MULTILINE_INPUT = "The value had a line break, so giraffe did not save it. A value must be a single line. Nothing was saved.";
export const PASTE_INCOMPLETE = "The paste did not finish, so giraffe did not save it. Nothing was saved.";
export const LAUNCH_FAILED = "giraffe ui could not prepare the browser launch page safely, so it did not open your browser.";
export const SAVED_NOT_EFFECTIVE = "Saved, but another file overrides it. giraffe can't change which file wins.";
export const NOT_ALLOWED = "giraffe won't create a value file here: something that is not a regular file already has that name. Nothing was saved.";
export const STATE_UNSAFE = "giraffe's state folder (.giraffe) is not a plain folder of plain files, so it changed nothing.";
export const FAILED = "giraffe couldn't complete this. Reload and check before you try again.";
export const NO_VALUE = "This key has no value yet.";
export const NO_SCHEMA = 'No .env.schema found here or in any parent directory. Run "varlock init" to create one.';
export const NO_SCHEMA_REFUSED = "The .env.schema here resolves outside the project or is not a regular file, so giraffe will not use it.";
export const duplicate = (key: string, file: string, first: number, second: number) =>
  `${key} is defined more than once in ${file} (lines ${first} and ${second}). Remove one, then try again.`;

/** A case-variant or odd value-file name blocks writes and reveals (`file` is a label(), never a raw env name). */
export const oddValueFile = (file: string) => `giraffe found a value file it can't safely edit (${file}). Rename or remove it, then try again.`;

/** One fixed string per value-write refusal (src/core/value-write.ts). DUPLICATE and ODD_VALUE_FILE are built with functions. */
export const VALUE_REFUSAL_COPY: Readonly<Record<Exclude<ValueWriteRefusal, "DUPLICATE" | "ODD_VALUE_FILE">, string>> = Object.freeze({
  INVALID_KEY,
  INVALID_VALUE,
  UNKNOWN_KEY,
  MANAGED,
  NOT_REPRESENTABLE,
  NO_SCHEMA,
  NO_SCHEMA_REFUSED,
  UNREADABLE,
  SCHEMA_UNREADABLE,
  BUSY,
  STATE_UNSAFE,
  NOT_ALLOWED,
  SPAN_DISHONEST: CANT_SAFELY_EDIT,
  VALIDATION_FAILED: CANT_SAFELY_EDIT,
  ORIGINAL_UNPARSEABLE: CANT_SAFELY_EDIT,
  CANT_SAFELY_EDIT,
  CONCURRENT_MODIFICATION: CONCURRENT,
  WRITE_RESTORED,
  WRITE_FAILED,
  RESTORE_FAILED,
  SYMLINK_TARGET,
  READ_FAILED: UNREADABLE,
  FAILED,
});

/** Shown in the state warnings when a project has more value files than giraffe checks against .gitignore. */
export const GITIGNORE_CAPPED = GITIGNORE_CAPPED_NOTE;

export const CHANGE_NOT_FOUND = "That change is no longer waiting for you. Reload to see the current list.";

/** One fixed string per schema-change error code (approve / reject / undo in the browser). */
export const CHANGE_COPY: Readonly<Record<SchemaChangeCode, string>> = Object.freeze({
  INVALID_INPUT: "The schema change is malformed.",
  INVALID_TEXT: "The description is not allowed.",
  INVALID_KEY: "The key name is not allowed.",
  INVALID_DECORATOR: "The decorator is not allowed.",
  KEY_EXISTS: "That key already exists.",
  KEY_MISSING: "That key is not in the schema.",
  UNSUPPORTED: "giraffe can't make this edit safely in your schema as it is written. Edit the file by hand.",
  TOO_MANY_PENDING: "Too many changes are waiting for approval.",
  UNVERIFIABLE: "The schema or a value file does not parse, so the change can't be verified. Nothing was changed.",
  GUARD: "The change couldn't be written safely. Nothing was changed.",
  CONCURRENT: "The schema changed since you loaded this page. Nothing was changed. Reload and try again.",
  INCONSISTENT: "The change failed part-way and couldn't be fully undone. Check your value files and your schema.",
  NOT_FOUND: CHANGE_NOT_FOUND,
  NOT_UNDOABLE: CHANGE_NOT_FOUND,
  STALE: "This change no longer fits your schema, so giraffe rejected it.",
  STATE_UNSAFE,
  LOCKED: BUSY,
  CHANGED: "This change is not the one you reviewed, so it was not applied. Review it again.",
  RESTORE_FAILED: "A write failed and the original couldn't be restored. Check your schema and value files.",
  LOG_FAILED: "The change log couldn't be written. The change itself may have been made. Check your schema.",
});
