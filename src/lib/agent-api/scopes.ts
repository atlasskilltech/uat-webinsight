/**
 * Scopes a Web Insight admin can grant to an IntelligenceOS key.
 *
 * The area scopes (SCOPES) are READ-ONLY: they expose information for the
 * IntelligenceOS voice/agents to read and summarise.
 *
 * One extra, opt-in scope — FULL_ACCESS_SCOPE (`actions.write`) — lets a key
 * also MAKE CHANGES through IRIS (create tasks, log work, record issues, run
 * audits, act on plain-language instructions). It is never part of SCOPE_IDS
 * or the "Read everything" preset: an admin switches it on per key (Settings →
 * Agent API → "Full access"), which changes the key's permissions, never the
 * key itself. Every change still runs AS the named user and passes the same
 * role policy and server-action guards as that user's own click.
 *
 * This module is intentionally free of `server-only` so both the API handler
 * and the client-side admin UI can import the catalogue.
 */

export interface ScopeDef {
  id: string;
  label: string;
  description: string;
}

export const SCOPES: ScopeDef[] = [
  {
    id: "overview.read",
    label: "Executive overview",
    description:
      "Top-line KPIs: open tasks, priority issues, upcoming deadlines, site up/down and the latest data date. Also lets IntelligenceOS use IRIS, Web Insight's agent (ask, brain, memory, activity) — limited to the other areas ticked here.",
  },
  {
    id: "work.read",
    label: "Work & tasks",
    description: "Tasks (status, priority, due dates, progress), their activity timeline and the daily work log.",
  },
  {
    id: "seo.read",
    label: "SEO & analytics",
    description: "Search Console and GA4 performance for the website: totals, trends, top pages and top queries.",
  },
  {
    id: "inspector.read",
    label: "Page audits",
    description: "Page Inspector audits (SEO/technical checks, Core Web Vitals) and their rules-based findings.",
  },
  {
    id: "issues.read",
    label: "Technical SEO issues",
    description: "The technical issue register: severity, status, approval workflow and linked URLs.",
  },
  {
    id: "operations.read",
    label: "Backend & server",
    description: "Server/asset inventory with monitor state and SSL expiry, plus the operations log.",
  },
  {
    id: "competitors.read",
    label: "Competitor intelligence",
    description: "Structured competitor research, keeping observations separate from assumptions.",
  },
  {
    id: "reports.read",
    label: "Reports & history",
    description: "Generated weekly/monthly reports with their executive summaries and stored snapshots.",
  },
  {
    id: "settings.read",
    label: "Site & integrations",
    description: "Website property, timezone and which Google integrations are connected (no secrets or tokens).",
  },
  {
    id: "invoices.read",
    label: "Invoice Agent (finance)",
    description:
      "The Invoice Agent: invoice counts and outstanding totals, invoices (supplier/customer, amounts, due dates, status), what the agent has done, and connected inboxes (no bank details or tokens).",
  },
];

/** The read-only area scopes (what in-app IRIS and the brain read with). */
export const SCOPE_IDS: string[] = SCOPES.map((s) => s.id);

/** The opt-in write scope: "Full access — IntelligenceOS may make changes through IRIS". */
export const FULL_ACCESS_SCOPE = "actions.write";

export const WRITE_SCOPES: ScopeDef[] = [
  {
    id: FULL_ACCESS_SCOPE,
    label: "Full access — make changes",
    description:
      "Lets IntelligenceOS make changes through IRIS as the named user: create tasks, log work, record technical issues, run page audits, and carry out plain-language instructions. Only users whose role may make changes in IRIS (Settings → IRIS agent) can use it.",
  },
];

/** Every scope a key can hold: the read areas, then the write scope. */
export const KEY_SCOPES: ScopeDef[] = [...SCOPES, ...WRITE_SCOPES];
export const KEY_SCOPE_IDS: string[] = KEY_SCOPES.map((s) => s.id);

/**
 * Scopes whose data only an ADMIN may read — the agent-side mirror of the
 * app's admin-only pages (Settings & Integrations, Agent API, User Management;
 * see ROUTES in src/lib/web-agent/tools.ts). A non-admin acting user is refused
 * these on the Agent API and never gets them as in-app read tools.
 */
export const ADMIN_ONLY_SCOPES: ReadonlySet<string> = new Set(["settings.read"]);

export const SCOPE_MAP: Record<string, ScopeDef> = Object.fromEntries(KEY_SCOPES.map((s) => [s.id, s]));

/** Presets offered in the admin UI. "Read everything" (read-only) is the default. */
export const PRESETS: Record<string, { label: string; scopes: string[] }> = {
  read_all: { label: "Read everything (recommended)", scopes: SCOPE_IDS },
  website_only: {
    label: "Website only (SEO, audits, issues)",
    scopes: ["overview.read", "seo.read", "inspector.read", "issues.read"],
  },
};

/** Keep only known scope ids, de-duplicated and in catalogue order. */
export function normaliseScopes(input: unknown): string[] {
  const set = new Set<string>();
  if (Array.isArray(input)) {
    for (const s of input) if (typeof s === "string" && SCOPE_MAP[s]) set.add(s);
  }
  return KEY_SCOPE_IDS.filter((id) => set.has(id));
}

/** Whether a key's scopes include Full access (may make changes). */
export function hasFullAccess(scopes: string[] | null | undefined): boolean {
  return Array.isArray(scopes) && scopes.includes(FULL_ACCESS_SCOPE);
}

/** Short access label for a set of scopes (shown on the key card and in the manifest). */
export function accessLabel(scopes: string[]): string {
  const valid = normaliseScopes(scopes);
  const reads = valid.filter((id) => SCOPE_IDS.includes(id));
  if (hasFullAccess(valid)) return reads.length === SCOPE_IDS.length ? "Full access (all areas)" : "Full access";
  if (!reads.length) return "No access";
  if (reads.length === SCOPE_IDS.length) return "Read only (all areas)";
  return "Read only";
}
