/**
 * ATLAS Agent Standard §3 — the read-only database tool, PURE half: request
 * validation, parameterized SQL building, secret-column stripping, paging and
 * the model's reading budget. No I/O (database.ts runs it). Every identifier is
 * validated against the live column list and then backtick-quoted; every value
 * is a `?` parameter. There is no write path: only SELECT is ever built.
 */
import { classifyField } from "@/lib/iris/redact";

export class DbToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbToolError";
  }
}

export const DB_OPS = ["list", "describe", "count", "select", "group"] as const;
export type DbOp = (typeof DB_OPS)[number];

export const FILTER_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "like", "not_like", "in", "not_in", "is_null", "not_null"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export const METRIC_FNS = ["count", "sum", "avg", "min", "max", "count_distinct"] as const;
export type MetricFn = (typeof METRIC_FNS)[number];

export interface DbFilter {
  column: string;
  op: FilterOp;
  value?: unknown;
}
export interface DbMetric {
  fn: MetricFn;
  column?: string;
}

/** Tables never readable, whatever the role: web sessions and sign-in tokens. */
export const BLOCKED_TABLES: ReadonlySet<string> = new Set(["Session", "AuthToken", "gmail_sync_locks"]);

/** Rows per call — a memory guard, not a cap on what the user can get (they page on). */
export function rowMax(env: string | undefined = process.env.IRIS_DB_ROW_MAX): number {
  const n = Number(env);
  if (!Number.isFinite(n) || n <= 0) return 10_000;
  return Math.min(100_000, Math.max(10_000, Math.floor(n)));
}

/** Characters of tool output the MODEL may read in one turn (shared out per call). */
export function turnFactsMax(env: string | undefined = process.env.IRIS_TURN_FACTS_MAX): number {
  const n = Number(env);
  if (!Number.isFinite(n) || n <= 0) return 60_000;
  return Math.min(400_000, Math.max(8_000, Math.floor(n)));
}

/** Per-statement timeout for the database tool. */
export function queryTimeoutMs(env: string | undefined = process.env.IRIS_DB_QUERY_MS): number {
  const n = Number(env);
  return Number.isFinite(n) && n >= 1000 ? Math.min(300_000, Math.floor(n)) : 30_000;
}

export const q = (id: string) => "`" + String(id).replace(/`/g, "``") + "`";

/** Columns a caller may see: everything except secret columns. */
export function readableColumns(columns: string[]): string[] {
  return columns.filter((c) => classifyField(c) !== "secret");
}

/** Strip any secret column from returned rows (belt and braces: SQL already omits them). */
export function stripSecrets(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) if (classifyField(k) !== "secret") o[k] = v;
    return o;
  });
}

function col(name: unknown, allowed: Set<string>, what = "column"): string {
  const s = String(name ?? "").trim();
  if (!allowed.has(s)) throw new DbToolError(`Unknown or unreadable ${what} "${s}". Use op=describe to see the columns.`);
  return s;
}

function scalar(v: unknown): string | number | boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v.slice(0, 1000);
  throw new DbToolError("Filter values must be strings, numbers or booleans.");
}

export function buildWhere(filters: unknown, allowed: Set<string>): { sql: string; params: unknown[] } {
  if (filters == null) return { sql: "", params: [] };
  if (!Array.isArray(filters)) throw new DbToolError("filters must be an array of {column, op, value}.");
  if (filters.length > 25) throw new DbToolError("At most 25 filters.");
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const f of filters as DbFilter[]) {
    if (!f || typeof f !== "object") throw new DbToolError("Each filter is {column, op, value}.");
    const c = q(col(f.column, allowed));
    const op = String(f.op ?? "eq") as FilterOp;
    if (!FILTER_OPS.includes(op)) throw new DbToolError(`Unknown filter op "${op}". Use one of: ${FILTER_OPS.join(", ")}.`);
    switch (op) {
      case "is_null": parts.push(`${c} IS NULL`); break;
      case "not_null": parts.push(`${c} IS NOT NULL`); break;
      case "in":
      case "not_in": {
        const list = Array.isArray(f.value) ? f.value : [f.value];
        if (!list.length || list.length > 500) throw new DbToolError("in / not_in take 1–500 values.");
        parts.push(`${c} ${op === "in" ? "IN" : "NOT IN"} (${list.map(() => "?").join(", ")})`);
        params.push(...list.map(scalar));
        break;
      }
      case "like":
      case "not_like":
        parts.push(`${c} ${op === "like" ? "LIKE" : "NOT LIKE"} ?`);
        params.push(scalar(f.value));
        break;
      default: {
        const sym = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }[op];
        parts.push(`${c} ${sym} ?`);
        params.push(scalar(f.value));
      }
    }
  }
  return { sql: parts.length ? ` WHERE ${parts.join(" AND ")}` : "", params };
}

export function pageArgs(args: { limit?: unknown; offset?: unknown }, max = rowMax()): { limit: number; offset: number } {
  const l = Number(args.limit);
  const o = Number(args.offset);
  const limit = Number.isInteger(l) && l > 0 ? Math.min(l, max) : Math.min(1000, max);
  const offset = Number.isInteger(o) && o > 0 ? o : 0;
  return { limit, offset };
}

export function buildCount(table: string, filters: unknown, allowed: Set<string>): { sql: string; params: unknown[] } {
  const w = buildWhere(filters, allowed);
  return { sql: `SELECT COUNT(*) AS \`count\` FROM ${q(table)}${w.sql}`, params: w.params };
}

