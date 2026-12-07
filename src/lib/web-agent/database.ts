import "server-only";
import type { AgentUser } from "@/lib/agent-api/common";
import { SCOPE_IDS } from "@/lib/agent-api/scopes";
import { tableInfo, type Exec } from "@/lib/iris/memory-core";
import { ruleFor } from "./modes";
import {
  BLOCKED_TABLES,
  DB_OPS,
  DbToolError,
  FILTER_OPS,
  METRIC_FNS,
  buildCount,
  buildGroup,
  buildSelect,
  factsForModel,
  pageResult,
  plainRows,
  queryTimeoutMs,
  readableColumns,
  rowMax,
  stripSecrets,
  turnFactsMax,
  type DbOp,
} from "./database-core";

/**
 * ATLAS Agent Standard §3 — `iris_database`: read EVERY table IRIS's role may
 * see, read-only, paged, with no fixed cap on what the user receives.
 *
 * Access (server-side, re-checked on every call):
 *   - admin (full access)         → every table except BLOCKED_TABLES;
 *   - full-access user            → only when the access policy grants
 *                                    `databaseRead`, and only non-admin tables
 *                                    in the areas their read scopes cover;
 *   - invoice-only user           → never (their data is organisation-scoped
 *                                    and reached through the read_* tools).
 * Secret columns (passwords, tokens, keys, hashes…) are never selected.
 * Writes never go through this tool — it only ever builds SELECT.
 */

export interface AgentTable {
  title: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  note?: string;
  nextSkip?: number | null;
}

export interface DbSource {
  schema: "app" | "invoice";
  exec: Exec;
}

export interface DbDeps {
  sources?: () => DbSource[];
}

export function databaseAllowed(user: AgentUser): boolean {
  if (user.accessScope !== "full") return false;
  if (user.role === "admin") return true;
  return ruleFor(user).databaseRead;
}

async function defaultSources(): Promise<DbSource[]> {
  const { dataSources } = await import("@/lib/iris/memory");
  return dataSources(queryTimeoutMs());
}

async function userAreas(user: AgentUser): Promise<Set<string>> {
  const { allowedActions } = await import("@/lib/agent-api/actions");
  return new Set(allowedActions(SCOPE_IDS, user).map((a) => a.scope));
}

interface TableRef {
  name: string;
  schema: "app" | "invoice";
  rowsEstimate: number | null;
  area: string;
  purpose: string;
}

async function listTables(user: AgentUser, sources: DbSource[]): Promise<TableRef[]> {
  const admin = user.role === "admin";
  const areas = admin ? null : await userAreas(user);
  const out: TableRef[] = [];
  for (const src of sources) {
    const rows = await src.exec(
      "SELECT `TABLE_NAME` AS name, `TABLE_ROWS` AS est FROM information_schema.`TABLES` WHERE `TABLE_SCHEMA` = DATABASE() AND `TABLE_TYPE` = 'BASE TABLE' ORDER BY `TABLE_NAME`",
    );
    for (const r of rows) {
      const name = String(r.name ?? r.TABLE_NAME ?? "");
      if (!name || BLOCKED_TABLES.has(name)) continue;
      if (out.some((t) => t.name === name)) continue; // shared-DB setups list a table once
      const info = tableInfo(name, src.schema);
      if (!admin && (info.area === "admin" || !areas!.has(info.area))) continue;
      const est = Number(r.est ?? r.TABLE_ROWS);
      out.push({ name, schema: src.schema, rowsEstimate: Number.isFinite(est) ? est : null, area: info.area, purpose: info.purpose });
    }
  }
  return out;
}

async function describe(src: DbSource, table: string): Promise<Array<{ name: string; type: string; key: string; nullable: boolean }>> {
  const rows = await src.exec(
    "SELECT `COLUMN_NAME` AS name, `DATA_TYPE` AS type, `COLUMN_KEY` AS ckey, `IS_NULLABLE` AS nullable FROM information_schema.`COLUMNS` WHERE `TABLE_SCHEMA` = DATABASE() AND `TABLE_NAME` = ? ORDER BY `ORDINAL_POSITION`",
    [table],
  );
  return rows.map((r) => ({
    name: String(r.name ?? r.COLUMN_NAME),
    type: String(r.type ?? r.DATA_TYPE ?? "").toLowerCase(),
    key: String(r.ckey ?? r.COLUMN_KEY ?? ""),
    nullable: String(r.nullable ?? r.IS_NULLABLE ?? "") === "YES",
  }));
}

export const DATABASE_TOOL_DESCRIPTION =
  "Read-only access to the Web Insight database tables you are allowed to see. " +
  "op=list (tables + rough row counts), describe (columns of `table`), count (rows matching `filters`), " +
  "select (rows: `columns`, `filters`, `orderBy`, `desc`, `limit` up to the row guard, `offset` for paging), " +
  "group (grouped query: `groupBy` columns + `metrics` [{fn: count|sum|avg|min|max|count_distinct, column}]). " +
  "filters = [{column, op: eq|ne|gt|gte|lt|lte|like|not_like|in|not_in|is_null|not_null, value}]. " +
  "Every returned row goes to the user's table + CSV; when `nextSkip` is set, call again with offset=nextSkip for the next page. " +
  "Secret columns are never returned. Use describe before filtering on an unfamiliar table.";

