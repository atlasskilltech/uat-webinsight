import "server-only";
import { query, queryOne } from "./db";
import type { AppSettings, ServerAsset } from "./models";
import { effectiveEnvironment, normaliseHost } from "./domain-monitor";
import { parseRecipients } from "./email";

/**
 * Snapshot served to the external watchdog (GitHub Actions, see
 * scripts/watchdog.mjs and .github/workflows/watchdog.yml).
 *
 * The watchdog fetches this while WebInsight is up and keeps the last copy, so
 * that when WebInsight (or its server / database) goes down it still knows
 * which sites to check and who to email. A successful response also proves the
 * app and its database are healthy.
 *
 * Read-only: this never writes to the database.
 */

export interface WatchdogSite {
  name: string;
  host: string;
  url: string;
  environment: "production" | "uat";
}

export interface WatchdogSnapshot {
  ok: true;
  generatedAt: string;
  /** Most recent time the in-process monitor checked any site (null if never). */
  lastMonitorRunAt: string | null;
  timezone: string;
  appUrl: string | null;
  recipients: string[];
  sites: WatchdogSite[];
}

type SiteRow = Pick<ServerAsset, "name" | "url" | "environment">;

/** Pure: turn DB rows + settings into the snapshot (deduped by host). */
export function buildWatchdogSnapshot(input: {
  rows: SiteRow[];
  settings: Pick<AppSettings, "alertRecipients" | "alertCc" | "instantAlertEmail" | "timezone"> | null;
  lastMonitorRunAt: Date | string | null;
  appUrl: string | null;
  now: Date;
}): WatchdogSnapshot {
  const seen = new Set<string>();
  const sites: WatchdogSite[] = [];
  for (const row of input.rows) {
    const host = normaliseHost(row.url ?? "") ?? normaliseHost(row.name ?? "");
    if (!host || seen.has(host)) continue;
    seen.add(host);
    sites.push({
      name: (row.name ?? "").trim() || host,
      host,
      url: (row.url ?? "").trim() || `https://${host}`,
      environment: effectiveEnvironment(row as ServerAsset, host),
    });
  }
  sites.sort((a, b) => a.name.localeCompare(b.name));

  const s = input.settings;
  const all = [
    ...parseRecipients(s?.alertRecipients),
    ...parseRecipients(s?.alertCc),
    ...parseRecipients(s?.instantAlertEmail),
  ];
  const recipients: string[] = [];
  for (const r of all) {
    if (!recipients.some((x) => x.toLowerCase() === r.toLowerCase())) recipients.push(r);
  }

  const last = input.lastMonitorRunAt ? new Date(input.lastMonitorRunAt) : null;
  return {
    ok: true,
    generatedAt: input.now.toISOString(),
    lastMonitorRunAt: last && !Number.isNaN(last.getTime()) ? last.toISOString() : null,
    timezone: s?.timezone || "Asia/Kolkata",
    appUrl: input.appUrl ? input.appUrl.replace(/\/+$/, "") : null,
    recipients,
    sites,
  };
}

/**
 * Load the snapshot from the database. Throws if the database is unreachable
 * (the route turns that into a 503, which the watchdog treats as "down").
 * Settings are read directly (not via getSettings, which silently falls back to
 * defaults) so a DB blip can never hand the watchdog an empty recipient list.
 */
export async function loadWatchdogSnapshot(now = new Date()): Promise<WatchdogSnapshot> {
  const rows = await query<SiteRow>(
    "SELECT `name`,`url`,`environment` FROM `ServerAsset` WHERE `monitorEnabled` = 1 OR `type` IN ('domain','subdomain')",
  );
  const last = await queryOne<{ last: Date | null }>(
    "SELECT MAX(`lastCheckedAt`) AS `last` FROM `ServerAsset` WHERE `monitorEnabled` = 1 OR `type` IN ('domain','subdomain')",
  );
  const settings = await queryOne<AppSettings>("SELECT * FROM `AppSettings` WHERE `id` = ?", ["app"]);
  return buildWatchdogSnapshot({
    rows,
    settings,
    lastMonitorRunAt: last?.last ?? null,
    appUrl: process.env.APP_URL || null,
    now,
  });
}
