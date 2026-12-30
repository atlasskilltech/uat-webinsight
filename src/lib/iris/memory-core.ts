/**
 * IRIS data memory — a READ-ONLY scan of the app's MySQL schema
 * (IntelligenceOS AGENT_ETIQUETTE_AND_MEMORY.md Part B1 + Amendment 1/2).
 *
 * No `server-only` import and no DB import: the scan takes an executor, so it
 * is tested offline with a stubbed database (test/iris.test.ts).
 *
 *   - Tables from information_schema (TABLES / COLUMNS / KEY_COLUMN_USAGE).
 *   - Per table: estimated rows, newest / oldest record time, columns with type
 *     and fill rate from a bounded SAMPLE (≤ 200 rows, ORDER BY primary key
 *     DESC), low-cardinality columns with top values + counts, relationships
 *     (declared foreign keys + `*Id` / `*_id` guesses) and a one-line purpose.
 *   - SECRET columns are never selected; PERSONAL columns are only tested for
 *     "filled" inside MySQL (their values never leave the database); a
 *     web-session / auth-token table keeps only its row estimate.
 *   - One table at a time, each statement time-limited by the executor, a short
 *     pause between tables, a total time budget; tables not reached are gaps
 *     (or keep the previous scan) and the next run starts with them.
 */
import { classifyField, fieldTokens, isSecretTable, sampleValueOk } from "./redact";

export const MEMORY_VERSION = 1;
export const SAMPLE_ROWS = 200;
export const LOW_CARDINALITY_MAX = 30;
export const TOP_VALUES_MAX = 15;

export type Exec = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

export interface MemoryColumn {
  name: string;
  type: string;
  fill: number | null; // % of sampled rows with a value
  personal?: true;
  top?: Array<{ value: string; count: number }>;
}

export interface MemoryTable {
  table: string;
  schema: "app" | "invoice";
  area: string; // read scope that covers it, or "admin"
  purpose: string;
  rows: number | null;
  sampled: number;
  newest: string | null;
  oldest: string | null;
  columns: MemoryColumn[];
  relations: Array<{ column: string; to: string; declared: boolean }>;
  secretColumnsSkipped: number;
  restricted?: string;
  fromPreviousScan?: true;
}

export interface MemoryGap {
  table: string;
  error: string;
  /** Read scope covering the table (used to hide gaps of tables the caller may not see). */
  area?: string;
}

export interface MemoryScan {
  version: number;
  builtAt: string;
  complete: boolean;
  tables: MemoryTable[];
  gaps: MemoryGap[];
  /** Tables the next run should scan first (budget ran out). */
  resume: string[];
  durationMs: number;
}

// ─── Table → area + purpose ─────────────────────────────────────

const APP_TABLES: Record<string, [string, string]> = {
  Project: ["work.read", "Projects that group related tasks"],
  Task: ["work.read", "Team tasks with status, priority, due dates and progress"],
  TaskActivity: ["work.read", "Timeline of changes and notes on each task"],
  WorkLog: ["work.read", "Daily work-log entries (what was done, minutes spent)"],
  TechnicalIssue: ["issues.read", "Technical SEO issue register with severity and approval workflow"],
  WebsitePage: ["seo.read", "Website pages tracked for SEO and analytics"],
  ImportBatch: ["seo.read", "Provenance of each Search Console / GA4 import"],
  SeoSnapshot: ["seo.read", "Search Console metrics (clicks, impressions, CTR, position) by period"],
  AnalyticsSnapshot: ["seo.read", "GA4 metrics (views, users, sessions, engagement) by period"],
  PageAudit: ["inspector.read", "Page Inspector audits of individual URLs"],
  AuditFinding: ["inspector.read", "Rules-based findings from each page audit"],
  ServerAsset: ["operations.read", "Server / asset inventory with uptime monitoring and SSL expiry"],
  OperationsLog: ["operations.read", "Operations log of incidents, maintenance and investigations"],
  // Retired module (Competitor Intelligence was removed): its data is kept but
  // mapped to a scope no key or user can hold, so IRIS never reads it.
  CompetitorResearch: ["competitors.read", "Competitor research (retired module)"],
  Report: ["reports.read", "Generated weekly / monthly reports with stored snapshots"],
  Integration: ["settings.read", "Google integration connection status"],
  AppSettings: ["settings.read", "Workspace settings (website property, timezone, alerts)"],
  User: ["admin", "People who can sign in, with role and access scope"],
  AdminAuditLog: ["admin", "Audit trail of administrator actions"],
  AgentApiKey: ["admin", "IntelligenceOS Agent API keys (hashes only)"],
  AgentApiLog: ["admin", "Agent API request log"],
  Session: ["admin", "Web sign-in sessions"],
  AuthToken: ["admin", "Sign-in verification tokens"],
};