export function buildSelect(
  table: string,
  args: { columns?: unknown; filters?: unknown; orderBy?: unknown; desc?: unknown; limit?: unknown; offset?: unknown },
  allowed: Set<string>,
  max = rowMax(),
): { sql: string; params: unknown[]; limit: number; offset: number; columns: string[] } {
  const wanted = Array.isArray(args.columns) && args.columns.length ? (args.columns as unknown[]).map((c) => col(c, allowed)) : [...allowed];
  const w = buildWhere(args.filters, allowed);
  const order = args.orderBy ? ` ORDER BY ${q(col(args.orderBy, allowed, "orderBy column"))} ${args.desc === true || args.desc === "true" ? "DESC" : "ASC"}` : "";
  const { limit, offset } = pageArgs(args, max);
  // Fetch one extra row so "is there more?" is proved, not guessed.
  return {
    sql: `SELECT ${wanted.map(q).join(", ")} FROM ${q(table)}${w.sql}${order} LIMIT ? OFFSET ?`,
    params: [...w.params, limit + 1, offset],
    limit,
    offset,
    columns: wanted,
  };
}

export function buildGroup(
  table: string,
  args: { groupBy?: unknown; metrics?: unknown; filters?: unknown; orderBy?: unknown; desc?: unknown; limit?: unknown; offset?: unknown },
  allowed: Set<string>,
  max = rowMax(),
): { sql: string; params: unknown[]; limit: number; offset: number; columns: string[] } {
  const groupBy = (Array.isArray(args.groupBy) ? args.groupBy : args.groupBy ? [args.groupBy] : []).map((c) => col(c, allowed, "groupBy column"));
  if (!groupBy.length || groupBy.length > 4) throw new DbToolError("groupBy takes 1–4 columns.");
  const metricsIn = Array.isArray(args.metrics) && args.metrics.length ? (args.metrics as DbMetric[]) : [{ fn: "count" as MetricFn }];
  if (metricsIn.length > 8) throw new DbToolError("At most 8 metrics.");
  const metricSql: string[] = [];
  const names: string[] = [];
  for (const m of metricsIn) {
    const fn = String(m?.fn ?? "count") as MetricFn;
    if (!METRIC_FNS.includes(fn)) throw new DbToolError(`Unknown metric "${fn}". Use one of: ${METRIC_FNS.join(", ")}.`);
    if (fn === "count" && !m.column) {
      metricSql.push("COUNT(*) AS `count`");
      names.push("count");
      continue;
    }
    const c = col(m.column, allowed, "metric column");
    const alias = `${fn}_${c}`;
    metricSql.push(fn === "count_distinct" ? `COUNT(DISTINCT ${q(c)}) AS ${q(alias)}` : `${fn.toUpperCase()}(${q(c)}) AS ${q(alias)}`);
    names.push(alias);
  }
  const w = buildWhere(args.filters, allowed);
  const outCols = [...groupBy, ...names];
  const orderCol = args.orderBy ? String(args.orderBy) : names[0];
  if (!outCols.includes(orderCol)) throw new DbToolError(`orderBy must be one of: ${outCols.join(", ")}.`);
  const desc = args.orderBy ? args.desc === true || args.desc === "true" : true;
  const { limit, offset } = pageArgs(args, max);
  return {
    sql: `SELECT ${groupBy.map(q).join(", ")}, ${metricSql.join(", ")} FROM ${q(table)}${w.sql} GROUP BY ${groupBy.map(q).join(", ")} ORDER BY ${q(orderCol)} ${desc ? "DESC" : "ASC"} LIMIT ? OFFSET ?`,
    params: [...w.params, limit + 1, offset],
    limit,
    offset,
    columns: outCols,
  };
}

/** Trim the +1 probe row and compute nextSkip. */
export function pageResult(rows: Array<Record<string, unknown>>, limit: number, offset: number): { rows: Array<Record<string, unknown>>; hasMore: boolean; nextSkip: number | null } {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { rows: page, hasMore, nextSkip: hasMore ? offset + limit : null };
}

function jsonSafe(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "bigint") return v.toString();
  if (Buffer.isBuffer?.(v)) return `<${(v as Buffer).length} bytes>`;
  return v;
}

export function plainRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, jsonSafe(v)])));
}

/**
 * What the MODEL reads of a result: as many WHOLE rows as fit in `share`
 * characters, with the cut stated (never silent). The user's table and CSV
 * always carry every returned row.
 */
export function factsForModel(
  meta: Record<string, unknown>,
  rows: Array<Record<string, unknown>>,
  share: number,
): string {
  const head = { ...meta, rowsReturned: rows.length };
  let used = JSON.stringify(head).length + 200;
  const kept: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const len = JSON.stringify(r).length + 1;
    if (used + len > share) break;
    kept.push(r);
    used += len;
  }
  const note =
    kept.length < rows.length
      ? `You can read ${kept.length} of the ${rows.length} rows returned (reading budget). ALL ${rows.length} rows are in the user's table and CSV. Summarise from what you read, say it is a partial read, or narrow with filters / group.`
      : `You can read all ${rows.length} rows returned.`;
  return JSON.stringify({ ...head, rowsShownToYou: kept.length, note, rows: kept });
}

/** Generic budgeted JSON for non-row tool output: cut stated, never silent. */
export function budgetedJson(data: unknown, share: number): string {
  const s = JSON.stringify(data ?? null) ?? "null";
  if (s.length <= share) return s;
  return s.slice(0, Math.max(0, share - 160)) + `…[cut: you can read ${share} of ${s.length} characters of this result; narrow the request for the rest]`;
}
