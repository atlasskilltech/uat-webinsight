import "server-only";
import { query } from "@/lib/db";
import { getLatestDataDate } from "@/lib/metrics";
import type { AgentUser } from "@/lib/agent-api/common";
import { addDays, todayUtc } from "@/lib/agent-api/common";
import { IRIS } from "./persona";
import { record } from "./activity";
import {
  BRAIN_VERSION,
  type BrainFacts,
  type BrainGap,
  type Observation,
  buildObservations,
  buildVolumes,
  isStale,
} from "./brain-core";

/**
 * IRIS brain — a snapshot of what needs attention across the workspace areas
 * the key (and acting user) may read. Built on demand and cached IN MEMORY per
 * visibility (key scopes + acting user), rebuilt at most once per 5 minutes,
 * single-flight. No table is written (the app has no key-value settings table;
 * `AppSettings` is a fixed-column singleton), so a restart simply rebuilds on
 * the next read.
 *
 * Figures come from the same queries / handlers as the read actions
 * (`seo_summary`, `invoice_overview`, …) so the brain never disagrees with them.
 */

export const REBUILD_MIN_MS = 5 * 60_000;

/** Areas the brain covers, in display order (each is a read scope). */
export const BRAIN_AREAS = ["work.read", "issues.read", "operations.read", "seo.read", "reports.read", "invoices.read"] as const;

export interface Brain {
  agent: string;
  portal: string;
  version: number;
  builtAt: string;
  stale: boolean;
  building: boolean;
  nextRebuildAfter: string;
  scope: { areas: string[]; actingAs: "key" | "user" };
  volumes: Record<string, unknown>;
  observations: Observation[];
  gaps: BrainGap[];
  note: string;
}

type Facts = BrainFacts;

/** The brain areas this key + user may read (reuses the manifest gating). */
export async function readableAreas(scopes: string[], user: AgentUser | null): Promise<string[]> {
  const { allowedActions } = await import("@/lib/agent-api/actions");
  const allowed = new Set(allowedActions(scopes, user).map((a) => a.scope));
  return BRAIN_AREAS.filter((a) => allowed.has(a));
}

const n = (v: unknown) => Number(v ?? 0) || 0;

// ─── Collectors (one per area; a failure becomes a gap, never a zero) ───

async function collectTasks(): Promise<NonNullable<Facts["tasks"]>> {
  const soon = new Date(addDays(todayUtc(), 7) + "T23:59:59Z");
  const rows = await query<{ total: number; open: number; overdue: number; overdueHi: number; blocked: number; dueSoon: number }>(
    "SELECT COUNT(*) AS total, " +
      "SUM(`status` NOT IN ('done','cancelled')) AS open, " +
      "SUM(`status` NOT IN ('done','cancelled') AND `dueDate` IS NOT NULL AND `dueDate` < NOW(3)) AS overdue, " +
      "SUM(`status` NOT IN ('done','cancelled') AND `dueDate` IS NOT NULL AND `dueDate` < NOW(3) AND `priority` IN ('high','urgent')) AS overdueHi, " +
      "SUM(`status` = 'blocked') AS blocked, " +
      "SUM(`status` NOT IN ('done','cancelled') AND `dueDate` IS NOT NULL AND `dueDate` >= NOW(3) AND `dueDate` <= ?) AS dueSoon " +
      "FROM `Task`",
    [soon],
  );
  const r = rows[0] ?? ({} as Record<string, number>);
  return { total: n(r.total), open: n(r.open), overdue: n(r.overdue), overdueHighOrUrgent: n(r.overdueHi), blocked: n(r.blocked), dueWithin7Days: n(r.dueSoon) };
}

async function collectIssues(): Promise<NonNullable<Facts["issues"]>> {
  const [bySev, extra] = await Promise.all([
    query<{ severity: string; c: number }>(
      "SELECT `severity`, COUNT(*) AS c FROM `TechnicalIssue` WHERE `status` IN ('open','in_progress') GROUP BY `severity`",
    ),
    query<{ pending: number; oldestCritical: Date | null }>(
      "SELECT SUM(`approvalStatus` = 'pending') AS pending, " +
        "MIN(CASE WHEN `severity` = 'critical' THEN `dateDiscovered` END) AS oldestCritical " +
        "FROM `TechnicalIssue` WHERE `status` IN ('open','in_progress')",
    ),
  ]);
  const bySeverity = Object.fromEntries(bySev.map((r) => [r.severity, n(r.c)]));
  const oldest = extra[0]?.oldestCritical ? new Date(extra[0].oldestCritical).getTime() : null;
  return {
    open: bySev.reduce((s, r) => s + n(r.c), 0),
    bySeverity,
    awaitingApproval: n(extra[0]?.pending),
    oldestCriticalDays: oldest ? Math.floor((Date.now() - oldest) / 86_400_000) : null,
  };
}

