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
  // Explicit windows: the bounds come from the `from` / `to` URL params.
  { value: "date", label: "On a date…", ms: 0 },
  { value: "custom", label: "Custom range…", ms: 0 },
] as const;
export type ActivityRange = (typeof ACTIVITY_RANGES)[number]["value"];
export const DEFAULT_RANGE: ActivityRange = "7d";

export interface ActivityParams {
  user: string;
  kind: ActivityKind | "";
  q: string;
  range: ActivityRange;
  /** ISO timestamps, only used with range "date" / "custom" ("" = open-ended). */
  from: string;
  to: string;
  page: number;
}

type Raw = Record<string, string | string[] | undefined> | URLSearchParams;

function get(sp: Raw, k: string): string {
  const v = sp instanceof URLSearchParams ? sp.get(k) : sp[k];
  return (Array.isArray(v) ? v[0] : v ?? "").trim();
}

/** A valid ISO timestamp, normalised; "" for anything else. */
function isoOrEmpty(v: string): string {
  if (!v || v.length > 40) return "";
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : "";
}

export function isExplicitRange(range: ActivityRange): boolean {
  return range === "date" || range === "custom";
}

export function parseActivityParams(sp: Raw): ActivityParams {
  const kind = get(sp, "kind");
  const range = (ACTIVITY_RANGES.some((r) => r.value === get(sp, "range")) ? get(sp, "range") : DEFAULT_RANGE) as ActivityRange;
  let from = isExplicitRange(range) ? isoOrEmpty(get(sp, "from")) : "";
  let to = isExplicitRange(range) ? isoOrEmpty(get(sp, "to")) : "";
  if (from && to && from > to) [from, to] = [to, from]; // picked backwards: swap
  return {
    user: get(sp, "user").slice(0, 191),
    kind: ACTIVITY_KINDS.includes(kind as ActivityKind) ? (kind as ActivityKind) : "",
    q: get(sp, "q").slice(0, 100),
    range,
    from,
    to,
    page: Math.max(1, Math.min(10_000, Number(get(sp, "page")) || 1)),
  };
}

/** Start of a preset range (undefined = all time / explicit window). */
export function rangeStart(range: ActivityRange, now = Date.now()): Date | undefined {
  const r = ACTIVITY_RANGES.find((x) => x.value === range);
  return r && r.ms ? new Date(now - r.ms) : undefined;
}

/**
 * The time window to query: a preset counts back from now; "date" / "custom"
 * use the explicit from/to (either may be open). `to` is exclusive.
 */
export function resolveWindow(p: Pick<ActivityParams, "range" | "from" | "to">, now = Date.now()): { from?: Date; to?: Date } {
  if (isExplicitRange(p.range)) {
    return { from: p.from ? new Date(p.from) : undefined, to: p.to ? new Date(p.to) : undefined };
  }
  return { from: rangeStart(p.range, now) };
}

// ── Browser-local <input> values (date / datetime-local are local time) ──

const pad = (n: number) => String(n).padStart(2, "0");

/** Date → "YYYY-MM-DD" in the runtime's local time zone. */
export function toDateInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Date → "YYYY-MM-DDTHH:mm" in the runtime's local time zone. */
export function toDateTimeInput(d: Date): string {
  return `${toDateInput(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A whole local day ("YYYY-MM-DD") as an ISO [from, to) window; null if invalid. */
export function dayWindow(day: string): { from: string; to: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(start.getTime())) return null;
  const end = new Date(start);
  end.setDate(end.getDate() + 1); // DST-safe: next local midnight
  return { from: start.toISOString(), to: end.toISOString() };
}

/** "YYYY-MM-DDTHH:mm" (local) → ISO; "" if empty/invalid. */
export function localInputToIso(v: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return "";
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/)!;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

/** Query string for a set of filters (defaults left out to keep URLs short). */
export function activityQuery(p: Partial<ActivityParams>): string {
  const s = new URLSearchParams();
  if (p.user) s.set("user", p.user);
  if (p.kind) s.set("kind", p.kind);
  if (p.q) s.set("q", p.q);
  if (p.range && p.range !== DEFAULT_RANGE) s.set("range", p.range);
  if (p.range && isExplicitRange(p.range)) {
    if (p.from) s.set("from", p.from);
    if (p.to) s.set("to", p.to);
  }
  if (p.page && p.page > 1) s.set("page", String(p.page));
  return s.toString();
}
