// POST /api/reveal {key}: the ONLY endpoint that returns a stored sensitive value, for the browser's Show toggle.
// Only a key listEnv lists (declared, or listed undeclared; a withheld name answers exactly like an unknown one), only
// the effective value (the highest-precedence applied layer, via readValues, which fails closed when any applied
// layer cannot be read or parsed), and the body is `{value}` and nothing else. Nothing is logged.
import { refusedValueFileNames, symlinkedValueFiles } from "../../core/project.js";
import { ODD_FILE_LABEL, caseVariantValueFiles, listEnvWithNotes, readValues, ValueFileError } from "../../core/status.js";
import * as copy from "../copy.js";
import { ReplyError, errorReply, freshProject, guarded, isKey } from "./common.js";
import { field, type Route } from "./types.js";

export const revealRoute: Route = {
  method: "POST",
  path: "/api/reveal",
  auth: true,
  handler: ({ root, body }) =>
    guarded(() => {
      const key = field(body, "key");
      if (!isKey(key)) return errorReply(400, copy.INVALID_KEY);
      const project = freshProject(root);
      // fail closed: never read a value through a link (even one inside the project) or past an unusable .env* entry
      if (symlinkedValueFiles(project).length > 0) return errorReply(409, copy.UNREADABLE);
      const refused = refusedValueFileNames(project);
      if (refused === null || refused.length > 0) return errorReply(409, copy.UNREADABLE);
      // a case-variant name (`.ENV.LOCAL`) may be what varlock loads on a case-insensitive volume: never reveal past it
      let odd: string[];
      try {
        odd = caseVariantValueFiles(project);
      } catch {
        return errorReply(409, copy.SCHEMA_UNREADABLE);
      }
      if (odd.length > 0) return errorReply(409, copy.oddValueFile(ODD_FILE_LABEL));
      let entries: ReturnType<typeof listEnvWithNotes>["entries"];
      try {
        entries = listEnvWithNotes(project).entries;
      } catch {
        return errorReply(409, copy.SCHEMA_UNREADABLE);
      }
      const entry = entries.find((e) => e.key === key);
      if (!entry) return errorReply(404, copy.UNKNOWN_KEY);
      if (entry.managed) return errorReply(409, copy.MANAGED);
      let values: Map<string, string>;
      try {
        values = readValues(project);
      } catch (e) {
        throw new ReplyError(errorReply(409, e instanceof ValueFileError && e.what === "parse" ? copy.CANT_SAFELY_EDIT : copy.UNREADABLE));
      }
      const value = values.get(key); // a Map: `__proto__` and `constructor` are ordinary keys
      if (value === undefined) return errorReply(404, copy.NO_VALUE);
      return { status: 200, json: { value } };
    }),
};
