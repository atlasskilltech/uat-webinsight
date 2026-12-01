/**
 * IRIS live activity — the PURE rules behind `iris_activity`
 * (IntelligenceOS docs/AGENT_ACTIVITY.md, C2 + C4). No I/O, so status
 * derivation, the IST "today" counts and the log → activity mapping are
 * unit-tested offline.
 *
 * No new table: activity is DERIVED from records the app already keeps —
 *   - the Agent API request log (`AgentApiLog`): every IntelligenceOS call,
 *   - the Invoice Agent's runs and approvals (`agent_runs`, `agent_approvals`),
 *   - an in-process ring for things no table records (in-app asks, brain
 *     rebuilds, memory scans; lost on restart, which is fine for a live feed).
 */
import { scrubTitle } from "./redact";

export const KINDS = ["ask", "proposal", "action", "mission", "workflow", "brain", "memory", "alert", "intos"] as const;
export const STATES = ["started", "done", "failed", "waiting"] as const;
export type ActivityKind = (typeof KINDS)[number];
export type ActivityState = (typeof STATES)[number];

export const WORKING_MAX_MS = 30 * 60_000;
export const DEFAULT_LIMIT = 30;
export const MAX_LIMIT = 100;

/** One activity row as returned to IntelligenceOS (C2 shape). */
export interface Activity {
  id: string;
  kind: ActivityKind;
  state: ActivityState;
  title: string;
  ref: string | null;
  count: number | null;
  durationMs: number | null;
  actorRole: string | null;
  startedAt: string | null;
  endedAt: string | null;
  link: string | null;
}

export interface ActivityStatus {
  state: "working" | "waiting" | "idle";
  workingNow: Activity[];
  waitingConfirmations: number;
  lastActivityAt: string | null;
}

export interface TodayCounts {
  asks: number;
  proposals: number;
  actions: number;
  missions: number;
  failures: number;
}

const iso = (v: unknown): string | null => {
  if (v == null || v === "") return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const nonNeg = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
};

/** Bounded, scrubbed activity row. Titles never carry personal values. */
export function makeActivity(a: Partial<Activity> & { id: string; kind: ActivityKind; state: ActivityState; title: string }): Activity {
  return {
    id: String(a.id).slice(0, 80),
    kind: KINDS.includes(a.kind) ? a.kind : "action",
    state: STATES.includes(a.state) ? a.state : "done",
    title: scrubTitle(a.title) || `${a.kind} ${a.state}`,
    ref: a.ref ? String(a.ref).slice(0, 80) : null,
    count: nonNeg(a.count),
    durationMs: nonNeg(a.durationMs),
    actorRole: a.actorRole ? scrubTitle(a.actorRole, 40) : null,
    startedAt: iso(a.startedAt),
    endedAt: iso(a.endedAt),
    link: a.link ?? null,
  };
}

/** The time an activity is sorted / filtered by: its end, else its start. */
export function activityTime(a: Activity): number {
  return Date.parse(a.endedAt || a.startedAt || "") || 0;
}

/** `started` rows < 30 min old with no done/failed row for the same ref. */
export function workingNow(rows: Activity[], now = Date.now()): Activity[] {
  const closed = new Set(rows.filter((r) => r.ref && (r.state === "done" || r.state === "failed")).map((r) => r.ref));
  return rows.filter((r) => r.state === "started" && now - activityTime(r) < WORKING_MAX_MS && !(r.ref && closed.has(r.ref)));
}

/** C4 status: working if anything is working now, else waiting if proposals wait, else idle. */
export function deriveStatus(rows: Activity[], waitingConfirmations: number, now = Date.now()): ActivityStatus {
  const working = workingNow(rows, now);
  const waiting = Math.max(0, Math.round(Number(waitingConfirmations) || 0));
  const last = rows.reduce((m, r) => Math.max(m, activityTime(r)), 0);
  return {
    state: working.length ? "working" : waiting > 0 ? "waiting" : "idle",
    workingNow: working,
    waitingConfirmations: waiting,
    lastActivityAt: last ? new Date(last).toISOString() : null,
  };
}

const istDay = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(t));

/** Counts for the current IST day. */
export function todayCounts(rows: Activity[], now = Date.now()): TodayCounts {
  const today = istDay(now);
  const c: TodayCounts = { asks: 0, proposals: 0, actions: 0, missions: 0, failures: 0 };
  for (const r of rows) {
    const t = activityTime(r);
    if (!t || istDay(t) !== today) continue;
    if (r.state === "failed") c.failures += 1;
    if (r.kind === "ask" || r.kind === "intos") c.asks += Math.max(1, r.count ?? 1);
    else if (r.kind === "proposal") c.proposals += 1;
    else if (r.kind === "action") c.actions += 1;
    else if (r.kind === "mission") c.missions += 1;
  }
  return c;
}

/** Parse `since` (ISO, optional) and `limit` (default 30, max 100). Bad values fall back. */
export function activityParams(q: Record<string, string>): { since: number | null; limit: number } {
  const t = q.since ? Date.parse(q.since) : NaN;
  const n = Number(q.limit);
  return {
    since: Number.isFinite(t) ? t : null,
    limit: Number.isInteger(n) && n > 0 ? Math.min(n, MAX_LIMIT) : DEFAULT_LIMIT,
  };
}

