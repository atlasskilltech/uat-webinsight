import "server-only";
import { execute, query, queryOne } from "@/lib/db";
import { createId } from "@/lib/id";

/**
 * ATLAS Agent Standard §4 — the IRIS action ledger (`IrisAgentAction`).
 * A change is first a PROPOSAL row (requester, tool, validated args, read-back,
 * expiry). Confirm CLAIMS it atomically (proposed → running, only for the
 * requester, only before expiry) so a double click / two tabs run it once, and
 * the stored args — never anything the client re-sends — are what runs.
 *
 * Time: `expiresAt` is written from JS (the pool uses timezone "Z", so as
 * UTC). Every expiry check therefore compares against a JS Date passed as a
 * parameter — encoded the same way — and NEVER against MySQL NOW(), which is
 * in the database server's own time zone (e.g. IST, +05:30) and would make a
 * fresh 30-minute proposal look hours old ("no longer waiting").
 */

export const PROPOSAL_TTL_MS = 30 * 60_000;
/** Where a change came from: the app, voice, an MCP client, or the Agent API (IntelligenceOS, Full access). */
export type ActionSource = "app" | "voice" | "mcp" | "api";
export type ActionStatus = "proposed" | "running" | "done" | "failed" | "cancelled";

export interface LedgerAction {
  id: string;
  requesterEmail: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  status: ActionStatus;
  source: ActionSource;
  resultMessage: string | null;
  createdAt: string;
  expiresAt: string;
}

interface Row {
  id: string;
  requesterEmail: string;
  tool: string;
  argsJson: string;
  summary: string;
  status: string;
  source: string;
  resultMessage: string | null;
  createdAt: Date | string;
  expiresAt: Date | string;
}

const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

function fromRow(r: Row): LedgerAction {
  let args: Record<string, unknown> = {};
  try {
    const p = JSON.parse(r.argsJson);
    if (p && typeof p === "object") args = p as Record<string, unknown>;
  } catch {
    args = {};
  }
  return {
    id: r.id,
    requesterEmail: r.requesterEmail,
    tool: r.tool,
    args,
    summary: r.summary,
    status: r.status as ActionStatus,
    source: (r.source as ActionSource) ?? "app",
    resultMessage: r.resultMessage,
    createdAt: iso(r.createdAt),
    expiresAt: iso(r.expiresAt),
  };
}

export async function proposeAction(input: { requesterEmail: string; tool: string; args: Record<string, unknown>; summary: string; source: ActionSource }): Promise<LedgerAction> {
  const id = createId();
  const now = Date.now();
  const expires = new Date(now + PROPOSAL_TTL_MS);
  await execute(
    "INSERT INTO `IrisAgentAction` (`id`, `requesterEmail`, `tool`, `argsJson`, `summary`, `status`, `source`, `expiresAt`) VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?)",
    [id, input.requesterEmail, input.tool, JSON.stringify(input.args ?? {}), input.summary.slice(0, 500), input.source, expires],
  );
  return {
    id,
    requesterEmail: input.requesterEmail,
    tool: input.tool,
    args: input.args ?? {},
    summary: input.summary.slice(0, 500),
    status: "proposed",
    source: input.source,
    resultMessage: null,
    createdAt: new Date(now).toISOString(),
    expiresAt: expires.toISOString(),
  };
}

/** Atomically claim a live proposal for its requester. null = not claimable. */
export async function claimAction(id: string, requesterEmail: string, now = new Date()): Promise<LedgerAction | null> {
  const res = await execute(
    "UPDATE `IrisAgentAction` SET `status` = 'running', `decidedAt` = ? WHERE `id` = ? AND LOWER(`requesterEmail`) = LOWER(?) AND `status` = 'proposed' AND `expiresAt` > ?",
    [now, id, requesterEmail, now],
  );
  if (res.affectedRows !== 1) return null;
  const row = await queryOne<Row>("SELECT * FROM `IrisAgentAction` WHERE `id` = ? LIMIT 1", [id]);
  return row ? fromRow(row) : null;
}

export async function finishAction(id: string, ok: boolean, message: string): Promise<void> {
  await execute("UPDATE `IrisAgentAction` SET `status` = ?, `resultMessage` = ? WHERE `id` = ?", [ok ? "done" : "failed", message.slice(0, 500), id]);
}

export async function cancelAction(id: string, requesterEmail: string): Promise<boolean> {
  const res = await execute(
    "UPDATE `IrisAgentAction` SET `status` = 'cancelled', `decidedAt` = ? WHERE `id` = ? AND LOWER(`requesterEmail`) = LOWER(?) AND `status` = 'proposed'",
    [new Date(), id, requesterEmail],
  );
  return res.affectedRows === 1;
}

export async function listActions(requesterEmail: string, opts: { status?: ActionStatus; limit?: number } = {}): Promise<LedgerAction[]> {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 20));
  const rows = await query<Row>(
    "SELECT * FROM `IrisAgentAction` WHERE LOWER(`requesterEmail`) = LOWER(?)" +
      (opts.status ? " AND `status` = ?" + (opts.status === "proposed" ? " AND `expiresAt` > ?" : "") : "") +
      " ORDER BY `createdAt` DESC LIMIT ?",
    opts.status
      ? opts.status === "proposed"
        ? [requesterEmail, opts.status, new Date(), limit]
        : [requesterEmail, opts.status, limit]
      : [requesterEmail, limit],
  );
  return rows.map(fromRow);
}

/**
 * §9 daily question limit: count this question and say whether it is within
 * `limit` (0 = unlimited). FAILS OPEN — a missing table or DB hiccup never
 * locks people out of the agent.
 */
export async function consumeQuestion(userEmail: string, limit: number, now = new Date()): Promise<{ ok: boolean; used: number }> {
  if (!limit) return { ok: true, used: 0 };
  const day = now.toISOString().slice(0, 10);
  try {
    await execute(
      "INSERT INTO `IrisUsage` (`userEmail`, `day`, `questions`) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE `questions` = `questions` + 1",
      [userEmail.toLowerCase(), day],
    );
    const row = await queryOne<{ questions: number }>("SELECT `questions` FROM `IrisUsage` WHERE `userEmail` = ? AND `day` = ? LIMIT 1", [userEmail.toLowerCase(), day]);
    const used = Number(row?.questions ?? 0);
    return { ok: used <= limit, used };
  } catch {
    return { ok: true, used: 0 };
  }
}
