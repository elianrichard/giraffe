// The held-changes panel and change feed. USER-ONLY: approve, reject and undo act for the human and exist only here,
// behind the session token (never imported from src/mcp). Approval is bound to what the user saw: the page sends back
// the `hash` it was shown (changeHash, computed in src/core/schema-edit.ts only) and a mismatch applies nothing.
// Reject and undo are bound the same way (fix round 1).
// Ids are validated as v4 UUIDs by the route regex before any lookup; an unknown id and a change in the wrong state
// get the same reply. The lock is taken non-blocking: a held lock is a fixed 503, never a stalled event loop.
import {
  SchemaChangeError,
  approvePending,
  listPendingChanges,
  listUndoable,
  readChangeLog,
  rejectPending,
  undoChange,
} from "../../core/schema-edit.js";
import * as copy from "../copy.js";
import { errorReply, freshProject, guarded } from "./common.js";
import { field, type Reply, type Route } from "./types.js";

/** The hash the page was shown (pending: changeHash over change + schema; undo: over the log entry + snapshots). */
const hashIn = (body: Readonly<Record<string, unknown>>): string => {
  const h = field(body, "hash");
  return typeof h === "string" ? h : "";
};

const UUID = "([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})";

function changeError(e: unknown): Reply {
  if (!(e instanceof SchemaChangeError)) return errorReply(500, copy.FAILED);
  const status = e.code === "LOCKED" ? 503 : e.code === "NOT_FOUND" || e.code === "NOT_UNDOABLE" ? 404 : 409;
  return errorReply(status, copy.CHANGE_COPY[e.code]);
}

const act = (root: string, run: (project: ReturnType<typeof freshProject>) => void): Reply =>
  guarded(() => {
    const project = freshProject(root);
    try {
      run(project);
    } catch (e) {
      return changeError(e);
    }
    return { status: 200, json: { ok: true } };
  });

export const changeRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/api/changes",
    auth: true,
    handler: ({ root }) =>
      guarded(() => {
        const project = freshProject(root);
        try {
          return { status: 200, json: { pending: listPendingChanges(project), log: readChangeLog(project), undoable: listUndoable(project) } };
        } catch (e) {
          return changeError(e);
        }
      }),
  },
  {
    method: "POST",
    path: new RegExp(`^/api/changes/${UUID}/approve$`),
    auth: true,
    handler: ({ root, params, body, onApproved }) =>
      act(root, (project) => {
        // The change as the user saw it, captured BEFORE approving and passed on only if its hash is the one the user
        // approved (the hash binds the change), so a swapped entry is never reported as approved.
        const seen = listPendingChanges(project).find((e) => e.id === params[0] && e.hash === hashIn(body));
        approvePending(project, params[0]!, hashIn(body), { wait: false });
        if (seen && onApproved) {
          try {
            onApproved(seen.change);
          } catch {
            // a failing listener must not turn an applied approval into an error
          }
        }
      }),
  },
  {
    method: "POST",
    path: new RegExp(`^/api/changes/${UUID}/reject$`),
    auth: true,
    handler: ({ root, params, body }) => act(root, (project) => rejectPending(project, params[0]!, hashIn(body), { wait: false })),
  },
  {
    method: "POST",
    path: new RegExp(`^/api/changes/${UUID}/undo$`),
    auth: true,
    handler: ({ root, params, body }) => act(root, (project) => undoChange(project, params[0]!, hashIn(body), { wait: false })),
  },
];