const INVOICE_PURPOSES: Record<string, string> = {
  organizations: "Organisations that own invoice data",
  organization_members: "Who belongs to each organisation and their finance role",
  invoices: "Extracted invoice records (direction, amounts, due dates, status)",
  invoice_line_items: "Line items of each invoice",
  parties: "Suppliers and customers on invoices",
  email_messages: "Emails pulled from connected inboxes",
  email_attachments: "Attachments of those emails",
  gmail_accounts: "Connected Gmail inboxes",
  forwarding_log: "Invoices forwarded to Finance & Accounts",
  processing_jobs: "Background job queue",
  agent_runs: "Invoice Agent assistant runs",
  agent_approvals: "Invoice Agent actions waiting for / decided by a person",
  agent_activity_logs: "Invoice Agent activity log",
  audit_logs: "Invoice module audit trail",
};

const humanise = (name: string) => fieldTokens(name).join(" ");

/** Which read scope covers a table, and what it holds. */
export function tableInfo(table: string, schema: "app" | "invoice"): { area: string; purpose: string } {
  if (schema === "invoice") return { area: "invoices.read", purpose: INVOICE_PURPOSES[table] ?? `Invoice Agent: ${humanise(table)}` };
  const known = APP_TABLES[table];
  if (known) return { area: known[0], purpose: known[1] };
  // Snake_case tables in the app database are the Invoice Agent's (shared-DB setup).
  if (/^[a-z0-9_]+$/.test(table)) return { area: "invoices.read", purpose: INVOICE_PURPOSES[table] ?? `Invoice Agent: ${humanise(table)}` };
  return { area: "admin", purpose: `Records of ${humanise(table)}` };
}

// ─── Column rules ───────────────────────────────────────────────

const BIG_TYPES = new Set(["text", "tinytext", "mediumtext", "longtext", "json", "blob", "tinyblob", "mediumblob", "longblob", "binary", "varbinary", "geometry"]);
const VALUE_TYPES = new Set(["varchar", "char", "enum", "set", "tinyint", "smallint", "bit", "boolean", "bool"]);
const TIME_TYPES = new Set(["datetime", "timestamp", "date"]);
// Free text / identifiers: never shown as a vocabulary even when repeated.
const FREE_TEXT_TOKENS = new Set([
  "title", "summary", "description", "notes", "note", "message", "subject", "body", "text", "comment", "comments",
  "url", "urls", "path", "query", "evidence", "observation", "snippet", "filename", "file", "html", "content",
  "error", "reason", "instruction", "symptoms", "investigation", "resolution", "impact", "fix", "recommendation",
  "last4", "ip", "ips", "id", "uuid", "ref", "hash", "headers", "location", "website", "domain", "domains", "recipients", "cc",
]);
const TIME_NAME_PREFERENCE = ["createdAt", "created_at", "occurredAt", "at", "started_at", "received_at", "date", "updatedAt", "updated_at"];

export function valueEligible(column: string, type: string, key: string): boolean {
  if (classifyField(column)) return false;
  if (!VALUE_TYPES.has(type)) return false;
  if (key === "PRI" || key === "UNI") return false;
  const t = fieldTokens(column);
  if (t.some((x) => FREE_TEXT_TOKENS.has(x))) return false;
  const last = t[t.length - 1];
  if (last === "id" || last === "ids") return false;
  return true;
}