async function collectOperations(): Promise<NonNullable<Facts["operations"]>> {
  const rows = await query<{ monitored: number; down: number; degraded: number; downSince: Date | null; expiring: number; expired: number; soonest: Date | null }>(
    "SELECT SUM(`monitorEnabled` = 1) AS monitored, " +
      "SUM(`monitorEnabled` = 1 AND `monitorState` = 'down') AS down, " +
      "SUM(`monitorEnabled` = 1 AND `monitorState` = 'degraded') AS degraded, " +
      "MIN(CASE WHEN `monitorEnabled` = 1 AND `monitorState` = 'down' THEN `downSince` END) AS downSince, " +
      "SUM(`sslExpiry` IS NOT NULL AND `sslExpiry` >= NOW(3) AND `sslExpiry` <= NOW(3) + INTERVAL 30 DAY) AS expiring, " +
      "SUM(`sslExpiry` IS NOT NULL AND `sslExpiry` < NOW(3)) AS expired, " +
      "MIN(CASE WHEN `sslExpiry` >= NOW(3) THEN `sslExpiry` END) AS soonest " +
      "FROM `ServerAsset` WHERE `status` <> 'retired'",
  );
  const r = rows[0] ?? ({} as Record<string, never>);
  const downSince = r.downSince ? new Date(r.downSince).getTime() : null;
  const soonest = r.soonest ? new Date(r.soonest).getTime() : null;
  const expiring = n(r.expiring);
  return {
    monitored: n(r.monitored),
    down: n(r.down),
    degraded: n(r.degraded),
    longestDownMinutes: downSince ? Math.max(0, Math.round((Date.now() - downSince) / 60_000)) : null,
    sslExpiringWithin30Days: expiring,
    sslExpired: n(r.expired),
    soonestSslDays: soonest && expiring ? Math.max(0, Math.floor((soonest - Date.now()) / 86_400_000)) : null,
  };
}

async function collectSeo(user: AgentUser | null): Promise<NonNullable<Facts["seo"]>> {
  const { ACTIONS } = await import("@/lib/agent-api/actions");
  const action = ACTIONS.find((a) => a.id === "seo_summary")!;
  const [summary, latest] = await Promise.all([
    action.run({ path: {}, query: {}, user }) as Promise<{
      range: { from: string; to: string };
      searchConsole: { hasData: boolean; clicks: number; impressions: number; changeVsPrevious: Record<string, { value: number | null }> };
      analytics: { hasData: boolean; views: number; activeUsers: number; changeVsPrevious: Record<string, { value: number | null }> };
    }>,
    getLatestDataDate(),
  ]);
  const sc = summary.searchConsole;
  const ga = summary.analytics;
  const v = (x: { value: number | null } | undefined) => (x && typeof x.value === "number" ? Math.round(x.value * 10) / 10 : null);
  return {
    range: summary.range,
    hasData: sc.hasData || ga.hasData,
    latestDataDate: latest ? latest.toISOString().slice(0, 10) : null,
    change: {
      clicks: sc.hasData ? v(sc.changeVsPrevious.clicks) : null,
      impressions: sc.hasData ? v(sc.changeVsPrevious.impressions) : null,
      views: ga.hasData ? v(ga.changeVsPrevious.views) : null,
      activeUsers: ga.hasData ? v(ga.changeVsPrevious.activeUsers) : null,
    },
    current: { clicks: sc.clicks, impressions: sc.impressions, views: ga.views, activeUsers: ga.activeUsers },
  };
}

async function collectReports(): Promise<NonNullable<Facts["reports"]>> {
  const rows = await query<{ total: number; lastWeekly: Date | null; lastMonthly: Date | null; drafts: number }>(
    "SELECT COUNT(*) AS total, " +
      "MAX(CASE WHEN `type` = 'weekly' THEN `periodEnd` END) AS lastWeekly, " +
      "MAX(CASE WHEN `type` = 'monthly' THEN `periodEnd` END) AS lastMonthly, " +
      "SUM(`status` = 'draft' AND `createdAt` < NOW(3) - INTERVAL 3 DAY) AS drafts " +
      "FROM `Report`",
  );
  const r = rows[0] ?? ({} as Record<string, never>);
  const d = (x: Date | null) => (x ? new Date(x).toISOString().slice(0, 10) : null);
  return { total: n(r.total), lastWeeklyEnd: d(r.lastWeekly), lastMonthlyEnd: d(r.lastMonthly), staleDrafts: n(r.drafts) };
}

async function collectInvoices(user: AgentUser | null): Promise<NonNullable<Facts["invoices"]>> {
  const { ACTIONS } = await import("@/lib/agent-api/actions");
  const action = ACTIONS.find((a) => a.id === "invoice_overview")!;
  const res = (await action.run({ path: {}, query: {}, user })) as
    | { available: false; note: string }
    | { available: true; totalInvoices: number; outstanding: NonNullable<Facts["invoices"]>["outstanding"]; overdue: NonNullable<Facts["invoices"]>["overdue"] };
  if (!res.available) return { available: false, note: res.note, total: 0, outstanding: [], overdue: [] };
  return { available: true, total: res.totalInvoices, outstanding: res.outstanding, overdue: res.overdue };
}

