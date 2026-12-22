// The API route table (everything behind the session token). Paths are exact strings or anchored regexes.
import { changeRoutes } from "./changes.js";
import { revealRoute } from "./reveal.js";
import { stateRoute } from "./state.js";
import type { Route } from "./types.js";
import { valueRoute } from "./value.js";

export const API_ROUTES: readonly Route[] = [stateRoute, revealRoute, valueRoute, ...changeRoutes];