const q = (id: string) => "`" + String(id).replace(/`/g, "``") + "`";

/** Low-cardinality top values from sampled values (repeats required), value-filtered. */
export function topValues(values: unknown[]): Array<{ value: string; count: number }> | null {
  const counts = new Map<string, number>();
  let nonNull = 0;
  for (const v of values) {
    if (v == null || v === "") continue;
    nonNull += 1;
    const s = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  if (!nonNull || counts.size > LOW_CARDINALITY_MAX || counts.size * 2 > nonNull) return null;
  const top = [...counts.entries()]
    .filter(([value]) => sampleValueOk(value))
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_VALUES_MAX)
    .map(([value, count]) => ({ value, count }));
  return top.length ? top : null;
}

/** `taskId` → Task, `organization_id` → organizations, when such a table exists. */
export function guessRelation(column: string, tables: string[]): string | null {
  const t = fieldTokens(column);
  if (t.length < 2 || t[t.length - 1] !== "id") return null;
  const base = t.slice(0, -1).join("");
  const byLower = new Map(tables.map((x) => [x.toLowerCase().replace(/_/g, ""), x]));
  return byLower.get(base) ?? byLower.get(base + "s") ?? byLower.get(base + "es") ?? null;
}

const toIso = (v: unknown): string | null => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ColInfo {
  name: string;
  type: string;
  key: string;
}

/** Scan ONE table. Throws on a failing statement (the caller records a gap). */
export async function scanTable(
  exec: Exec,
  table: string,
  schema: "app" | "invoice",
  cols: ColInfo[],
  estRows: number | null,
  fks: Array<{ column: string; to: string }>,
  allTables: string[],
): Promise<MemoryTable> {
  const info = tableInfo(table, schema);
  const base: MemoryTable = {
    table, schema, area: info.area, purpose: info.purpose, rows: estRows, sampled: 0,
    newest: null, oldest: null, columns: [], relations: [], secretColumnsSkipped: 0,
  };
  if (isSecretTable(table, cols.map((c) => c.name))) {
    return { ...base, restricted: "Holds sign-in sessions or tokens: only the row estimate is kept." };
  }

  const kept = cols.filter((c) => classifyField(c.name) !== "secret");
  base.secretColumnsSkipped = cols.length - kept.length;

  // Relations: declared first, then guesses.
  const declared = new Set(fks.map((f) => f.column));
  base.relations = [
    ...fks.map((f) => ({ column: f.column, to: f.to, declared: true })),
    ...kept
      .filter((c) => !declared.has(c.name))
      .map((c) => ({ column: c.name, to: guessRelation(c.name, allTables) }))
      .filter((r): r is { column: string; to: string } => !!r.to && r.to !== table)
      .map((r) => ({ ...r, declared: false })),
  ].slice(0, 20);

  if (!kept.length) return base;

  // Bounded sample. Personal / big / non-value columns are reduced to a 0/1
  // "has a value" flag INSIDE MySQL, so their values never reach the app.
  const select = kept.map((c) => {
    const personal = classifyField(c.name) === "personal";
    if (!personal && valueEligible(c.name, c.type, c.key)) return `${q(c.name)} AS ${q(c.name)}`;
    if (BIG_TYPES.has(c.type) || personal) return `(${q(c.name)} IS NOT NULL AND ${q(c.name)} <> '') AS ${q(c.name)}`;
    return `(${q(c.name)} IS NOT NULL) AS ${q(c.name)}`;
  });
  const pk = cols.find((c) => c.key === "PRI");
  const rows = await exec(
    `SELECT ${select.join(", ")} FROM ${q(table)}${pk ? ` ORDER BY ${q(pk.name)} DESC` : ""} LIMIT ${SAMPLE_ROWS}`,
  );
  base.sampled = rows.length;

  base.columns = kept.map((c) => {
    const personal = classifyField(c.name) === "personal";
    const eligible = !personal && valueEligible(c.name, c.type, c.key);
    const vals = rows.map((r) => r[c.name]);
    const filled = vals.filter((v) => (eligible ? v != null && v !== "" : v === true || v === 1 || v === "1")).length;
    const col: MemoryColumn = { name: c.name, type: c.type, fill: rows.length ? Math.round((filled / rows.length) * 100) : null };
    if (personal) col.personal = true;
    if (eligible) {
      const top = topValues(vals);
      if (top) col.top = top;
    }
    return col;
  });

  // Newest / oldest record time from the most telling timestamp column.
  const times = kept.filter((c) => TIME_TYPES.has(c.type));
  const tcol = TIME_NAME_PREFERENCE.map((p) => times.find((c) => c.name === p)).find(Boolean) ?? times[0];
  if (tcol) {
    try {
      const r = await exec(`SELECT MIN(${q(tcol.name)}) AS o, MAX(${q(tcol.name)}) AS n FROM ${q(table)}`);
      base.oldest = toIso(r[0]?.o);
      base.newest = toIso(r[0]?.n);
    } catch {
      /* newest/oldest are optional; the sample already succeeded */
    }
  }
  return base;
}

export interface ScanSource {
  schema: "app" | "invoice";
  exec: Exec;
}

/**
 * Scan every table of every source, one table at a time, within `budgetMs`.
 * `previous` lets tables not reached this run keep their last scan; `priority`
 * (the previous run's `resume`) is scanned first.
 */
export async function scanSchemas(
  sources: ScanSource[],
  {
    budgetMs = 60_000,
    pauseMs = 25,
    previous = null,
    priority = [],
    now = () => Date.now(),
  }: { budgetMs?: number; pauseMs?: number; previous?: MemoryScan | null; priority?: string[]; now?: () => number } = {},
): Promise<MemoryScan> {
  const started = now();
  const tables: MemoryTable[] = [];
  const gaps: MemoryGap[] = [];
  const resume: string[] = [];
  const prevBy = new Map((previous?.tables ?? []).map((t) => [`${t.schema}:${t.table}`, t]));

  for (const src of sources) {
    let list: Array<{ t: string; r: number | null }>;
    let colRows: Array<Record<string, unknown>>;
    let fkRows: Array<Record<string, unknown>>;
    try {
      list = (
        await src.exec(
          "SELECT `TABLE_NAME` AS t, `TABLE_ROWS` AS r FROM information_schema.`TABLES` WHERE `TABLE_SCHEMA` = DATABASE() AND `TABLE_TYPE` = 'BASE TABLE' ORDER BY `TABLE_NAME`",
        )
      ).map((x) => ({ t: String(x.t), r: x.r == null ? null : Number(x.r) }));
      colRows = await src.exec(
        "SELECT `TABLE_NAME` AS t, `COLUMN_NAME` AS c, `DATA_TYPE` AS ty, `COLUMN_KEY` AS k FROM information_schema.`COLUMNS` WHERE `TABLE_SCHEMA` = DATABASE() ORDER BY `TABLE_NAME`, `ORDINAL_POSITION`",
      );
      fkRows = await src.exec(
        "SELECT `TABLE_NAME` AS t, `COLUMN_NAME` AS c, `REFERENCED_TABLE_NAME` AS rt, `REFERENCED_COLUMN_NAME` AS rc FROM information_schema.`KEY_COLUMN_USAGE` WHERE `TABLE_SCHEMA` = DATABASE() AND `REFERENCED_TABLE_NAME` IS NOT NULL",
      );
    } catch {
      gaps.push({ table: src.schema === "invoice" ? "(Invoice Agent database)" : "(app database)", error: "The schema could not be listed." });
      continue;
    }
    const names = list.map((x) => x.t);
    const colsBy = new Map<string, ColInfo[]>();
    for (const r of colRows) {
      const t = String(r.t);
      if (!colsBy.has(t)) colsBy.set(t, []);
      colsBy.get(t)!.push({ name: String(r.c), type: String(r.ty ?? "").toLowerCase(), key: String(r.k ?? "") });
    }
    const fkBy = new Map<string, Array<{ column: string; to: string }>>();
    for (const r of fkRows) {
      const t = String(r.t);
      if (!fkBy.has(t)) fkBy.set(t, []);
      fkBy.get(t)!.push({ column: String(r.c), to: `${r.rt}.${r.rc}` });
    }
    const pri = new Set(priority);
    const ordered = [...list].sort((a, b) => Number(pri.has(`${src.schema}:${b.t}`)) - Number(pri.has(`${src.schema}:${a.t}`)));

    for (const { t, r } of ordered) {
      const key = `${src.schema}:${t}`;
      if (now() - started > budgetMs) {
        resume.push(key);
        const prev = prevBy.get(key);
        if (prev) tables.push({ ...prev, fromPreviousScan: true });
        else gaps.push({ table: t, area: tableInfo(t, src.schema).area, error: "Not scanned yet (time budget); the next scan starts here." });
        continue;
      }
      try {
        tables.push(await scanTable(src.exec, t, src.schema, colsBy.get(t) ?? [], r, fkBy.get(t) ?? [], names));
      } catch (e) {
        const msg = /timeout|timed out|max_execution_time|interrupted/i.test(String((e as Error)?.message ?? e)) ? "Timed out (statement limit)." : "Could not be read.";
        const prev = prevBy.get(key);
        if (prev) tables.push({ ...prev, fromPreviousScan: true });
        gaps.push({ table: t, area: tableInfo(t, src.schema).area, error: msg });
      }
      if (pauseMs) await sleep(pauseMs);
    }
  }

  return {
    version: MEMORY_VERSION,
    builtAt: new Date(now()).toISOString(),
    complete: resume.length === 0 && gaps.length === 0,
    tables,
    gaps,
    resume,
    durationMs: now() - started,
  };
}

/** Keep only the tables this key + user may see. `admin` tables need no user or an admin user. */
export function visibleTables(scan: MemoryScan, areas: string[], isAdminView: boolean): { tables: MemoryTable[]; gaps: MemoryGap[] } {
  const ok = (area: string) => (area === "admin" ? isAdminView : areas.includes(area));
  const tables = scan.tables.filter((t) => ok(t.area));
  // Don't leak names of hidden tables through gaps.
  const gaps = scan.gaps.filter((g) => !g.area || ok(g.area)).map(({ table, error }) => ({ table, error }));
  return { tables, gaps };
}
