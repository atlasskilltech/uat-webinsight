import "server-only";
import { randomUUID } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { iQuery } from "@/lib/invoice/db";
import type { AgentUser } from "@/lib/agent-api/common";
import { IRIS } from "./persona";
import {
  type Activity,
  type ActivityKind,
  type ActivityState,
  type ActivityStatus,
  type TodayCounts,
  activityFromApiLog,
  activityFromInvoiceApproval,
  activityFromInvoiceRun,
  activityParams,
  deriveStatus,
  makeActivity,
  mergeActivities,
  todayCounts,
  type ApiLogLike,
  type InvoiceApprovalLike,
  type InvoiceRunLike,
} from "./activity-core";

/**
 * IRIS activity recorder + the `iris_activity` read (AGENT_ACTIVITY.md C2/C4).
 *
 * `record()` keeps an in-process ring (last 200, 7 days) for work no table
 * records: in-app asks, brain rebuilds and memory scans. Best-effort, detached,
 * never throws. Everything else is derived from existing tables.
 */

const RING_MAX = 200;
const RETENTION_MS = 7 * 24 * 3600_000;

interface RingRow extends Activity {
  /** Who triggered it (for "a scoped person sees only their own rows"); never returned. */
  actorEmail: string | null;
}

const g = globalThis as unknown as { __irisActivityRing?: RingRow[] };
const ring = (): RingRow[] => (g.__irisActivityRing ??= []);

export interface RecordInput {
  kind: ActivityKind;
  state: ActivityState;
  title: string;
  ref?: string | null;
  count?: number | null;
  durationMs?: number | null;
  actorRole?: string | null;
  actorEmail?: string | null;
  link?: string | null;
}

/** Record one activity (C2). A done/failed row replaces the started row with the same ref. Never throws. */
export function record(input: RecordInput): string | null {
  try {
    const now = new Date().toISOString();
    const ref = input.ref ?? randomUUID();
    const rows = ring();
    const openIdx = input.state !== "started" ? rows.findIndex((r) => r.ref === ref && r.state === "started") : -1;
    const startedAt = openIdx >= 0 ? rows[openIdx].startedAt : now;
    if (openIdx >= 0) rows.splice(openIdx, 1);
    const row: RingRow = {
      ...makeActivity({
        id: randomUUID(),
        kind: input.kind,
        state: input.state,
        title: input.title,
        ref,
        count: input.count ?? null,
        durationMs: input.durationMs ?? (openIdx >= 0 && startedAt ? Date.now() - Date.parse(startedAt) : null),
        actorRole: input.actorRole ?? null,
        startedAt,
        endedAt: input.state === "started" || input.state === "waiting" ? null : now,
        link: input.link ?? null,
      }),
      actorEmail: input.actorEmail ? input.actorEmail.toLowerCase() : null,
    };
    rows.unshift(row);
    const cutoff = Date.now() - RETENTION_MS;
    g.__irisActivityRing = rows.filter((r) => Date.parse(r.endedAt || r.startedAt || "") >= cutoff).slice(0, RING_MAX);
    return ref;
  } catch {
    return null;
  }
}

function stripActor(r: RingRow): Activity {
  const { actorEmail, ...a } = r;
  void actorEmail;
  return a;
}

/** Test helper: clear the in-process ring. */
export function resetActivityRing(): void {
  g.__irisActivityRing = [];
}

export interface ActivityAnswer {
  persona: typeof IRIS & { avatarUrl: string | null };
  status: ActivityStatus;
  today: TodayCounts;
  recent: Activity[];
  sources: string[];
  gaps: Array<{ source: string; error: string }>;
}

/**
 * The C4 answer. Visibility: no acting user (connecting key) or an admin → the
 * workspace view; a non-admin acting user → only rows they triggered. Invoice
 * Agent rows need the key's `invoices.read`.
 */
export async function getActivity(opts: {
  query: Record<string, string>;
  user: AgentUser | null;
  scopes: string[];
  origin?: string | null;
  actionNames?: Record<string, string>;
  now?: number;
}): Promise<ActivityAnswer> {
  const now = opts.now ?? Date.now();
  const { since, limit } = activityParams(opts.query);
  const own = opts.user && opts.user.role !== "admin" ? opts.user.email.toLowerCase() : null;
  const gaps: ActivityAnswer["gaps"] = [];
  const sources: string[] = ["iris"];
  const lists: Activity[][] = [];

  lists.push(ring().filter((r) => !own || r.actorEmail === own).map(stripActor));

  // 1. Agent API request log (IntelligenceOS calls), last 7 days.
  try {
    const where = own ? "AND LOWER(`userEmail`) = ?" : "";
    const rows = await query<ApiLogLike>(
      "SELECT `id`, `at`, `action`, `status`, `ms`, `runId` FROM `AgentApiLog` " +
        `WHERE \`at\` >= ? AND \`action\` IS NOT NULL ${where} ORDER BY \`id\` DESC LIMIT 300`,
      own ? [new Date(now - RETENTION_MS), own] : [new Date(now - RETENTION_MS)],
    );
    lists.push(rows.map((r) => activityFromApiLog(r, opts.actionNames)).filter((a): a is Activity => !!a));
    sources.push("agent_api_log");
  } catch {
    gaps.push({ source: "agent_api_log", error: "The Agent API request log could not be read." });
  }

  // 2. Invoice Agent runs + approvals (only with invoices.read).
  let waiting = 0;
  if (opts.scopes.includes("invoices.read")) {
    try {
      let userFilter = "";
      const runParams: unknown[] = [new Date(now - RETENTION_MS)];
      if (own) {
        const u = await queryOne<{ id: string }>("SELECT `id` FROM `User` WHERE LOWER(`email`) = ? LIMIT 1", [own]);
        userFilter = " AND `user_id` = ?";
        runParams.push(u?.id ?? "__none__");
      }
      const runs = await iQuery<InvoiceRunLike>(
        "SELECT `id`, `status`, `started_at`, `finished_at` FROM `agent_runs` WHERE `started_at` >= ?" +
          `${userFilter} ORDER BY \`started_at\` DESC LIMIT 200`,
        runParams,
      );
      const apprParams: unknown[] = [new Date(now - RETENTION_MS)];
      const apprFilter = own ? " AND `requested_by_user_id` = ?" : "";
      if (own) apprParams.push(runParams[1]);
      const approvals = await iQuery<InvoiceApprovalLike>(
        "SELECT `id`, `action`, `status`, `created_at`, `decided_at` FROM `agent_approvals` WHERE `created_at` >= ?" +
          `${apprFilter} ORDER BY \`created_at\` DESC LIMIT 200`,
        apprParams,
      );
      // Waiting confirmations: an org-wide COUNT only — no details of whose.
      const pending = await iQuery<{ c: number }>("SELECT COUNT(*) AS c FROM `agent_approvals` WHERE `status` = 'pending'");
      waiting = Number(pending[0]?.c ?? 0);
      lists.push(runs.map(activityFromInvoiceRun), approvals.map(activityFromInvoiceApproval));
      sources.push("invoice_agent");
    } catch {
      gaps.push({ source: "invoice_agent", error: "Invoice Agent records are not available right now." });
    }
  }

  const all = mergeActivities(lists, { limit: 1000 });
  const status = deriveStatus(all, waiting, now);
  return {
    persona: { ...IRIS, avatarUrl: opts.origin ? `${opts.origin}${IRIS.avatar}` : null },
    status,
    today: todayCounts(all, now),
    recent: mergeActivities([all], { since, limit }),
    sources,
    gaps,
  };
}
