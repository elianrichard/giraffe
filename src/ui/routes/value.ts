// POST /api/value {key, value, acknowledged?}: the browser's save. Everything is decided by src/core/value-write.ts
// (the same path `giraffe set` uses); this file maps its result to HTTP and fixed copy, and completes every live
// request that asked for the key. The response never contains the value, a path, or an error message.
// A newly created value file's .gitignore coverage is checked HERE, asynchronously, after writeValue has released the
// lock: a stalling git (a FIFO .gitignore, a slow filesystem) never blocks the event loop or holds the lock.
import { gitignoreWarningsAsync, projectAtRoot } from "../../core/project.js";
import { label } from "../../core/status.js";
import { writeValue, type ValueWriteResult } from "../../core/value-write.js";
import * as copy from "../copy.js";
import { errorReply } from "./common.js";
import { field, type Reply, type Route } from "./types.js";

function statusOf(r: Extract<ValueWriteResult, { status: "refused" }>): number {
  switch (r.code) {
    case "INVALID_KEY":
    case "INVALID_VALUE":
      return 400;
    case "UNKNOWN_KEY":
      return 404;
    case "BUSY":
      return 503;
    case "RESTORE_FAILED":
    case "FAILED":
      return 500;
    default:
      return 409;
  }
}

export function valueReply(r: ValueWriteResult, key: string, warnings: string[] = []): Reply {
  if (r.status === "saved") {
    return {
      status: 200,
      json: {
        saved: true,
        misreadBy: r.misreadBy,
        representable: true,
        durable: r.durable,
        effective: r.effective,
        message: !r.effective ? copy.SAVED_NOT_EFFECTIVE : r.durable ? copy.SAVED : copy.SAVED_NOT_DURABLE,
        warnings,
      },
    };
  }
  if (r.status === "needs-ack") {
    const message = r.reason === "empty" ? copy.EMPTY_VALUE_WARNING : copy.QUOTING_WARNING;
    return { status: 200, json: { saved: false, misreadBy: r.misreadBy, representable: true, message } };
  }
  const error =
    r.code === "DUPLICATE"
      ? r.lines && r.file !== undefined
        ? copy.duplicate(key, r.file, r.lines[0], r.lines[1])
        : copy.FAILED
      : r.code === "ODD_VALUE_FILE"
        ? r.file !== undefined
          ? copy.oddValueFile(r.file)
          : copy.FAILED
        : copy.VALUE_REFUSAL_COPY[r.code];
  return { status: statusOf(r), json: { saved: false, misreadBy: r.misreadBy, representable: r.representable, error } };
}

export const valueRoute: Route = {
  method: "POST",
  path: "/api/value",
  auth: true,
  handler: async ({ root, body, requests }): Promise<Reply> => {
    try {
      const key = field(body, "key");
      const r = writeValue(root, key, field(body, "value"), { acknowledged: field(body, "acknowledged") === true, wait: false });
      // only a saved key reaches here as a listed name (writeValue validated it); a refusal never echoes the key
      // a save another layer still overrides is not "set" for the AI: no request completes
      if (r.status === "saved" && r.effective && typeof key === "string") requests.markKeySet(key);
      let warnings: string[] = [];
      if (r.status === "saved" && r.createdName !== undefined) {
        try {
          warnings = await gitignoreWarningsAsync({ ...projectAtRoot(root), valueFiles: [r.createdName] }, label);
        } catch {
          warnings = ["Cannot verify .gitignore coverage of the value files."];
        }
      }
      return valueReply(r, typeof key === "string" ? key : "", warnings);
    } catch {
      return errorReply(500, copy.FAILED);
    }
  },
};
