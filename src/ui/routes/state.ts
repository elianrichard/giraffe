// GET /api/state: what the form shows. Entries are listEnvWithNotes's, already masked by status.ts (a sensitive value
// is at most its length and last 4 characters; never a full secret); notes are fixed text; requests are ids and key
// names only. File names in warnings go through label() (an environment-specific file name would disclose a value).
import { gitignoreWarnings } from "../../core/project.js";
import { label, listEnvWithNotes } from "../../core/status.js";
import * as copy from "../copy.js";
import { ReplyError, errorReply, freshProject, guarded } from "./common.js";
import type { Route } from "./types.js";

export const stateRoute: Route = {
  method: "GET",
  path: "/api/state",
  auth: true,
  handler: ({ root, requests }) =>
    guarded(() => {
      const project = freshProject(root);
      let listing: ReturnType<typeof listEnvWithNotes>;
      try {
        listing = listEnvWithNotes(project);
      } catch {
        throw new ReplyError(errorReply(409, copy.SCHEMA_UNREADABLE));
      }
      const entries = listing.entries.map((e) => ({
        key: e.key,
        description: e.description,
        type: e.type,
        sensitive: e.sensitive,
        required: e.required,
        managed: e.managed,
        undeclared: e.undeclared,
        valid: e.valid,
        masked: { ...e.masked },
      }));
      return {
        status: 200,
        json: { entries, notes: [...listing.notes], requests: requests.openRequests(), warnings: gitignoreWarnings(project, label) },
      };
    }),
};
