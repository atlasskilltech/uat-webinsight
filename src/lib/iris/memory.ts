import "server-only";
import { getPool } from "@/lib/db";
import { getConnectionConfig } from "@/lib/db-config";
import { getInvoicePool } from "@/lib/invoice/db";
import { getInvoiceDbConfig } from "@/lib/invoice/config";
import type { AgentUser } from "@/lib/agent-api/common";
import { IRIS } from "./persona";
import { record } from "./activity";
import { readableAreas, BRAIN_AREAS } from "./brain";
import { type Exec, type MemoryGap, type MemoryScan, type MemoryTable, MEMORY_VERSION, scanSchemas, visibleTables } from "./memory-core";

/**
 * IRIS data memory (`iris_memory`): the read-only schema scan of
 * memory-core.ts, cached IN MEMORY (no new table — the app has no key-value
 * settings table) and rebuilt lazily:
 *   - on the first read (the request waits a few seconds, then answers
 *     "building" and the scan finishes in the background),
 *   - in the background when the cached scan is older than 24 h,
 *   - on `refresh=1` (IntelligenceOS "Rebuild portal memories too").
 * Single-flight per process (one promise). The app runs as one fork-mode
 * instance, so that is also single-flight across the deployment.
 */

export const STATEMENT_TIMEOUT_MS = 5_000;
const BUDGET_MS = Math.max(5_000, Number(process.env.IRIS_MEMORY_BUDGET_MS) || 60_000);
const MAX_AGE_MS = 24 * 3600_000;
const FIRST_WAIT_MS = 8_000;

/** An executor on a mysql2 pool with a per-statement timeout. */
function poolExec(pool: { query: (opts: { sql: string; timeout: number }, values?: unknown[]) => Promise<unknown> }, timeoutMs = STATEMENT_TIMEOUT_MS): Exec {
  return async (sql, params = []) => {
    const [rows] = (await pool.query({ sql, timeout: timeoutMs }, params)) as [Array<Record<string, unknown>>];
    return rows;
  };
}

/** The databases IRIS may read: the app DB, plus the Invoice Agent DB when it is separate. */
export function dataSources(timeoutMs = STATEMENT_TIMEOUT_MS): Array<{ schema: "app" | "invoice"; exec: Exec }> {
  return sourcesWith(timeoutMs);
}

function sources() {
  return sourcesWith(STATEMENT_TIMEOUT_MS);
}

function sourcesWith(timeoutMs: number) {
  const list: Array<{ schema: "app" | "invoice"; exec: Exec }> = [
    { schema: "app", exec: poolExec(getPool() as never, timeoutMs) },
  ];
  try {
    const inv = getInvoiceDbConfig();
    const app = getConnectionConfig();
    if (inv.database !== app.database || inv.host !== app.host) list.push({ schema: "invoice", exec: poolExec(getInvoicePool() as never, timeoutMs) });
  } catch {
    /* Invoice Agent DB not configured: nothing to scan there */
  }
  return list;
}

interface Store {
  scan: MemoryScan | null;
  inflight: Promise<MemoryScan> | null;
  lastError: string | null;
}
const g = globalThis as unknown as { __irisMemory?: Store };
const store = (): Store => (g.__irisMemory ??= { scan: null, inflight: null, lastError: null });

export function resetMemoryStore(): void {
  g.__irisMemory = { scan: null, inflight: null, lastError: null };
}

/** Start (or join) a scan. Never throws to the caller of the background path. */
export function rebuildMemory(deps: { sources?: () => Array<{ schema: "app" | "invoice"; exec: Exec }>; budgetMs?: number; pauseMs?: number } = {}): Promise<MemoryScan> {
  const s = store();
  if (s.inflight) return s.inflight;
  const ref = record({ kind: "memory", state: "started", title: "Scanning the Web Insight database for the IRIS memory" });
  const previous = s.scan;
  s.inflight = scanSchemas((deps.sources ?? sources)(), {
    budgetMs: deps.budgetMs ?? BUDGET_MS,
    pauseMs: deps.pauseMs,
    previous,
    priority: previous?.resume ?? [],
  })
    .then((scan) => {
      s.scan = scan;
      s.lastError = null;
      record({ kind: "memory", state: "done", ref, title: `IRIS memory scan finished: ${scan.tables.length} tables, ${scan.gaps.length} gaps`, count: scan.tables.length });
      return scan;
    })
    .catch((e) => {
      s.lastError = "The memory scan failed.";
      record({ kind: "memory", state: "failed", ref, title: "IRIS memory scan failed" });
      throw e;
    })
    .finally(() => {
      s.inflight = null;
    });
  return s.inflight;
}

export interface MemoryAnswer {
  agent: string;
  portal: string;
  version: number;
  builtAt: string | null;
  scope: "full" | "scoped";
  status: { builtAt: string | null; building: boolean; version: number; collections: number; gaps: number; state: "complete" | "partial" | "building" | "empty" };
  tables: MemoryTable[];
  gaps: MemoryGap[];
  orgRules: never[];
  note: string;
}

/** The `iris_memory` answer for this key + user. */
export async function getMemory(opts: { query: Record<string, string>; scopes: string[]; user: AgentUser | null; now?: number }): Promise<MemoryAnswer> {
  const s = store();
  const now = opts.now ?? Date.now();
  const refresh = ["1", "true", "yes"].includes(String(opts.query.refresh ?? "").toLowerCase());
  const tooOld = s.scan ? now - Date.parse(s.scan.builtAt) > MAX_AGE_MS : false;

  if (!s.scan) {
    const p = rebuildMemory();
    p.catch(() => {});
    await Promise.race([p.catch(() => null), new Promise((r) => setTimeout(r, FIRST_WAIT_MS))]);
  } else if (refresh || tooOld) {
    rebuildMemory().catch(() => {});
  }

  const areas = await readableAreas(opts.scopes, opts.user);
  // The overview / competitors / inspector / settings tables follow their own scopes too.
  const allAreas = [...new Set([...areas, ...["inspector.read", "competitors.read", "settings.read", "overview.read"].filter((a) => opts.scopes.includes(a))])];
  const isAdminView = !opts.user || opts.user.role === "admin";
  const scan = s.scan;
  const building = !!s.inflight;
  const vis = scan ? visibleTables(scan, allAreas, isAdminView) : { tables: [], gaps: [] };
  if (!scan && s.lastError) vis.gaps.push({ table: "(memory)", error: s.lastError });
  const full = BRAIN_AREAS.every((a) => allAreas.includes(a)) && isAdminView;
  return {
    agent: IRIS.name,
    portal: IRIS.portal,
    version: MEMORY_VERSION,
    builtAt: scan?.builtAt ?? null,
    scope: full ? "full" : "scoped",
    status: {
      builtAt: scan?.builtAt ?? null,
      building,
      version: MEMORY_VERSION,
      collections: vis.tables.length,
      gaps: vis.gaps.length,
      state: !scan ? (building ? "building" : "empty") : scan.complete ? "complete" : "partial",
    },
    tables: vis.tables,
    gaps: vis.gaps,
    orgRules: [],
    note:
      "Read-only scan of the Web Insight database (information_schema + ≤ 200-row samples). Secret columns are never read; personal columns keep only type and fill rate. Context only — take live figures from the read actions and say 'as of the last scan'.",
  };
}