export const DATABASE_TOOL_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["op"],
  properties: {
    op: { type: "string", enum: [...DB_OPS] },
    table: { type: "string", description: "Table name (from op=list). Prefix invoice. to force the Invoice Agent database." },
    columns: { type: "array", items: { type: "string" } },
    filters: {
      type: "array",
      items: {
        type: "object",
        properties: {
          column: { type: "string" },
          op: { type: "string", enum: [...FILTER_OPS] },
          value: { description: "string | number | boolean, or an array for in/not_in" },
        },
        required: ["column", "op"],
      },
    },
    groupBy: { type: "array", items: { type: "string" } },
    metrics: {
      type: "array",
      items: { type: "object", properties: { fn: { type: "string", enum: [...METRIC_FNS] }, column: { type: "string" } }, required: ["fn"] },
    },
    orderBy: { type: "string" },
    desc: { type: "boolean" },
    limit: { type: "integer", description: "Rows per page (default 1000, up to the configured row guard, ≥ 10,000)." },
    offset: { type: "integer", description: "Rows to skip — pass the previous nextSkip to continue." },
  },
};

export interface DbResult {
  /** Structured answer (MCP returns it whole). */
  data: Record<string, unknown>;
  /** What the in-app model reads (budgeted, cut stated). */
  facts: string;
  /** Rows for the user's table + CSV. */
  table?: AgentTable;
}

/**
 * Run one database-tool call AS `user`. `factsBudget` is this call's share of
 * the turn's reading budget (characters the model may read).
 */
export async function runDatabaseTool(user: AgentUser, args: Record<string, unknown>, opts: { factsBudget?: number } & DbDeps = {}): Promise<DbResult> {
  if (!databaseAllowed(user)) throw new DbToolError("Raw database read is not enabled for your role. Ask an admin, or use the read_* tools.");
  const op = String(args.op ?? "") as DbOp;
  if (!DB_OPS.includes(op)) throw new DbToolError(`op must be one of: ${DB_OPS.join(", ")}.`);
  const share = Math.max(2_000, opts.factsBudget ?? turnFactsMax());
  const sources = opts.sources ? opts.sources() : await defaultSources();
  const tables = await listTables(user, sources);

  if (op === "list") {
    const data = { op, tables: tables.map((t) => ({ table: t.schema === "invoice" ? `invoice.${t.name}` : t.name, database: t.schema, rowsEstimate: t.rowsEstimate, area: t.area, purpose: t.purpose })) };
    return {
      data,
      facts: factsForModel({ op, tables: data.tables.length }, data.tables, share),
      table: { title: "Tables you can read", columns: ["table", "database", "rowsEstimate", "area", "purpose"], rows: data.tables },
    };
  }

  const rawName = String(args.table ?? "").trim();
  if (!rawName) throw new DbToolError("table is required (use op=list to see the tables).");
  const forceInvoice = rawName.startsWith("invoice.");
  const name = forceInvoice ? rawName.slice("invoice.".length) : rawName;
  const ref = tables.find((t) => t.name === name && (!forceInvoice || t.schema === "invoice"));
  if (!ref) throw new DbToolError(`Unknown or unreadable table "${rawName}". Use op=list.`);
  const src = sources.find((s) => s.schema === ref.schema)!;
  const cols = await describe(src, ref.name);
  const readable = readableColumns(cols.map((c) => c.name));
  const allowed = new Set(readable);
  if (!readable.length) throw new DbToolError(`Table "${rawName}" has no readable columns.`);

  if (op === "describe") {
    const rows = cols.filter((c) => allowed.has(c.name)).map((c) => ({ column: c.name, type: c.type, key: c.key || null, nullable: c.nullable }));
    const hidden = cols.length - rows.length;
    const data = { op, table: rawName, purpose: ref.purpose, rowsEstimate: ref.rowsEstimate, columns: rows, hiddenSecretColumns: hidden };
    return { data, facts: factsForModel({ op, table: rawName, purpose: ref.purpose, hiddenSecretColumns: hidden }, rows, share), table: { title: `Columns of ${rawName}`, columns: ["column", "type", "key", "nullable"], rows } };
  }

  if (op === "count") {
    const { sql, params } = buildCount(ref.name, args.filters, allowed);
    const rows = await src.exec(sql, params);
    const count = Number(rows[0]?.count ?? 0);
    const data = { op, table: rawName, count };
    return { data, facts: JSON.stringify(data) };
  }

  const built = op === "select" ? buildSelect(ref.name, args, allowed, rowMax()) : buildGroup(ref.name, args, allowed, rowMax());
  const raw = await src.exec(built.sql, built.params);
  const page = pageResult(plainRows(stripSecrets(raw)), built.limit, built.offset);
  const note = page.hasMore
    ? `Showing rows ${built.offset + 1}–${built.offset + page.rows.length}; more rows exist — continue with offset ${page.nextSkip}.`
    : `${page.rows.length} row(s)${built.offset ? ` from offset ${built.offset}` : ""}; no more rows.`;
  const data = { op, table: rawName, offset: built.offset, limit: built.limit, rowsReturned: page.rows.length, hasMore: page.hasMore, nextSkip: page.nextSkip, columns: built.columns, rows: page.rows };
  return {
    data,
    facts: factsForModel({ op, table: rawName, offset: built.offset, hasMore: page.hasMore, nextSkip: page.nextSkip, howToContinue: page.hasMore ? `call again with offset=${page.nextSkip}` : null }, page.rows, share),
    table: { title: `${op === "group" ? "Grouped " : ""}${rawName}`, columns: built.columns, rows: page.rows, note, nextSkip: page.nextSkip },
  };
}
