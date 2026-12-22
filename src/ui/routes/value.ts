// POST /api/value {key, value, acknowledged?}: the browser's save. Everything is decided by src/core/value-write.ts
// (the same path `giraffe set` uses); this file maps its result to HTTP and fixed copy, and completes every live
// request that asked for the key. The response never contains the value, a path, or an error message.
import { writeValue, type ValueWriteResult } from "../../core/value-write.js";
import * as copy from "../copy.js";
import { guarded } from "./common.js";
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

export function valueReply(r: ValueWriteResult, key: string): Reply {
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
        warnings: r.warnings,
      },
    };
  }
  if (r.status === "needs-ack") return { status: 200, json: { saved: false, misreadBy: r.misreadBy, representable: true, message: copy.QUOTING_WARNING } };
  const error =
    r.code === "DUPLICATE" && r.lines && r.file !== undefined ? copy.duplicate(key, r.file, r.lines[0], r.lines[1]) : r.code === "DUPLICATE" ? copy.FAILED : copy.VALUE_REFUSAL_COPY[r.code];
  return { status: statusOf(r), json: { saved: false, misreadBy: r.misreadBy, representable: r.representable, error } };
}

export const valueRoute: Route = {
  method: "POST",
  path: "/api/value",
  auth: true,
  handler: ({ root, body, requests }) =>
    guarded(() => {
      const key = field(body, "key");
      const r = writeValue(root, key, field(body, "value"), { acknowledged: field(body, "acknowledged") === true, wait: false });
      // only a saved key reaches here as a listed name (writeValue validated it); a refusal never echoes the key
      // a save another layer still overrides is not "set" for the AI: no request completes
      if (r.status === "saved" && r.effective && typeof key === "string") requests.markKeySet(key);
      return valueReply(r, typeof key === "string" ? key : "");
    }),
};
