/**
 * IRIS brain — the PURE part: facts gathered from the workspace → volumes +
 * observations (what is wrong, the question to ask, the fix). No I/O, so every
 * rule is tested offline against a fixture (test/iris.test.ts).
 *
 * Shape follows IntelligenceOS docs/AGENT_BRAIN_ARCHITECTURE.md and what its
 * brain-health check reads: `builtAt`, `stale`, `building`, `observations[]`
 * (`severity`, `title`) and `gaps[]`.
 */

export const BRAIN_VERSION = 1;
export const STALE_HOURS = 26;

export type Severity = "high" | "medium" | "low";

export interface Observation {
  id: string;
  area: string; // the read scope it came from, e.g. "work.read"
  severity: Severity;
  title: string;
  count: number;
  question: string;
  fix: string;
  link: string | null;
}

export interface BrainGap {
  area: string;
  error: string;
}

/** Facts per area. An area left undefined was out of scope or failed (then it is in `gaps`). */
export interface BrainFacts {
  tasks?: {
    total: number;
    open: number;
    overdue: number;
    overdueHighOrUrgent: number;
    blocked: number;
    dueWithin7Days: number;
  };
  issues?: {
    open: number;
    bySeverity: Record<string, number>;
    awaitingApproval: number;
    oldestCriticalDays: number | null;
  };
  operations?: {
    monitored: number;
    down: number;
    degraded: number;
    longestDownMinutes: number | null;
    sslExpiringWithin30Days: number;
    sslExpired: number;
    soonestSslDays: number | null;
  };
  seo?: {
    range: { from: string; to: string };
    hasData: boolean;
    latestDataDate: string | null;
    /** Percent change vs the previous period of the same length (null = no comparison). */
    change: { clicks: number | null; impressions: number | null; views: number | null; activeUsers: number | null };
    current: { clicks: number; impressions: number; views: number; activeUsers: number };
  };
  reports?: {
    total: number;
    lastWeeklyEnd: string | null;
    lastMonthlyEnd: string | null;
    staleDrafts: number;
  };
  invoices?: {
    available: boolean;
    note?: string;
    total: number;
    outstanding: Array<{ direction: string; currency: string; amount: string; invoices: number }>;
    overdue: Array<{ direction: string; invoices: number; amount: string }>;
  };
}

export const SEO_DROP_PCT = 20; // a drop of 20%+ vs the previous period is worth a look
export const SEO_SEVERE_DROP_PCT = 40;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const DAY = 86_400_000;

function daysBetween(fromIso: string, now: number): number {
  return Math.floor((now - Date.parse(fromIso + (fromIso.length === 10 ? "T00:00:00Z" : ""))) / DAY);
}

