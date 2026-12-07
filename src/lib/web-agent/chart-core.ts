/**
 * ATLAS Agent Standard §7 — charts. The AGENT decides whether a chart helps and
 * which kind (no keyword picks the kind), but a requested kind is applied only
 * where it FITS the data: never a pie of more than 8 slices or with negative
 * values, never a line of fewer than 3 points. Otherwise the data's own shape
 * decides (period labels → line, ≤ 6 shares → pie, else bar).
 * Port of AILA's `kindFor` / `fitsKind` / `bestKind` / `modelChart`.
 */

export type ChartKind = "bar" | "line" | "pie";
export interface ChartSeries {
  name: string;
  values: number[];
}
export interface AgentChart {
  title: string;
  kind: ChartKind;
  labels: string[];
  series: ChartSeries[];
}

export const MAX_SERIES = 6;
export const MAX_POINTS = 60;
const PERIOD_RE = /^(\d{4}([-/]\d{1,2}([-/]\d{1,2})?)?|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(\s+\d{2,4})?|q[1-4](\s+\d{2,4})?|w(ee)?k\s*\d+|week\s+\d+|\d{1,2}[-/]\d{1,2}([-/]\d{2,4})?|mon|tue|wed|thu|fri|sat|sun)/i;

export function looksLikePeriods(labels: string[]): boolean {
  if (labels.length < 3) return false;
  return labels.filter((l) => PERIOD_RE.test(String(l).trim())).length / labels.length >= 0.8;
}

export function fitsKind(kind: ChartKind, c: Pick<AgentChart, "labels" | "series">): boolean {
  if (kind === "pie") {
    if (c.series.length !== 1 || c.labels.length < 2 || c.labels.length > 8) return false;
    return c.series[0].values.every((v) => v >= 0) && c.series[0].values.some((v) => v > 0);
  }
  if (kind === "line") return c.labels.length >= 3;
  return c.labels.length >= 1;
}

export function bestKind(c: Pick<AgentChart, "labels" | "series">): ChartKind {
  if (looksLikePeriods(c.labels)) return "line";
  if (fitsKind("pie", c) && c.labels.length <= 6) return "pie";
  return "bar";
}

export function kindFor(requested: unknown, c: Pick<AgentChart, "labels" | "series">): ChartKind {
  const r = String(requested ?? "auto").toLowerCase();
  if ((r === "bar" || r === "line" || r === "pie") && fitsKind(r, c)) return r;
  return bestKind(c);
}

/**
 * Validate a chart the model asked for. Finite numbers only, ≤ 6 series,
 * ≤ 60 points, every series the length of the labels. null = not drawable.
 */
export function cleanChart(raw: unknown): AgentChart | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const labels = Array.isArray(o.labels) ? o.labels.slice(0, MAX_POINTS).map((l) => String(l ?? "").slice(0, 60)) : [];
  if (!labels.length) return null;
  const seriesIn = Array.isArray(o.series) ? o.series.slice(0, MAX_SERIES) : [];
  const series: ChartSeries[] = [];
  for (const s of seriesIn) {
    if (!s || typeof s !== "object") continue;
    const so = s as Record<string, unknown>;
    const vals = Array.isArray(so.values) ? so.values.slice(0, labels.length).map((v) => Number(v)) : [];
    if (vals.length !== labels.length || !vals.every((v) => Number.isFinite(v))) continue;
    series.push({ name: String(so.name ?? `Series ${series.length + 1}`).slice(0, 60), values: vals });
  }
  if (!series.length) return null;
  const base = { labels, series };
  return { title: String(o.title ?? "Chart").slice(0, 120), kind: kindFor(o.kind, base), labels, series };
}

/** Did the person ask for a picture? (The model still decides when they did not.) */
export function wantsVisual(question: string): boolean {
  return /\b(chart|graph|plot|visuali[sz]e|visual|pie|bar\s*chart|line\s*chart|trend\s*line|diagram)\b/i.test(String(question ?? ""));
}

export const CHART_RULE =
  "Charts: YOU decide whether a chart helps. Call `show_chart` when the answer is a comparison, a share of a whole or a change over time with 2+ numbers (choose line for change over time, pie for a share in 2–6 parts, bar for comparisons; or kind=auto). Do NOT chart a single number or a lookup. If the person asked for a chart or graph, always draw one. Use only numbers you got from tools.";
