import "server-only";
import { query, execute } from "@/lib/db";
import { createId } from "@/lib/id";
import type { SafeUser } from "@/lib/auth/types";
import { IRIS } from "@/lib/iris/persona";
import { ACTIVITY_KINDS, type ActivityKind, type SanitizedEvent } from "./core";

/**
 * Persistence for user activity (table `UserActivity`, mirrors db/schema.sql).
 * Independent of `AdminAuditLog`, which keeps sign-in / account events.
 */

/** Rows older than this are pruned automatically. */
export const RETENTION_DAYS = 180;

/**
 * Create the table if it is missing, so the feature works without a manual
 * `npm run db:init` after deploy. Memoised per process; reset on failure so the
 * next call retries. No foreign key to `User`, so history survives a user being
 * removed and an insert can never fail on a missing user.
 */
let ensured: Promise<void> | null = null;
export function ensureActivityTable(): Promise<void> {
  if (!ensured) {
    ensured = execute(
      "CREATE TABLE IF NOT EXISTS `UserActivity` (" +
        "`id` VARCHAR(191) NOT NULL," +
        "`userId` VARCHAR(191) NOT NULL," +
        "`userEmail` VARCHAR(191) NOT NULL," +
        "`userName` VARCHAR(191) NULL," +
        "`kind` VARCHAR(32) NOT NULL," +
        "`path` VARCHAR(500) NOT NULL," +
        "`pageTitle` VARCHAR(255) NULL," +
        "`label` VARCHAR(255) NULL," +
        "`context` VARCHAR(255) NULL," +
        "`ip` VARCHAR(64) NULL," +
        "`userAgent` VARCHAR(255) NULL," +
        "`createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)," +
        "INDEX `UserActivity_createdAt_idx`(`createdAt`)," +
        "INDEX `UserActivity_userId_createdAt_idx`(`userId`, `createdAt`)," +
        "INDEX `UserActivity_kind_createdAt_idx`(`kind`, `createdAt`)," +
        "PRIMARY KEY (`id`)" +
        ") DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
    ).then(
      () => undefined,
      (e) => {
        ensured = null;
        throw e;
      },
    );
  }
  return ensured;
}

let lastPrune = 0;
/** Delete rows past retention, at most once an hour per process. Never throws. */
async function maybePrune(): Promise<void> {
  const now = Date.now();
  if (now - lastPrune < 60 * 60 * 1000) return;
  lastPrune = now;
  try {
    await execute("DELETE FROM `UserActivity` WHERE `createdAt` < ? LIMIT 5000", [new Date(now - RETENTION_DAYS * 86_400_000)]);
  } catch {
    /* best effort */
  }
}

/** Store a batch of already-sanitized events for one user. */
export async function recordActivity(
  user: Pick<SafeUser, "id" | "email" | "name">,
  events: SanitizedEvent[],
  meta: { ip?: string | null; userAgent?: string | null } = {},
): Promise<number> {
  if (!events.length) return 0;
  await ensureActivityTable();
  const cols = "(`id`,`userId`,`userEmail`,`userName`,`kind`,`path`,`pageTitle`,`label`,`context`,`ip`,`userAgent`,`createdAt`)";
  const placeholders = events.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?)").join(",");
  const params: unknown[] = [];
  const ip = meta.ip ? meta.ip.slice(0, 64) : null;
  const ua = meta.userAgent ? meta.userAgent.slice(0, 255) : null;
  for (const e of events) {
    params.push(createId(), user.id, user.email, user.name ?? null, e.kind, e.path, e.pageTitle, e.label, e.context, ip, ua, e.createdAt);
  }
  await execute(`INSERT INTO \`UserActivity\` ${cols} VALUES ${placeholders}`, params);
  void maybePrune();
  return events.length;
}

// ── Admin queries ─────────────────────────────────────────────────────────

export interface ActivityFilters {
  userId?: string;
  kind?: ActivityKind | "";
  q?: string;
  from?: Date;
  to?: Date;
}

export interface ActivityRow {
  id: string;
  userId: string;
  userEmail: string;
  userName: string | null;
  kind: string;
  path: string;
  pageTitle: string | null;
  label: string | null;
  context: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
}

export interface ActivityUserSummary {
  userId: string;
  userEmail: string;
  userName: string | null;
  pageViews: number;
  actions: number;
  lastSeen: Date;
}

export interface ActivityTotals {
  events: number;
  pageViews: number;
  actions: number;
  users: number;
}

/**
 * IRIS chat is not part of User Activity: the widget is excluded in the browser
 * (data-activity-ignore), and this hides any IRIS rows recorded before that.
 * COALESCE so rows with a NULL label/context are never dropped by NOT(NULL).
 */