/** Facts → observations, most severe first. `origin` makes links absolute (same-site https). */
export function buildObservations(f: BrainFacts, { now = Date.now(), origin = null }: { now?: number; origin?: string | null } = {}): Observation[] {
  const out: Observation[] = [];
  const link = (p: string) => (origin ? `${origin}${p}` : p);
  const add = (o: Omit<Observation, "link"> & { path: string }) => {
    const { path, ...rest } = o;
    out.push({ ...rest, link: link(path) });
  };

  // ─── Work ───
  if (f.tasks) {
    const t = f.tasks;
    if (t.overdue > 0) {
      add({
        id: "tasks_overdue", area: "work.read", severity: t.overdueHighOrUrgent > 0 ? "high" : "medium", count: t.overdue,
        title: `${plural(t.overdue, "task")} overdue${t.overdueHighOrUrgent ? ` (${t.overdueHighOrUrgent} high or urgent)` : ""}`,
        question: "Which overdue tasks are still relevant, and who is picking them up?",
        fix: "Review the overdue list in My Work: re-date, re-assign or close each one.", path: "/work",
      });
    }
    if (t.blocked > 0) {
      add({
        id: "tasks_blocked", area: "work.read", severity: "medium", count: t.blocked,
        title: `${plural(t.blocked, "task")} blocked`,
        question: "What is blocking these tasks, and who can unblock them?",
        fix: "Open each blocked task, record the blocker and the next action.", path: "/work",
      });
    }
    if (t.dueWithin7Days > 0) {
      add({
        id: "tasks_due_soon", area: "work.read", severity: "low", count: t.dueWithin7Days,
        title: `${plural(t.dueWithin7Days, "task")} due in the next 7 days`,
        question: "Are the tasks due this week on track?",
        fix: "Check progress on this week's tasks in My Work.", path: "/work",
      });
    }
  }

  // ─── Technical issues ───
  if (f.issues) {
    const i = f.issues;
    const critical = i.bySeverity.critical ?? 0;
    const high = i.bySeverity.high ?? 0;
    if (critical + high > 0) {
      add({
        id: "issues_critical_high", area: "issues.read", severity: critical > 0 ? "high" : "medium", count: critical + high,
        title: `${plural(critical + high, "open technical issue")} rated ${critical ? `critical (${critical})` : ""}${critical && high ? " or " : ""}${high ? `high (${high})` : ""}`,
        question: i.oldestCriticalDays != null ? `The oldest critical issue has been open ${plural(i.oldestCriticalDays, "day")} — what is holding the fix?` : "Which of these issues is being fixed first?",
        fix: "Prioritise critical and high issues in the Technical SEO Issues register and assign an owner.", path: "/issues",
      });
    }
    if (i.awaitingApproval > 0) {
      add({
        id: "issues_awaiting_approval", area: "issues.read", severity: "low", count: i.awaitingApproval,
        title: `${plural(i.awaitingApproval, "open issue")} awaiting approval`,
        question: "Who needs to approve these fixes?",
        fix: "Ask the approver to review the pending issues.", path: "/issues",
      });
    }
  }

  // ─── Servers & SSL ───
  if (f.operations) {
    const o = f.operations;
    if (o.down > 0) {
      add({
        id: "sites_down", area: "operations.read", severity: "high", count: o.down,
        title: `${plural(o.down, "monitored site")} down${o.longestDownMinutes != null ? ` (longest ${o.longestDownMinutes} min)` : ""}`,
        question: "Is the outage known and is someone on it?",
        fix: "Check Backend & Server, log the incident in the operations log and escalate to hosting.", path: "/operations",
      });
    }
    if (o.degraded > 0) {
      add({
        id: "sites_degraded", area: "operations.read", severity: "medium", count: o.degraded,
        title: `${plural(o.degraded, "monitored site")} degraded`,
        question: "Is the slowdown or error rate getting worse?",
        fix: "Look at response times in Backend & Server and investigate.", path: "/operations",
      });
    }
    if (o.sslExpired > 0) {
      add({
        id: "ssl_expired", area: "operations.read", severity: "high", count: o.sslExpired,
        title: `${plural(o.sslExpired, "SSL certificate")} expired`,
        question: "Which sites are showing browser security warnings right now?",
        fix: "Renew the expired certificates and update the expiry dates.", path: "/operations",
      });
    }
    if (o.sslExpiringWithin30Days > 0) {
      add({
        id: "ssl_expiring", area: "operations.read", severity: o.soonestSslDays != null && o.soonestSslDays <= 7 ? "high" : "medium",
        count: o.sslExpiringWithin30Days,
        title: `${plural(o.sslExpiringWithin30Days, "SSL certificate")} expiring within 30 days${o.soonestSslDays != null ? ` (soonest in ${plural(o.soonestSslDays, "day")})` : ""}`,
        question: "Is auto-renewal set up for these certificates?",
        fix: "Renew or confirm auto-renewal before the expiry date.", path: "/operations",
      });
    }
  }

  // ─── SEO & analytics trend ───
  if (f.seo) {
    const s = f.seo;
    if (!s.hasData) {
      add({
        id: "seo_no_data", area: "seo.read", severity: "medium", count: 0,
        title: `No Search Console or GA4 data for ${s.range.from} to ${s.range.to}`,
        question: "Is the Google connection or the CSV import up to date?",
        fix: "Sync Google or import fresh CSVs in Settings → Data & Imports.", path: "/settings",
      });
    } else {
      if (s.latestDataDate && daysBetween(s.latestDataDate, now) > 7) {
        add({
          id: "seo_data_stale", area: "seo.read", severity: "medium", count: daysBetween(s.latestDataDate, now),
          title: `Website data is ${plural(daysBetween(s.latestDataDate, now), "day")} old (latest ${s.latestDataDate})`,
          question: "Has the Google sync or the weekly import stopped?",
          fix: "Re-sync Google or import the latest CSVs.", path: "/settings",
        });
      }
      const drops = (
        [
          ["clicks", "Search clicks"],
          ["impressions", "Search impressions"],
          ["views", "GA4 page views"],
          ["activeUsers", "GA4 active users"],
        ] as const
      )
        .map(([k, label]) => ({ k, label, pct: s.change[k] }))
        .filter((d) => d.pct != null && d.pct <= -SEO_DROP_PCT);
      for (const d of drops) {
        const pct = Math.round(Math.abs(d.pct!));
        add({
          id: `seo_drop_${d.k}`, area: "seo.read", severity: pct >= SEO_SEVERE_DROP_PCT ? "high" : "medium", count: pct,
          title: `${d.label} down ${pct}% vs the previous period (${s.range.from} to ${s.range.to})`,
          question: "Which pages or queries lost the most, and did anything change on the site?",
          fix: "Compare top pages and queries for both periods in SEO & Analytics; audit the pages that dropped.", path: "/seo",
        });
      }
    }
  }

  // ─── Reports ───
  if (f.reports) {
    const r = f.reports;
    const weeklyAge = r.lastWeeklyEnd ? daysBetween(r.lastWeeklyEnd.slice(0, 10), now) : null;
    if (weeklyAge == null || weeklyAge > 7) {
      add({
        id: "report_weekly_due", area: "reports.read", severity: "medium", count: weeklyAge ?? 0,
        title: weeklyAge == null ? "No weekly report has been generated yet" : `Weekly report due — the last one ended ${plural(weeklyAge, "day")} ago`,
        question: "Is this week's report for management being prepared?",
        fix: "Generate the weekly report in Reports & History, edit the summary and mark it Final.", path: "/reports",
      });
    }
    if (r.staleDrafts > 0) {
      add({
        id: "report_drafts", area: "reports.read", severity: "low", count: r.staleDrafts,
        title: `${plural(r.staleDrafts, "report")} still in draft after 3 days`,
        question: "Are these drafts ready to be finalised and shared?",
        fix: "Review the drafts and mark them Final (or delete the ones not needed).", path: "/reports",
      });
    }
  }

  // ─── Invoices ───
  if (f.invoices && f.invoices.available) {
    const overdue = f.invoices.overdue.filter((o) => o.invoices > 0);
    const n = overdue.reduce((s, o) => s + o.invoices, 0);
    if (n > 0) {
      const incoming = overdue.find((o) => o.direction === "incoming")?.invoices ?? 0;
      add({
        id: "invoices_overdue", area: "invoices.read", severity: incoming > 0 ? "high" : "medium", count: n,
        title: `${plural(n, "invoice")} overdue (${overdue.map((o) => `${o.invoices} ${o.direction}`).join(", ")})`,
        question: "Which overdue bills need paying first, and which customer invoices need a follow-up?",
        fix: "Check the overdue invoices in the Invoice Agent and send them to Finance & Accounts.", path: "/invoices",
      });
    }
    const outstanding = f.invoices.outstanding.reduce((s, o) => s + o.invoices, 0);
    if (outstanding > 0) {
      add({
        id: "invoices_outstanding", area: "invoices.read", severity: "low", count: outstanding,
        title: `${plural(outstanding, "invoice")} with a balance outstanding`,
        question: "Is the outstanding balance in line with expectations?",
        fix: "Review outstanding invoices in the Invoice Agent.", path: "/invoices",
      });
    }
  }

  const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
}

