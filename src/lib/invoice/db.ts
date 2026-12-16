import "server-only";
import mysql from "mysql2/promise";
import { getInvoiceDbConfig } from "./config";

/**
 * Raw MySQL access for the Atlas Invoice Agent — a DEDICATED pool against the
 * `atlas_invoice` database, completely separate from the main app's pool in
 * src/lib/db.ts. No ORM. Parameterized queries only. Transactions via
 * iTransaction(). Mirrors the house conventions (TINYINT(1)->boolean, JSON
 * parsing, UTC timezone).
 */
const globalForInvoiceDb = globalThis as unknown as { __invoicePool?: mysql.Pool };

// JSON columns across the invoice schema (parsed by name to also cover MariaDB,
// where JSON is stored as LONGTEXT and not auto-parsed).
const JSON_COLUMNS = new Set([
  "address",
  "settings",
  "billing_address",
  "shipping_address",
  "raw_json",
  "field_confidence",
  "field_sources",
  "payload",
  "result",
  "reason",
  "policy_snapshot",
  "recurring_items",
  "tax_config",
  "before",
  "after",
  "metadata",
  "rules",
  "plan",
  "tool_calls",
  "arguments",
  "output",
  "data",
  "value",
]);

export function getInvoicePool(): mysql.Pool {
  if (globalForInvoiceDb.__invoicePool) return globalForInvoiceDb.__invoicePool;
  const pool = mysql.createPool({
    ...getInvoiceDbConfig(),
    waitForConnections: true,
    connectionLimit: 10,
    maxIdle: 10,
    enableKeepAlive: true,
    timezone: "Z",
    supportBigNumbers: true,
    decimalNumbers: false, // keep DECIMAL as strings — never parse money through JS float
    typeCast(field, next) {
      if (field.type === "TINY" && field.length === 1) {
        const v = field.string();
        return v === null ? null : v === "1";
      }
      if (field.type === "JSON" || JSON_COLUMNS.has(field.name)) {
        const v = field.string("utf8");
        if (v === null) return null;
        try {
          return JSON.parse(v);
        } catch {
          return null;
        }
      }
      return next();
    },
  });
  globalForInvoiceDb.__invoicePool = pool;
  return pool;
}

/**
 * Offset (ms) of the database server's clock from UTC, as seen by this pool.
 *
 * Columns filled by SQL `NOW()` / `CURRENT_TIMESTAMP` (e.g. forwarded_at,
 * created_at, last sync) hold the MySQL server's LOCAL time, while the pool
 * reads every DATETIME as UTC (timezone "Z"). On a UTC server the offset is 0
 * and nothing changes; on a server set to IST it is +5:30, and without this
 * correction those times would display 5.5 hours ahead. Display-only: cached
 * per process, falls back to 0 if it cannot be read.
 */
let dbClockOffsetPromise: Promise<number> | null = null;
export function getDbClockOffsetMs(): Promise<number> {
  if (!dbClockOffsetPromise) {
    dbClockOffsetPromise = iQueryOne<{ s: number | string }>(
      "SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) AS s",
    )
      .then((r) => {
        // Round to the minute so a query that straddles a second boundary can't skew it.
        const sec = Number(r?.s ?? 0);
        return Number.isFinite(sec) ? Math.round(sec / 60) * 60_000 : 0;
      })
      .catch(() => {
        dbClockOffsetPromise = null; // retry next time
        return 0;
      });
  }
  return dbClockOffsetPromise;
}

/** Convert a DB-clock DATETIME (written by NOW()/CURRENT_TIMESTAMP) to a true UTC ISO string. */
export function dbClockToIso(value: Date | string | null | undefined, offsetMs: number): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() - offsetMs).toISOString();
}

export async function iQuery<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const [rows] = await getInvoicePool().query(sql, params);
  return rows as T[];
}

export async function iQueryOne<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await iQuery<T>(sql, params);
  return rows[0] ?? null;
}

export async function iExecute(
  sql: string,
  params: unknown[] = [],
): Promise<mysql.ResultSetHeader> {
  const [res] = await getInvoicePool().query(sql, params);
  return res as mysql.ResultSetHeader;
}

/** Run several statements atomically against the invoice DB. */
export async function iTransaction<T>(
  fn: (conn: mysql.PoolConnection) => Promise<T>,
): Promise<T> {
  const conn = await getInvoicePool().getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Serialize a value for a JSON column (null stays null). */
export function ijson(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

/**
 * True when an error is MySQL's "table doesn't exist" (ER_NO_SUCH_TABLE / errno
 * 1146). Lets read paths degrade gracefully when the invoice DB is reachable but
 * a newer migration has not been applied yet (deploy and `invoice:db:init` are
 * separate steps), instead of throwing an unhandled server-side exception.
 */
export function isMissingTableError(e: unknown): boolean {
  const err = e as { code?: string; errno?: number } | null;
  return Boolean(err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146));
}

/**
 * True when an error is MySQL's "unknown column" (ER_BAD_FIELD_ERROR / errno
 * 1054). Same purpose as isMissingTableError but for a column a newer migration
 * adds, so a read/write that references it degrades gracefully pre-migration.
 */
export function isMissingColumnError(e: unknown): boolean {
  const err = e as { code?: string; errno?: number } | null;
  return Boolean(err && (err.code === "ER_BAD_FIELD_ERROR" || err.errno === 1054));
}
