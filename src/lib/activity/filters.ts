import { ACTIVITY_KINDS, type ActivityKind } from "./core";

/**
 * URL filters of the admin "User Activity" page, shared by the page and its CSV
 * export so both always show the same rows. Pure (no DB) for unit tests.
 */
export const ACTIVITY_RANGES = [
  { value: "24h", label: "Last 24 hours", ms: 24 * 3_600_000 },
  { value: "7d", label: "Last 7 days", ms: 7 * 86_400_000 },
  { value: "30d", label: "Last 30 days", ms: 30 * 86_400_000 },
  { value: "90d", label: "Last 90 days", ms: 90 * 86_400_000 },
  { value: "all", label: "All time", ms: 0 },
] as const;
export type ActivityRange = (typeof ACTIVITY_RANGES)[number]["value"];
export const DEFAULT_RANGE: ActivityRange = "7d";

export interface ActivityParams {
  user: string;
  kind: ActivityKind | "";
  q: string;
  range: ActivityRange;
  page: number;
}

type Raw = Record<string, string | string[] | undefined> | URLSearchParams;

function get(sp: Raw, k: string): string {
  const v = sp instanceof URLSearchParams ? sp.get(k) : sp[k];
  return (Array.isArray(v) ? v[0] : v ?? "").trim();
}

export function parseActivityParams(sp: Raw): ActivityParams {
  const kind = get(sp, "kind");
  const range = get(sp, "range");
  return {
    user: get(sp, "user").slice(0, 191),
    kind: ACTIVITY_KINDS.includes(kind as ActivityKind) ? (kind as ActivityKind) : "",
    q: get(sp, "q").slice(0, 100),
    range: ACTIVITY_RANGES.some((r) => r.value === range) ? (range as ActivityRange) : DEFAULT_RANGE,
    page: Math.max(1, Math.min(10_000, Number(get(sp, "page")) || 1)),
  };
}

/** Start of the selected range (undefined = all time). */
export function rangeStart(range: ActivityRange, now = Date.now()): Date | undefined {
  const r = ACTIVITY_RANGES.find((x) => x.value === range);
  return r && r.ms ? new Date(now - r.ms) : undefined;
}

/** Query string for a set of filters (defaults left out to keep URLs short). */
export function activityQuery(p: Partial<ActivityParams>): string {
  const s = new URLSearchParams();
  if (p.user) s.set("user", p.user);
  if (p.kind) s.set("kind", p.kind);
  if (p.q) s.set("q", p.q);
  if (p.range && p.range !== DEFAULT_RANGE) s.set("range", p.range);
  if (p.page && p.page > 1) s.set("page", String(p.page));
  return s.toString();
}
