import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SafeUser } from "./types";

/**
 * Run a block of server code AS a specific, already-authenticated user —
 * used by the IRIS MCP server, whose callers authenticate with a personal
 * access token instead of a session cookie. Inside `runAsUser`,
 * `getCurrentUser()` (and so every requireUser / requireFullAccess /
 * requireAdmin guard and server action) sees this user, so a call through MCP
 * passes exactly the same gates as the user's own click — never more.
 * The caller MUST have resolved the user from the database (active only).
 */
const store = new AsyncLocalStorage<SafeUser>();

export function runAsUser<T>(user: SafeUser, fn: () => Promise<T>): Promise<T> {
  return store.run(user, fn);
}

export function actingUser(): SafeUser | undefined {
  return store.getStore();
}