const IRIS_PREFIX = `${IRIS.name}, Web Insight`;
const NOT_IRIS =
  "NOT (COALESCE(`label`, '') LIKE ? OR COALESCE(`context`, '') LIKE ? OR COALESCE(`label`, '') LIKE ?)";
const NOT_IRIS_PARAMS = [`${IRIS_PREFIX}%`, `${IRIS_PREFIX}%`, `Ask ${IRIS.name}%`];

function where(f: ActivityFilters): { sql: string; params: unknown[] } {
  const c: string[] = [NOT_IRIS];
  const p: unknown[] = [...NOT_IRIS_PARAMS];
  if (f.userId) { c.push("`userId` = ?"); p.push(f.userId); }
  if (f.kind && ACTIVITY_KINDS.includes(f.kind)) { c.push("`kind` = ?"); p.push(f.kind); }
  if (f.from) { c.push("`createdAt` >= ?"); p.push(f.from); }
  if (f.to) { c.push("`createdAt` < ?"); p.push(f.to); }
  if (f.q) {
    c.push("(`path` LIKE ? OR `pageTitle` LIKE ? OR `label` LIKE ? OR `context` LIKE ? OR `userEmail` LIKE ? OR `userName` LIKE ?)");
    const like = `%${f.q}%`;
    p.push(like, like, like, like, like, like);
  }
  return { sql: c.join(" AND "), params: p };
}

const ROW_COLS = "`id`,`userId`,`userEmail`,`userName`,`kind`,`path`,`pageTitle`,`label`,`context`,`ip`,`userAgent`,`createdAt`";

/** One page of events, newest first. */
export async function listActivity(f: ActivityFilters, limit: number, offset = 0): Promise<ActivityRow[]> {
  await ensureActivityTable();
  const w = where(f);
  return query<ActivityRow>(
    `SELECT ${ROW_COLS} FROM \`UserActivity\` WHERE ${w.sql} ORDER BY \`createdAt\` DESC, \`id\` DESC LIMIT ? OFFSET ?`,
    [...w.params, limit, offset],
  );
}

/** Totals for the filtered range. */
export async function activityTotals(f: ActivityFilters): Promise<ActivityTotals> {
  await ensureActivityTable();
  const w = where(f);
  const rows = await query<{ events: number; pageViews: number; users: number }>(
    "SELECT COUNT(*) AS events, COALESCE(SUM(`kind` = 'page_view'), 0) AS pageViews, COUNT(DISTINCT `userId`) AS users " +
      `FROM \`UserActivity\` WHERE ${w.sql}`,
    w.params,
  );
  const r = rows[0];
  const events = Number(r?.events ?? 0);
  const pageViews = Number(r?.pageViews ?? 0);
  return { events, pageViews, actions: events - pageViews, users: Number(r?.users ?? 0) };
}

/** Per-user summary for the filtered range (most recently active first). */
export async function activityByUser(f: ActivityFilters, limit = 50): Promise<ActivityUserSummary[]> {
  await ensureActivityTable();
  const w = where({ ...f, userId: undefined });
  const rows = await query<ActivityUserSummary>(
    "SELECT `userId`, MAX(`userEmail`) AS userEmail, MAX(`userName`) AS userName, " +
      "COALESCE(SUM(`kind` = 'page_view'), 0) AS pageViews, COALESCE(SUM(`kind` <> 'page_view'), 0) AS actions, MAX(`createdAt`) AS lastSeen " +
      `FROM \`UserActivity\` WHERE ${w.sql} GROUP BY \`userId\` ORDER BY lastSeen DESC LIMIT ?`,
    [...w.params, limit],
  );
  return rows.map((r) => ({ ...r, pageViews: Number(r.pageViews), actions: Number(r.actions), lastSeen: new Date(r.lastSeen) }));
}

/** Most visited pages in the filtered range. */
export async function topPages(f: ActivityFilters, limit = 8): Promise<Array<{ path: string; pageTitle: string | null; views: number }>> {
  await ensureActivityTable();
  const w = where({ ...f, kind: "page_view" });
  const rows = await query<{ path: string; pageTitle: string | null; views: number }>(
    // CHAR(63) is "?": a literal '?' would be taken as a mysql2 placeholder.
    "SELECT SUBSTRING_INDEX(`path`, CHAR(63), 1) AS path, MAX(`pageTitle`) AS pageTitle, COUNT(*) AS views " +
      `FROM \`UserActivity\` WHERE ${w.sql} GROUP BY SUBSTRING_INDEX(\`path\`, CHAR(63), 1) ORDER BY views DESC LIMIT ?`,
    [...w.params, limit],
  );
  return rows.map((r) => ({ ...r, views: Number(r.views) }));
}