/** Gather facts for the given areas. Each area is independent: a failure is a gap. */
export async function collectFacts(areas: string[], user: AgentUser | null): Promise<{ facts: Facts; gaps: BrainGap[] }> {
  const facts: Facts = {};
  const gaps: BrainGap[] = [];
  const jobs: Array<[string, () => Promise<void>]> = [
    ["work.read", async () => void (facts.tasks = await collectTasks())],
    ["issues.read", async () => void (facts.issues = await collectIssues())],
    ["operations.read", async () => void (facts.operations = await collectOperations())],
    ["seo.read", async () => void (facts.seo = await collectSeo(user))],
    ["reports.read", async () => void (facts.reports = await collectReports())],
    ["invoices.read", async () => void (facts.invoices = await collectInvoices(user))],
  ];
  await Promise.all(
    jobs
      .filter(([area]) => areas.includes(area))
      .map(async ([area, run]) => {
        try {
          await run();
        } catch (e) {
          const status = (e as { status?: number } | null)?.status;
          gaps.push({ area, error: status === 403 ? "Not permitted for the acting user." : "Could not be read right now." });
        }
      }),
  );
  if (facts.invoices && !facts.invoices.available) gaps.push({ area: "invoices.read", error: facts.invoices.note ?? "Not available." });
  return { facts, gaps };
}

// ─── Cache (per visibility), single-flight, ≤ 1 rebuild / 5 min ───

interface CacheEntry {
  brain: Brain | null;
  builtAtMs: number;
  inflight: Promise<Brain> | null;
}
const g = globalThis as unknown as { __irisBrainCache?: Map<string, CacheEntry> };
const cache = () => (g.__irisBrainCache ??= new Map());

export function resetBrainCache(): void {
  g.__irisBrainCache = new Map();
}

async function build(areas: string[], user: AgentUser | null, origin: string | null): Promise<Brain> {
  const ref = record({ kind: "brain", state: "started", title: "Rebuilding the IRIS brain", actorEmail: user?.email ?? null });
  try {
    const now = Date.now();
    const { facts, gaps } = await collectFacts(areas, user);
    const builtAt = new Date(now).toISOString();
    const observations = buildObservations(facts, { now, origin });
    record({ kind: "brain", state: "done", ref, title: `IRIS brain rebuilt with ${observations.length} observations`, count: observations.length, actorEmail: user?.email ?? null });
    return {
      agent: IRIS.name,
      portal: IRIS.portal,
      version: BRAIN_VERSION,
      builtAt,
      stale: isStale(builtAt, now),
      building: false,
      nextRebuildAfter: new Date(now + REBUILD_MIN_MS).toISOString(),
      scope: { areas, actingAs: user ? "user" : "key" },
      volumes: buildVolumes(facts),
      observations,
      gaps,
      note: "A snapshot (rebuilt at most every 5 minutes). Quote live figures from the read actions; say 'as of the snapshot' when using these.",
    };
  } catch (e) {
    record({ kind: "brain", state: "failed", ref, title: "IRIS brain rebuild failed", actorEmail: user?.email ?? null });
    throw e;
  }
}

/** The brain for this key + user: cached, rebuilt at most once per 5 minutes, single-flight. */
export async function getBrain(opts: { scopes: string[]; user: AgentUser | null; origin?: string | null; now?: number }): Promise<Brain> {
  const areas = await readableAreas(opts.scopes, opts.user);
  const key = `${areas.join(",")}|${opts.user ? opts.user.email.toLowerCase() : "key"}`;
  const now = opts.now ?? Date.now();
  const c = cache();
  let entry = c.get(key);
  if (!entry) {
    entry = { brain: null, builtAtMs: 0, inflight: null };
    c.set(key, entry);
  }
  if (entry.brain && now - entry.builtAtMs < REBUILD_MIN_MS) {
    return { ...entry.brain, stale: isStale(entry.brain.builtAt, now) };
  }
  if (!entry.inflight) {
    const e = entry;
    e.inflight = build(areas, opts.user, opts.origin ?? null)
      .then((b) => {
        e.brain = b;
        e.builtAtMs = Date.parse(b.builtAt);
        return b;
      })
      .finally(() => {
        e.inflight = null;
      });
  }
  try {
    return await entry.inflight;
  } catch (err) {
    // Keep serving the last good snapshot, labelled stale-ish via builtAt.
    if (entry.brain) return { ...entry.brain, stale: isStale(entry.brain.builtAt, now), gaps: [...entry.brain.gaps, { area: "brain", error: "The latest rebuild failed; this is the previous snapshot." }] };
    throw err;
  }
}
