// Shared helpers for the API handlers: a fresh project per request, and the fixed-copy error replies.
import { NoSchemaError, projectAtRoot, type Project } from "../../core/project.js";
import * as copy from "../copy.js";
import type { Reply } from "./types.js";

export const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_KEY_LENGTH = 128;
export const isKey = (k: unknown): k is string => typeof k === "string" && k.length <= MAX_KEY_LENGTH && KEY.test(k);

export const errorReply = (status: number, text: string): Reply => ({ status, json: { error: text } });

/** Thrown inside a handler to answer with fixed copy. */
export class ReplyError extends Error {
  constructor(readonly reply: Reply) {
    super("reply");
  }
}

/** The project as it is on disk NOW (never a snapshot from startup). Throws ReplyError with the schema copy. */
export function freshProject(root: string): Project {
  try {
    return projectAtRoot(root);
  } catch (e) {
    if (e instanceof NoSchemaError) throw new ReplyError(errorReply(409, e.refused ? copy.NO_SCHEMA_REFUSED : copy.NO_SCHEMA));
    throw new ReplyError(errorReply(409, copy.FAILED));
  }
}

/** Runs a handler body; a ReplyError becomes its reply, anything else a fixed 500 (never the error's message). */
export function guarded(fn: () => Reply): Reply {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ReplyError) return e.reply;
    return errorReply(500, copy.FAILED);
  }
}