/** Compact volumes per area (only areas in scope). */
export function buildVolumes(f: BrainFacts): Record<string, unknown> {
  const v: Record<string, unknown> = {};
  if (f.tasks) v.tasks = { total: f.tasks.total, open: f.tasks.open, overdue: f.tasks.overdue, blocked: f.tasks.blocked, dueWithin7Days: f.tasks.dueWithin7Days };
  if (f.issues) v.technicalIssues = { open: f.issues.open, bySeverity: f.issues.bySeverity, awaitingApproval: f.issues.awaitingApproval };
  if (f.operations) {
    v.servers = {
      monitored: f.operations.monitored, down: f.operations.down, degraded: f.operations.degraded,
      sslExpiringWithin30Days: f.operations.sslExpiringWithin30Days, sslExpired: f.operations.sslExpired,
    };
  }
  if (f.seo) v.seo = { range: f.seo.range, hasData: f.seo.hasData, latestDataDate: f.seo.latestDataDate, current: f.seo.current, changePercent: f.seo.change };
  if (f.reports) v.reports = { total: f.reports.total, lastWeeklyEnd: f.reports.lastWeeklyEnd, lastMonthlyEnd: f.reports.lastMonthlyEnd, staleDrafts: f.reports.staleDrafts };
  if (f.invoices) {
    v.invoices = f.invoices.available
      ? { total: f.invoices.total, outstanding: f.invoices.outstanding, overdue: f.invoices.overdue }
      : { available: false, note: f.invoices.note ?? "Not available." };
  }
  return v;
}

/** Whether a snapshot is stale (older than 26 h, or never built). */
export function isStale(builtAt: string | null, now = Date.now()): boolean {
  const t = builtAt ? Date.parse(builtAt) : NaN;
  return !Number.isFinite(t) || now - t > STALE_HOURS * 3600_000;
}
