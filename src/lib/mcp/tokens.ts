import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { execute, query, queryOne } from "@/lib/db";
import { createId } from "@/lib/id";
import type { SafeUser } from "@/lib/auth/types";

/**
 * ATLAS Agent Standard §5 — IRIS MCP personal access tokens (`IrisMcpToken`).
 * One live token per user: minting a new one revokes the old. The token is
 * shown ONCE; only its SHA-256 hash is stored. A token resolves to the user's
 * CURRENT row on every call — an inactive user's token stops working at once.
 */
export const MCP_TOKEN_PREFIX = "irs_";

export function hashToken(token: string): string {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function generateToken(): string {
  return MCP_TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

export function bearerToken(header: string | null): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(String(header || "").trim());
  return m && m[1].startsWith(MCP_TOKEN_PREFIX) ? m[1] : null;
}

export interface TokenInfo {
  id: string;
  last4: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export async function mintToken(userEmail: string): Promise<{ token: string; info: TokenInfo }> {
  const token = generateToken();
  const id = createId();
  await execute("UPDATE `IrisMcpToken` SET `revokedAt` = NOW(3) WHERE LOWER(`userEmail`) = LOWER(?) AND `revokedAt` IS NULL", [userEmail]);
  await execute("INSERT INTO `IrisMcpToken` (`id`, `userEmail`, `tokenHash`, `tokenLast4`) VALUES (?, ?, ?, ?)", [id, userEmail.toLowerCase(), hashToken(token), token.slice(-4)]);
  return { token, info: { id, last4: token.slice(-4), createdAt: new Date().toISOString(), lastUsedAt: null } };
}

export async function revokeTokens(userEmail: string): Promise<number> {
  const res = await execute("UPDATE `IrisMcpToken` SET `revokedAt` = NOW(3) WHERE LOWER(`userEmail`) = LOWER(?) AND `revokedAt` IS NULL", [userEmail]);
  return res.affectedRows;
}

export async function activeToken(userEmail: string): Promise<TokenInfo | null> {
  const r = await queryOne<{ id: string; tokenLast4: string; createdAt: unknown; lastUsedAt: unknown }>(
    "SELECT `id`, `tokenLast4`, `createdAt`, `lastUsedAt` FROM `IrisMcpToken` WHERE LOWER(`userEmail`) = LOWER(?) AND `revokedAt` IS NULL ORDER BY `createdAt` DESC LIMIT 1",
    [userEmail],
  );
  return r ? { id: r.id, last4: r.tokenLast4, createdAt: iso(r.createdAt)!, lastUsedAt: iso(r.lastUsedAt) } : null;
}

/** Resolve a bearer token to its ACTIVE user (fresh from the User table), or null. */
export async function userForToken(token: string): Promise<SafeUser | null> {
  const row = await queryOne<{ tid: string; id: string; email: string; name: string | null; role: string; status: string; accessScope: string; createdAt: unknown }>(
    "SELECT t.`id` AS tid, u.`id`, u.`email`, u.`name`, u.`role`, u.`status`, u.`accessScope`, u.`createdAt` FROM `IrisMcpToken` t JOIN `User` u ON LOWER(u.`email`) = LOWER(t.`userEmail`) WHERE t.`tokenHash` = ? AND t.`revokedAt` IS NULL AND u.`status` = 'active' LIMIT 1",
    [hashToken(token)],
  );
  if (!row) return null;
  execute("UPDATE `IrisMcpToken` SET `lastUsedAt` = NOW(3) WHERE `id` = ?", [row.tid]).catch(() => {});
  return {
    id: row.id,
    name: row.name ?? row.email,
    email: row.email,
    role: row.role === "admin" ? "admin" : "user",
    status: "active",
    accessScope: row.accessScope === "invoice_only" ? "invoice_only" : "full",
    lastLoginAt: null,
    createdAt: row.createdAt ? new Date(row.createdAt as string) : new Date(0),
  };
}

export async function logMcpCall(entry: { userEmail: string | null; method: string; tool?: string | null; ok: boolean; ms: number; error?: string | null }): Promise<void> {
  try {
    await execute("INSERT INTO `IrisMcpLog` (`userEmail`, `method`, `tool`, `ok`, `ms`, `error`) VALUES (?, ?, ?, ?, ?, ?)", [
      entry.userEmail,
      entry.method.slice(0, 80),
      entry.tool ? entry.tool.slice(0, 120) : null,
      entry.ok,
      Math.round(entry.ms),
      entry.error ? entry.error.slice(0, 255) : null,
    ]);
  } catch {
    /* logging must never fail a call */
  }
}

export async function recentMcpCalls(userEmail: string, limit = 20): Promise<Array<{ at: string; method: string; tool: string | null; ok: boolean; ms: number | null }>> {
  const rows = await query<{ at: unknown; method: string; tool: string | null; ok: boolean; ms: number | null }>(
    "SELECT `at`, `method`, `tool`, `ok`, `ms` FROM `IrisMcpLog` WHERE LOWER(`userEmail`) = LOWER(?) ORDER BY `at` DESC LIMIT ?",
    [userEmail, Math.min(100, limit)],
  );
  return rows.map((r) => ({ at: iso(r.at)!, method: r.method, tool: r.tool, ok: !!r.ok, ms: r.ms }));
}