// ─── Mapping existing log rows to activities ────────────────────

export interface ApiLogLike {
  id: number | string;
  at: Date | string;
  action: string | null;
  status: number;
  ms: number | null;
  runId?: string | null;
}

/** Actions that are plumbing, not agent work (polled every minute or so). */
const QUIET_ACTIONS = new Set(["manifest", "iris_activity"]);

/**
 * One Agent API request-log row → an `intos` activity, or null for rows that
 * are not agent work (manifest / activity polls, unauthenticated or unknown
 * calls). The title names the action only — never parameters or the question.
 */
export function activityFromApiLog(row: ApiLogLike, actionNames: Record<string, string> = {}): Activity | null {
  if (!row.action || QUIET_ACTIONS.has(row.action)) return null;
  const failed = Number(row.status) >= 400;
  const label =
    row.action === "ask_iris"
      ? "IntelligenceOS asked IRIS a question"
      : row.action === "iris_brain"
        ? "IntelligenceOS read the IRIS brain"
        : row.action === "iris_memory"
          ? "IntelligenceOS read the IRIS data memory"
          : `IntelligenceOS read ${actionNames[row.action] ? `"${actionNames[row.action]}"` : row.action}`;
  const end = iso(row.at);
  const ms = nonNeg(row.ms);
  return makeActivity({
    id: `api-${row.id}`,
    kind: "intos",
    state: failed ? "failed" : "done",
    title: failed ? `${label} (refused or failed, ${row.status})` : label,
    ref: row.runId ? `run-${row.runId}` : null,
    count: 1,
    durationMs: ms,
    actorRole: "IntelligenceOS",
    startedAt: end && ms != null ? new Date(Date.parse(end) - ms).toISOString() : end,
    endedAt: end,
  });
}

export interface InvoiceRunLike {
  id: string;
  status: string;
  started_at: Date | string;
  finished_at: Date | string | null;
}

/** An Invoice Agent run → an `ask` activity (started / done / failed). The instruction text is never used. */
export function activityFromInvoiceRun(r: InvoiceRunLike): Activity {
  const state: ActivityState =
    r.status === "running" ? "started" : r.status === "failed" ? "failed" : r.status === "needs_approval" ? "waiting" : "done";
  const start = iso(r.started_at);
  const end = state === "started" ? null : iso(r.finished_at) ?? start;
  const words: Record<ActivityState, string> = {
    started: "Invoice Agent is working on a request",
    done: r.status === "cancelled" ? "Invoice Agent request was cancelled" : "Invoice Agent answered a request",
    failed: "Invoice Agent request failed",
    waiting: "Invoice Agent request is waiting for approval",
  };
  return makeActivity({
    id: `inv-run-${r.id}`,
    kind: "ask",
    state,
    title: words[state],
    ref: `inv-run-${r.id}`,
    durationMs: start && end ? Math.max(0, Date.parse(end) - Date.parse(start)) : null,
    actorRole: "a finance user",
    startedAt: start,
    endedAt: end,
  });
}

export interface InvoiceApprovalLike {
  id: string;
  action: string;
  status: string;
  created_at: Date | string;
  decided_at: Date | string | null;
}

/** An Invoice Agent approval → a `proposal` (waiting) or a decided `action`. Only the tool name is shown. */
export function activityFromInvoiceApproval(a: InvoiceApprovalLike): Activity {
  const tool = String(a.action || "an action").replace(/[^a-z0-9_ -]/gi, "").slice(0, 60);
  if (a.status === "pending") {
    return makeActivity({
      id: `inv-appr-${a.id}`,
      kind: "proposal",
      state: "waiting",
      title: `Invoice Agent prepared ${tool} for approval`,
      ref: `inv-appr-${a.id}`,
      startedAt: iso(a.created_at),
    });
  }
  const verb = a.status === "approved" ? "approved" : a.status === "rejected" ? "rejected" : a.status === "expired" ? "expired" : a.status;
  return makeActivity({
    id: `inv-appr-${a.id}`,
    kind: "action",
    state: "done",
    title: `Invoice Agent ${tool} was ${verb}`,
    ref: `inv-appr-${a.id}`,
    startedAt: iso(a.created_at),
    endedAt: iso(a.decided_at) ?? iso(a.created_at),
  });
}

/** Merge sources: dedupe by id, newest first, apply `since`, bounded. */
export function mergeActivities(lists: Activity[][], { since = null, limit = DEFAULT_LIMIT }: { since?: number | null; limit?: number } = {}): Activity[] {
  const seen = new Set<string>();
  const out: Activity[] = [];
  for (const list of lists) {
    for (const a of list) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      out.push(a);
    }
  }
  out.sort((x, y) => activityTime(y) - activityTime(x));
  const filtered = since == null ? out : out.filter((a) => activityTime(a) >= since);
  return filtered.slice(0, limit);
}
