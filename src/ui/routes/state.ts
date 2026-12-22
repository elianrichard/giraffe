// GET /api/state: what the form shows. Entries are listEnvWithNotes's, already masked by status.ts (a sensitive value
// is at most its length and last 4 characters; never a full secret); notes are fixed text; requests are ids and key
// names only. File names in warnings go through label() (an environment-specific file name would disclose a value).
// The .gitignore check is ASYNC (gitignoreWarningsAsync: one capped, cached git call), never a sync git on the loop.
import { gitignoreWarningsAsync, type Project } from "../../core/project.js";
import { label, listEnvWithNotes } from "../../core/status.js";
import * as copy from "../copy.js";
import { ReplyError, errorReply, freshProject } from "./common.js";
import type { Reply, Route } from "./types.js";

function listing(project: Project) {
  try {
    return listEnvWithNotes(project);
  } catch {
    throw new ReplyError(errorReply(409, copy.SCHEMA_UNREADABLE));
  }
}

export const stateRoute: Route = {
  method: "GET",
  path: "/api/state",
  auth: true,
  handler: async ({ root, requests }): Promise<Reply> => {
    try {
      const project = freshProject(root);
      const { entries, notes } = listing(project);
      const shown = entries.map((e) => ({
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
      const warnings = await gitignoreWarningsAsync(project, label);
      return { status: 200, json: { entries: shown, notes: [...notes], requests: requests.openRequests(), warnings } };
    } catch (e) {
      return e instanceof ReplyError ? e.reply : errorReply(500, copy.FAILED);
    }
  },
};
