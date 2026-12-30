#!/usr/bin/env node
/**
 * Atlas WebInsight — independent watchdog.
 *
 * Runs OUTSIDE the WebInsight server — on GitHub Actions (see
 * .github/workflows/watchdog.yml) or under pm2 on a separate server (docs/WATCHDOG.md),
 * so it keeps working when WebInsight, its
 * server or its database is down. Plain Node 20, no dependencies.
 *
 * Every run:
 *  1. Calls WebInsight's /api/watchdog/snapshot.
 *     - 200  -> WebInsight is up. Save the site list for later.
 *               If WebInsight's own monitor has not run for a while, treat it
 *               as "monitor stalled" and step in (step 2).
 *     - else -> WebInsight is DOWN (after retries). Step in (step 2).
 *  2. When stepping in: check every site from the last saved list using the
 *     same rules as WebInsight's monitor (src/lib/domain-monitor.ts) and email
 *     the list of sites that are down or degraded to WATCHDOG_RECIPIENTS only
 *     (the alert recipients in WebInsight Settings are NOT emailed by the watchdog).
 *  3. Emails once when the problem starts, again only if the set of failing
 *     sites changes, a reminder every few hours, and once when WebInsight is
 *     back (its own monitor then takes over again). While WebInsight is
 *     healthy the watchdog sends nothing.
 *
 * State (last snapshot + current incident) is a JSON file that the workflow
 * persists between runs with actions/cache.
 *
 * Environment:
 *   WATCHDOG_APP_URL        WebInsight base URL, e.g. https://webinsight.example.com   (required)
 *   WATCHDOG_SECRET         Same value as WATCHDOG_SECRET in the server .env           (required)
 *   Email — EITHER Gmail / any SMTP server (works from GitHub's changing IPs):
 *   SMTP_USER               Mailbox to send from, e.g. alerts@yourdomain               (smtp)
 *   SMTP_PASS               Its Google app password (16 characters)                    (smtp)
 *   SMTP_HOST / SMTP_PORT   Default smtp.gmail.com / 465 (any other port = STARTTLS)
 *   SMTP_FROM               Optional: a verified Gmail alias to send as (default SMTP_USER)
 *     SMTP is used whenever SMTP_USER + SMTP_PASS are set (or EMAIL_PROVIDER=smtp).
 *   — OR an email API (same settings as the server):
 *   EMAIL_PROVIDER          resend (default) | sendgrid | smtp
 *   EMAIL_API_KEY / EMAIL_FROM
 *   EMAIL_FROM_NAME         Optional, default "Atlas Web Insight Watchdog"
 *   WATCHDOG_RECIPIENTS     Who the watchdog emails, comma separated               (required)
 *   WATCHDOG_SITES          Optional extra/fallback hosts or URLs (comma separated), used
 *                           in addition to the saved list (e.g. before the first snapshot).
 *   WATCHDOG_SLOW_MS        A site slower than this is "degraded" (default 8000; 0 = off).
 *   WATCHDOG_STALE_MINUTES  WebInsight's monitor counts as stalled after this (default 20).
 *   WATCHDOG_REMINDER_HOURS Reminder interval while a problem lasts (default 6).
 *   WATCHDOG_STATE_FILE     Default .watchdog-state/state.json
 *   WATCHDOG_MIN_UPDATE_MINUTES  Min gap between "update" emails (default 5)
 *   Speed (defaults suit GitHub; the server setup in docs/WATCHDOG.md uses faster ones):
 *   WATCHDOG_APP_ATTEMPTS / WATCHDOG_APP_RETRY_SECONDS / WATCHDOG_APP_TIMEOUT_SECONDS  (3 / 20 / 20)
 *   WATCHDOG_PROBE_TIMEOUT_SECONDS / WATCHDOG_SITE_RETRY_SECONDS                      (10 / 5)
 *
 * Flags:  --dry-run      print emails instead of sending
 *         --test-email   send one test email to the recipients and exit
 *         --env-file F   read settings from a KEY=VALUE file (server install)
 *         --loop N       keep running, one check every N seconds (server install, under pm2)
 */
import https from "node:https";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Kept in step with src/lib/domain-monitor.ts.
// Per-request timeout for site checks; WATCHDOG_PROBE_TIMEOUT_SECONDS overrides it.
let PROBE_TIMEOUT_MS = 10_000;
let SITE_RETRY_DELAY_MS = 5_000;
const MAX_REDIRECTS = 5;
const CONCURRENCY = 10;
const UA = "AtlasWebInsight-Watchdog/1.0";

// --- Small helpers ----------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function parseList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Same rules as normaliseHost in src/lib/domain-monitor.ts. */
export function normaliseHost(input) {
  if (!input) return null;
  let h = String(input).trim().toLowerCase();
  if (!h) return null;
  h = h.replace(/^\*\./, "");
  if (h.includes("://")) {
    try {
      h = new URL(h).hostname;
    } catch {
      return null;
    }
  }
  h = h.split("/")[0].split("?")[0].split("@").pop();
  h = h.split(":")[0];
  h = h.replace(/\.$/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) return null;
  return h;
}

export function fmtDuration(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtTime(d, tz) {
  try {
    return new Date(d).toLocaleString("en-GB", { timeZone: tz, dateStyle: "medium", timeStyle: "short" });
  } catch {
    return new Date(d).toISOString();
  }
}

// --- Site checks (same logic as the in-app monitor) -------------------------

/** Same classification as WebInsight's monitor. */
export function classify(status) {
  if (status === 0) return "down";
  if (status >= 200 && status < 400) return "up";
  if (status >= 400 && status < 500) return "degraded";
  return "down";
}

function requestOnce(urlStr, method) {
  const start = Date.now();
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return Promise.resolve({ status: 0, ms: 0 });
  }
  const secure = u.protocol === "https:";
  const mod = secure ? https : http;
  const options = {
    host: u.hostname,
    port: u.port ? Number(u.port) : secure ? 443 : 80,
    method,
    path: (u.pathname || "/") + (u.search || ""),
    timeout: PROBE_TIMEOUT_MS,
    headers: { "User-Agent": UA, Accept: "*/*" },
    ...(secure ? { servername: u.hostname, rejectUnauthorized: false } : {}),
  };
  return new Promise((resolve) => {
    const req = mod.request(options, (res) => {
      resolve({ status: res.statusCode ?? 0, location: res.headers.location, ms: Date.now() - start });
      res.resume();
      req.destroy();
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, ms: Date.now() - start });
    });
    req.on("error", () => resolve({ status: 0, ms: Date.now() - start }));
    req.end();
  });
}

async function probeFollow(startUrl) {
  let url = startUrl;
  let method = "HEAD";
  let total = 0;
  let lastStatus = 0;
  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    const r = await requestOnce(url, method);
    total += r.ms;
    if (r.status === 0) return { status: hop === 0 ? 0 : lastStatus, ms: total };
    lastStatus = r.status;
    if (r.status === 405 && method === "HEAD") {
      method = "GET";
      continue;
    }
    if (r.status >= 300 && r.status < 400 && r.location) {
      let next;
      try {
        next = new URL(r.location, url).toString();
      } catch {
        return { status: r.status, ms: total };
      }
      if (next === url) return { status: r.status, ms: total };
      url = next;
      method = "HEAD";
      continue;
    }
    return { status: r.status, ms: total };
  }
  return { status: lastStatus, ms: total };
}

/** Turn a raw probe into a state + human-readable reason. Pure. */
export function interpretProbe({ httpsStatus, httpsMs, httpStatus, httpMs }, slowMs) {
  if (httpsStatus > 0) {
    const state = classify(httpsStatus);
    if (state === "up" && slowMs > 0 && httpsMs > slowMs) {
      return { state: "degraded", httpStatus: httpsStatus, ms: httpsMs, reason: `Slow — took ${(httpsMs / 1000).toFixed(1)}s (HTTP ${httpsStatus})` };
    }
    const reason =
      state === "up" ? `HTTP ${httpsStatus} · ${httpsMs} ms`
      : state === "degraded" ? `HTTP ${httpsStatus} (client error)`
      : `HTTP ${httpsStatus} (server error)`;
    return { state, httpStatus: httpsStatus, ms: httpsMs, reason };
  }
  if (httpStatus > 0) {
    return { state: "degraded", httpStatus, ms: httpMs, reason: `HTTPS not reachable — only works over plain HTTP (HTTP ${httpStatus})` };
  }
  return { state: "down", httpStatus: null, ms: null, reason: "No response (timeout / connection refused)" };
}

export async function checkHost(host, slowMs) {
  const s = await probeFollow(`https://${host}/`);
  let h = { status: 0, ms: 0 };
  if (s.status === 0) h = await probeFollow(`http://${host}/`);
  return interpretProbe({ httpsStatus: s.status, httpsMs: s.ms, httpStatus: h.status, httpMs: h.ms }, slowMs);
}

/** Check one host; a "down" result is re-checked once to avoid false alarms. */
async function checkWithRetry(host, slowMs) {
  const first = await checkHost(host, slowMs);
  if (first.state !== "down") return first;
  await sleep(SITE_RETRY_DELAY_MS);
  return checkHost(host, slowMs);
}

async function pool(items, size, worker) {
  let i = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

// --- Site list ---------------------------------------------------------------

/** Merge the saved snapshot's sites with WATCHDOG_SITES (deduped by host). */
export function mergeSites(snapshotSites, extra) {
  const out = [];
  const seen = new Set();
  for (const s of snapshotSites ?? []) {
    const host = normaliseHost(s.host || s.url || s.name);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push({ name: s.name || host, host, environment: s.environment || "production" });
  }
  for (const raw of extra ?? []) {
    const host = normaliseHost(raw);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push({ name: host, host, environment: /(?:^|[^a-z0-9])uat(?:[^a-z0-9]|$)/.test(host) ? "uat" : "production" });
  }
  return out;
}

export function mergeRecipients(...lists) {
  const out = [];
  for (const list of lists) {
    for (const r of list ?? []) {
      const e = String(r).trim();
      if (!e.includes("@")) continue;
      if (!out.some((x) => x.toLowerCase() === e.toLowerCase())) out.push(e);
    }
  }
  return out;
}

// --- WebInsight health -------------------------------------------------------

/**
 * One attempt at the snapshot endpoint.
 *   { status: "up", snapshot } | { status: "down", reason } | { status: "config_error", reason }
 */
async function fetchSnapshotOnce(appUrl, secret, timeoutMs = 20_000) {
  const url = `${appUrl.replace(/\/+$/, "")}/api/watchdog/snapshot`;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${secret}`, "User-Agent": UA, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const msg = e?.name === "TimeoutError" ? `no response within ${Math.round(timeoutMs / 1000)}s` : (e?.cause?.code || e?.message || "connection failed");
    return { status: "down", reason: `WebInsight is not responding (${msg})` };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON (e.g. a proxy error page) */
  }
  if (res.status === 200 && body?.ok) return { status: "up", snapshot: body };
  if (res.status === 401 || res.status === 403 || body?.code === "not_configured" || body?.code === "unauthorized") {
    return { status: "config_error", reason: `Snapshot endpoint answered ${res.status}: ${body?.error ?? "check WATCHDOG_SECRET on the server and in GitHub"}` };
  }
  if (body?.code === "database_unreachable") return { status: "down", reason: "WebInsight is running but its database is unreachable" };
  if (res.status === 502 || res.status === 504) return { status: "down", reason: `WebInsight app is not running (proxy returned HTTP ${res.status})` };
  if (res.status >= 300 && res.status < 400) return { status: "config_error", reason: `Snapshot endpoint redirected (HTTP ${res.status}) — check WATCHDOG_APP_URL` };
  return { status: "down", reason: `WebInsight returned HTTP ${res.status}` };
}

/** Retry so a single blip (deploy restart, network hiccup) is not an outage. */
async function fetchSnapshot(appUrl, secret, attempts = 3, gapMs = 20_000, timeoutMs = 20_000) {
  let last;
  for (let i = 0; i < attempts; i++) {
    last = await fetchSnapshotOnce(appUrl, secret, timeoutMs);
    if (last.status !== "down") return last;
    if (i < attempts - 1) await sleep(gapMs);
  }
  return last;
}

// --- Decision (pure) ---------------------------------------------------------

/** Stable fingerprint of an incident: kind + which sites fail and how. */
export function incidentSignature(kind, problems) {
  return `${kind}|${problems.map((p) => `${p.host}:${p.state}`).sort().join(",")}`;
}

/**
 * Decide what (if anything) to email this run. Pure.
 *   prevIncident: null | { kind, reason, since, lastEmailAt, signature }
 *   obs: { kind: null | "app_down" | "monitor_stalled", reason, problems: [] }
 * Returns { email: null | "started" | "changed" | "reminder" | "recovered", incident }.
 * The caller should only persist `incident` if the email (if any) was sent.
 */
export function decide(prevIncident, obs, now, { reminderMs, minUpdateMs = 0 }) {
  const nowIso = new Date(now).toISOString();
  if (!obs.kind) {
    return prevIncident ? { email: "recovered", incident: null } : { email: null, incident: null };
  }
  const signature = incidentSignature(obs.kind, obs.problems);
  if (!prevIncident) {
    return { email: "started", incident: { kind: obs.kind, reason: obs.reason, since: nowIso, lastEmailAt: nowIso, signature } };
  }
  const base = { ...prevIncident, kind: obs.kind, reason: obs.reason };
  const sinceLastEmail = new Date(now).getTime() - new Date(prevIncident.lastEmailAt).getTime();
  if (signature !== prevIncident.signature) {
    // Don't flood the inbox when a flaky site flips every check: hold "update"
    // emails until minUpdateMs after the last email (the change is sent then).
    if (sinceLastEmail < minUpdateMs) return { email: null, incident: base };
    return { email: "changed", incident: { ...base, lastEmailAt: nowIso, signature } };
  }
  if (sinceLastEmail >= reminderMs) {
    return { email: "reminder", incident: { ...base, lastEmailAt: nowIso } };
  }
  return { email: null, incident: base };
}

// --- Emails -------------------------------------------------------------------

const STATE_STYLE = {
  down: { label: "DOWN", color: "#dc2626", bg: "#fef2f2", icon: "🔴" },
  degraded: { label: "DEGRADED", color: "#d97706", bg: "#fffbeb", icon: "🟠" },
};

function layout({ title, intro, bodyHtml, footer }) {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f3f4f6;font-family:Segoe UI,Arial,sans-serif;color:#111827">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb">
<tr><td style="padding:20px 24px;background:#111827;color:#ffffff"><div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.7">Atlas WebInsight · Independent watchdog</div>
<div style="font-size:20px;font-weight:600;margin-top:4px">${escapeHtml(title)}</div></td></tr>
<tr><td style="padding:20px 24px;font-size:14px;line-height:1.5">${intro}${bodyHtml}</td></tr>
<tr><td style="padding:14px 24px;background:#f9fafb;color:#6b7280;font-size:12px;border-top:1px solid #e5e7eb">${footer}</td></tr>
</table></body></html>`;
}

function problemsTable(problems) {
  if (problems.length === 0) {
    return `<p style="margin:16px 0;padding:12px;background:#f0fdf4;border-radius:8px;color:#166534">✅ Every monitored site is up.</p>`;
  }
  const rows = problems
    .map((p) => {
      const st = STATE_STYLE[p.state];
      return `<tr>
<td style="padding:8px 10px;border-bottom:1px solid #f3f4f6"><span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;color:${st.color};background:${st.bg}">${st.label}</span></td>
<td style="padding:8px 10px;border-bottom:1px solid #f3f4f6"><div style="font-weight:600">${escapeHtml(p.name)}</div><div style="color:#6b7280;font-size:12px">${escapeHtml(p.host)}</div></td>
<td style="padding:8px 10px;border-bottom:1px solid #f3f4f6;font-size:12px;color:#6b7280">${p.environment === "uat" ? "UAT" : "Production"}</td>
<td style="padding:8px 10px;border-bottom:1px solid #f3f4f6;font-size:13px">${escapeHtml(p.reason)}</td></tr>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;border-collapse:collapse;font-size:13px">
<tr style="text-align:left;color:#6b7280;font-size:11px;text-transform:uppercase;letter-spacing:.05em"><th style="padding:6px 10px">Status</th><th style="padding:6px 10px">Site</th><th style="padding:6px 10px">Env</th><th style="padding:6px 10px">Detail</th></tr>
${rows}</table>`;
}

/** Sort: down before degraded, production before UAT, then by name. */
export function sortProblems(problems) {
  const rank = (p) => (p.state === "down" ? 0 : 2) + (p.environment === "uat" ? 1 : 0);
  return [...problems].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function buildIncidentEmail({ type, incident, problems, total, snapshotAt, tz, now, appUrl }) {
  const down = problems.filter((p) => p.state === "down").length;
  const degraded = problems.filter((p) => p.state === "degraded").length;
  const up = total - down - degraded;
  const isStall = incident.kind === "monitor_stalled";
  const prefix = type === "reminder" ? "Reminder: " : type === "changed" ? "Update: " : "";
  const headline = isStall ? "🟠 WebInsight monitor has stopped" : "🔴 WebInsight is DOWN";
  const counts = total === 0 ? "no site list available" : problems.length === 0 ? `all ${total} sites up` : `${down} down, ${degraded} degraded of ${total} sites`;
  const subject = `${prefix}${headline} — ${counts}`;
  const elapsed = fmtDuration(new Date(now).getTime() - new Date(incident.since).getTime());
  const what = isStall
    ? "WebInsight is reachable, but its own site monitor has not run recently, so its downtime alerts are not being sent. The watchdog is checking your sites instead."
    : "WebInsight cannot send its own downtime alerts right now, so the independent watchdog checked your sites instead.";
  const intro = `<p style="margin:0 0 8px"><strong>${escapeHtml(incident.reason)}</strong></p>
<p style="margin:0 0 8px;color:#374151">${what}</p>
<p style="margin:0;color:#6b7280;font-size:13px">Problem since ${escapeHtml(fmtTime(incident.since, tz))} (${elapsed}) · checked ${escapeHtml(fmtTime(now, tz))}</p>
<p style="margin:12px 0 0;font-size:15px"><strong>${down}</strong> down · <strong>${degraded}</strong> degraded · <strong>${Math.max(0, up)}</strong> up${total ? ` (of ${total})` : ""}</p>`;
  const listNote =
    total === 0
      ? `<p style="color:#b91c1c">No saved site list yet — set WATCHDOG_SITES in GitHub, or let the watchdog run once while WebInsight is up.</p>`
      : `<p style="color:#6b7280;font-size:12px;margin:0">Site list as saved from WebInsight on ${escapeHtml(snapshotAt ? fmtTime(snapshotAt, tz) : "—")}.</p>`;
  const footer = `Sent by the WebInsight watchdog, which runs outside the WebInsight server. You will get an email when the list of failing sites changes, a reminder every few hours, and one when WebInsight is back.${appUrl ? ` WebInsight: ${escapeHtml(appUrl)}` : ""}`;
  const html = layout({ title: subject, intro, bodyHtml: problemsTable(problems) + listNote, footer });
  const text = [
    subject,
    "",
    incident.reason,
    what,
    `Problem since ${fmtTime(incident.since, tz)} (${elapsed}).`,
    "",
    ...(problems.length ? problems.map((p) => `[${STATE_STYLE[p.state].label}] ${p.name} (${p.host}, ${p.environment === "uat" ? "UAT" : "Production"}) — ${p.reason}`) : ["All monitored sites are up."]),
  ].join("\n");
  return { subject, html, text };
}

export function buildRecoveryEmail({ incident, now, tz, appUrl }) {
  const elapsed = fmtDuration(new Date(now).getTime() - new Date(incident.since).getTime());
  const what = incident.kind === "monitor_stalled" ? "WebInsight's site monitor is running again" : "WebInsight is back up";
  const subject = `✅ ${what} — outage lasted ${elapsed}`;
  const intro = `<p style="margin:0 0 8px"><strong>${escapeHtml(what)}.</strong> Its own monitor and downtime alerts have taken over again.</p>
<p style="margin:0;color:#6b7280;font-size:13px">Problem from ${escapeHtml(fmtTime(incident.since, tz))} to ${escapeHtml(fmtTime(now, tz))} (${elapsed}).</p>`;
  const html = layout({ title: subject, intro, bodyHtml: "", footer: `Sent by the WebInsight watchdog, which runs outside the WebInsight server.${appUrl ? ` WebInsight: ${escapeHtml(appUrl)}` : ""}` });
  const text = `${subject}\n\n${what}. Its own monitor and downtime alerts have taken over again.\nProblem from ${fmtTime(incident.since, tz)} to ${fmtTime(now, tz)} (${elapsed}).`;
  return { subject, html, text };
}

// --- SMTP (e.g. Gmail with an app password) — no dependencies ----------------

/** RFC 2047 encode a header value if it is not plain ASCII. */
export function encodeHeader(value) {
  const v = String(value ?? "");
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

function b64Lines(str) {
  return Buffer.from(str, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");
}

/** Build a multipart/alternative (text + HTML) MIME message. Pure. */
export function buildMime({ from, fromName, to, subject, text, html, date = new Date(), boundary }) {
  const b = boundary || `wd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const domain = (from.split("@")[1] || "localhost").replace(/[^a-z0-9.-]/gi, "");
  const headers = [
    `From: ${fromName ? `${encodeHeader(fromName)} <${from}>` : from}`,
    `To: ${to.join(", ")}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}@${domain}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${b}"`,
  ];
  return [
    ...headers,
    "",
    `--${b}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64Lines(text ?? ""),
    `--${b}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64Lines(html ?? ""),
    `--${b}--`,
    "",
  ].join("\r\n");
}

/**
 * Send one message over SMTP. Port 465 = implicit TLS (Gmail default);
 * any other port uses STARTTLS. `security: "none"` is for tests only.
 */
export function smtpSend({ host, port, user, pass, from, to, message, security, timeoutMs = 30_000 }) {
  const mode = security || (Number(port) === 465 ? "tls" : "starttls");
  return new Promise((resolve, reject) => {
    let socket;
    let buf = "";
    let waiter = null;
    const timer = setTimeout(() => fail(new Error(`SMTP timeout talking to ${host}:${port}`)), timeoutMs);
    const fail = (e) => {
      clearTimeout(timer);
      try { socket?.destroy(); } catch { /* ignore */ }
      reject(e);
    };
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      if (!waiter) return; // keep it buffered until someone reads
      // A complete reply ends with a line "NNN text" (space after the code).
      const lines = buf.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3}(?: |$)/.test(lines[i])) {
          const text = lines.slice(0, i + 1).join("\n");
          buf = lines.slice(i + 1).join("\r\n");
          const w = waiter;
          waiter = null;
          w({ code: Number(lines[i].slice(0, 3)), text });
          return;
        }
      }
    };
    const attach = (s) => {
      s.on("data", onData);
      s.on("error", fail);
    };
    const read = () => new Promise((r) => { waiter = r; onData(""); });
    const cmd = async (line, expect, label) => {
      if (line !== null) socket.write(`${line}\r\n`);
      const r = await read();
      if (!expect.includes(r.code)) throw new Error(`SMTP ${label ?? line?.split(" ")[0]} failed: ${r.text.slice(0, 300)}`);
      return r;
    };
    const run = async () => {
      await cmd(null, [220], "greeting");
      await cmd("EHLO atlas-webinsight-watchdog", [250]);
      if (mode === "starttls") {
        await cmd("STARTTLS", [220]);
        socket.removeListener("data", onData);
        socket = await new Promise((r, j) => {
          const t = tls.connect({ socket, servername: host }, () => r(t));
          t.once("error", j);
        });
        attach(socket);
        await cmd("EHLO atlas-webinsight-watchdog", [250]);
      }
      if (user) await cmd(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64")}`, [235], "AUTH (check SMTP_USER / SMTP_PASS — Gmail needs an app password)");
      await cmd(`MAIL FROM:<${from}>`, [250]);
      for (const rcpt of to) await cmd(`RCPT TO:<${rcpt}>`, [250, 251], `RCPT ${rcpt}`);
      await cmd("DATA", [354]);
      // Dot-stuff lines that start with "." (base64 bodies never do; headers might).
      await cmd(`${message.replace(/\r\n\./g, "\r\n..")}\r\n.`, [250], "message");
      try { socket.write("QUIT\r\n"); } catch { /* ignore */ }
      clearTimeout(timer);
      socket.end();
      resolve();
    };
    const onConnect = () => run().catch(fail);
    socket =
      mode === "tls"
        ? tls.connect({ host, port: Number(port), servername: host }, onConnect)
        : net.connect({ host, port: Number(port) }, onConnect);
    attach(socket);
  });
}

/** Which email route to use: smtp (Gmail etc.), sendgrid or resend. Pure. */
export function emailProvider(env) {
  // SMTP wins whenever its credentials are set, so adding SMTP_USER + SMTP_PASS
  // is enough even if EMAIL_PROVIDER still says sendgrid (copied from the server).
  const p = (env.EMAIL_PROVIDER ?? "").trim().toLowerCase();
  if (p === "smtp" || p === "gmail") return "smtp";
  if ((env.SMTP_USER ?? "").trim() && (env.SMTP_PASS ?? "").trim()) return "smtp";
  return p === "sendgrid" ? "sendgrid" : "resend";
}

async function sendEmail({ to, subject, html, text }, env, dryRun) {
  if (dryRun) {
    console.log(`\n--- [dry-run] email to ${to.join(", ")} ---\n${text}\n---`);
    return { ok: true, message: "dry-run" };
  }
  const provider = emailProvider(env);
  const fromName = (env.EMAIL_FROM_NAME ?? "Atlas Web Insight Watchdog").trim();

  if (provider === "smtp") {
    const user = (env.SMTP_USER ?? "").trim();
    // Google shows app passwords in groups of 4 ("abcd efgh ijkl mnop"); spaces are not part of it.
    const pass = (env.SMTP_PASS ?? "").replace(/\s+/g, "");
    const host = (env.SMTP_HOST ?? "").trim() || "smtp.gmail.com";
    const port = Number(env.SMTP_PORT) || 465;
    // Gmail only sends as the signed-in mailbox (or its verified aliases), so the
    // server's EMAIL_FROM is NOT reused here; set SMTP_FROM only for an alias.
    const from = (env.SMTP_FROM ?? "").trim() || user;
    if (!user || !pass) return { ok: false, message: "SMTP_USER / SMTP_PASS are not set in GitHub secrets." };
    try {
      const message = buildMime({ from, fromName, to, subject, text, html });
      await smtpSend({ host, port, user, pass, from, to, message });
      return { ok: true, message: `sent to ${to.length} recipient(s) via SMTP (${host})` };
    } catch (e) {
      return { ok: false, message: e?.message || "SMTP send failed" };
    }
  }

  const apiKey = (env.EMAIL_API_KEY ?? "").trim();
  const from = (env.EMAIL_FROM ?? "").trim();
  if (!apiKey || !from) return { ok: false, message: "EMAIL_API_KEY / EMAIL_FROM are not set in GitHub secrets." };
  try {
    const res =
      provider === "sendgrid"
        ? await fetch("https://api.sendgrid.com/v3/mail/send", {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              personalizations: [{ to: to.map((email) => ({ email })) }],
              from: { email: from, name: fromName },
              subject,
              content: [{ type: "text/plain", value: text }, { type: "text/html", value: html }],
            }),
          })
        : await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ from: fromName ? `${fromName} <${from}>` : from, to, subject, html, text }),
          });
    if (!res.ok) return { ok: false, message: `${provider} error ${res.status}: ${(await res.text()).slice(0, 300)}` };
    return { ok: true, message: `sent to ${to.length} recipient(s) via ${provider}` };
  } catch (e) {
    return { ok: false, message: e?.message || "email send failed" };
  }
}

// --- State file ---------------------------------------------------------------

function loadState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return { snapshot: s.snapshot ?? null, incident: s.incident ?? null };
  } catch {
    return { snapshot: null, incident: null };
  }
}

function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, ...state }, null, 2));
}

// --- Main -------------------------------------------------------------------

/** Parse a simple KEY=VALUE env file (comments, blank lines and quotes allowed). Pure. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Value of a "--name value" / "--name=value" flag, or undefined. */
function flagValue(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return undefined;
}

async function main(argv = process.argv.slice(2)) {
  const env = process.env;
  const args = new Set(argv);
  const dryRun = args.has("--dry-run");
  const appUrl = (env.WATCHDOG_APP_URL ?? "").trim();
  const secret = (env.WATCHDOG_SECRET ?? "").trim();
  const stateFile = env.WATCHDOG_STATE_FILE || ".watchdog-state/state.json";
  const slowMs = env.WATCHDOG_SLOW_MS === undefined || env.WATCHDOG_SLOW_MS === "" ? 8000 : Number(env.WATCHDOG_SLOW_MS) || 0;
  const staleMs = Math.max(5, Number(env.WATCHDOG_STALE_MINUTES) || 20) * 60_000;
  const reminderMs = Math.max(1, Number(env.WATCHDOG_REMINDER_HOURS) || 6) * 3_600_000;
  const minUpdateMs = (env.WATCHDOG_MIN_UPDATE_MINUTES === undefined || env.WATCHDOG_MIN_UPDATE_MINUTES === "" ? 5 : Math.max(0, Number(env.WATCHDOG_MIN_UPDATE_MINUTES) || 0)) * 60_000;
  const appAttempts = Math.max(1, Number(env.WATCHDOG_APP_ATTEMPTS) || 3);
  const appRetryMs = (env.WATCHDOG_APP_RETRY_SECONDS === undefined || env.WATCHDOG_APP_RETRY_SECONDS === "" ? 20 : Math.max(0, Number(env.WATCHDOG_APP_RETRY_SECONDS) || 0)) * 1000;
  const appTimeoutMs = Math.max(3, Number(env.WATCHDOG_APP_TIMEOUT_SECONDS) || 20) * 1000;
  PROBE_TIMEOUT_MS = Math.max(3, Number(env.WATCHDOG_PROBE_TIMEOUT_SECONDS) || 10) * 1000;
  SITE_RETRY_DELAY_MS = (env.WATCHDOG_SITE_RETRY_SECONDS === undefined || env.WATCHDOG_SITE_RETRY_SECONDS === "" ? 5 : Math.max(0, Number(env.WATCHDOG_SITE_RETRY_SECONDS) || 0)) * 1000;

  const state = loadState(stateFile);

  if (args.has("--test-email")) {
    const to = mergeRecipients(parseList(env.WATCHDOG_RECIPIENTS));
    if (!to.length) throw new Error("No recipients: set WATCHDOG_RECIPIENTS.");
    const subject = "✅ WebInsight watchdog test email";
    const r = await sendEmail(
      { to, subject, text: "The WebInsight watchdog can send email. You will be alerted here if WebInsight goes down.", html: layout({ title: subject, intro: "<p>The WebInsight watchdog can send email. You will be alerted here if WebInsight goes down.</p>", bodyHtml: "", footer: "Sent by the WebInsight watchdog, which runs outside the WebInsight server." }) },
      env,
      dryRun,
    );
    console.log(`[watchdog] test email: ${r.message}`);
    if (!r.ok) process.exitCode = 1;
    return;
  }

  if (!appUrl || !secret) throw new Error("WATCHDOG_APP_URL and WATCHDOG_SECRET must be set.");

  const health = await fetchSnapshot(appUrl, secret, appAttempts, appRetryMs, appTimeoutMs);
  if (health.status === "config_error") {
    console.error(`[watchdog] configuration problem: ${health.reason}`);
    process.exitCode = 1; // red run -> GitHub notifies; no outage email
    return;
  }

  let kind = null;
  let reason = "";
  if (health.status === "up") {
    state.snapshot = { ...health.snapshot, savedAt: new Date().toISOString() };
    const last = health.snapshot.lastMonitorRunAt ? new Date(health.snapshot.lastMonitorRunAt).getTime() : null;
    if (health.snapshot.sites?.length && last && Date.now() - last > staleMs) {
      kind = "monitor_stalled";
      reason = `WebInsight's site monitor last ran ${fmtDuration(Date.now() - last)} ago`;
    }
    console.log(`[watchdog] WebInsight is up; saved ${health.snapshot.sites?.length ?? 0} site(s).${kind ? ` ${reason}.` : ""}`);
  } else {
    kind = "app_down";
    reason = health.reason;
    console.log(`[watchdog] ${reason}`);
  }

  const snap = state.snapshot;
  const tz = snap?.timezone || "Asia/Kolkata";
  // Only WATCHDOG_RECIPIENTS — never the WebInsight Settings recipients.
  const recipients = mergeRecipients(parseList(env.WATCHDOG_RECIPIENTS));

  // Only check sites when stepping in — while WebInsight is healthy its own monitor does it.
  let problems = [];
  let total = 0;
  if (kind) {
    const sites = mergeSites(snap?.sites, parseList(env.WATCHDOG_SITES));
    total = sites.length;
    const results = [];
    await pool(sites, CONCURRENCY, async (site) => {
      const r = await checkWithRetry(site.host, slowMs);
      results.push({ ...site, ...r });
    });
    problems = sortProblems(results.filter((r) => r.state !== "up"));
    console.log(`[watchdog] checked ${total} site(s): ${problems.filter((p) => p.state === "down").length} down, ${problems.filter((p) => p.state === "degraded").length} degraded.`);
    for (const p of problems) console.log(`  - [${p.state}] ${p.host}: ${p.reason}`);
  }

  const now = new Date();
  const { email, incident } = decide(state.incident, { kind, reason, problems }, now, { reminderMs, minUpdateMs });

  if (!email) {
    state.incident = incident;
    saveState(stateFile, state);
    console.log(`[watchdog] no email needed${incident ? " (incident ongoing, already reported)" : ""}.`);
    return;
  }

  if (!recipients.length) {
    saveState(stateFile, state); // keep the new snapshot; retry the email next run
    console.error("[watchdog] would email but there are no recipients (set WATCHDOG_RECIPIENTS).");
    process.exitCode = 1;
    return;
  }

  const msg =
    email === "recovered"
      ? buildRecoveryEmail({ incident: state.incident, now, tz, appUrl: snap?.appUrl || appUrl })
      : buildIncidentEmail({ type: email, incident, problems, total, snapshotAt: snap?.savedAt, tz, now, appUrl: snap?.appUrl || appUrl });
  const sent = await sendEmail({ to: recipients, ...msg }, env, dryRun);
  if (sent.ok) {
    state.incident = incident;
    console.log(`[watchdog] ${email} email ${sent.message}: ${msg.subject}`);
  } else {
    console.error(`[watchdog] ${email} email FAILED: ${sent.message}`);
    process.exitCode = 1; // keep the previous incident so the next run retries
  }
  saveState(stateFile, state);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  // --env-file <path>: load settings from a KEY=VALUE file (values already in the
  // environment win), for running on a server instead of GitHub Actions.
  const envFile = flagValue(argv, "--env-file");
  if (envFile) {
    const vars = parseEnvFile(fs.readFileSync(envFile, "utf8"));
    for (const [k, v] of Object.entries(vars)) if (process.env[k] === undefined) process.env[k] = v;
  }
  // --loop <seconds>: run forever, one check every N seconds (for pm2 / systemd).
  const loopSeconds = Number(flagValue(argv, "--loop"));
  if (loopSeconds > 0) {
    if (!(process.env.WATCHDOG_APP_URL ?? "").trim() || !(process.env.WATCHDOG_SECRET ?? "").trim()) {
      console.error("[watchdog] fatal: WATCHDOG_APP_URL and WATCHDOG_SECRET must be set.");
      process.exit(1);
    }
    const intervalMs = Math.max(15, loopSeconds) * 1000;
    console.log(`[watchdog] loop mode: checking every ${intervalMs / 1000}s.`);
    for (;;) {
      const started = Date.now();
      process.exitCode = 0;
      try {
        await main(argv);
      } catch (e) {
        console.error(`[watchdog] run failed: ${e?.message || e}`);
      }
      await sleep(Math.max(1000, intervalMs - (Date.now() - started)));
    }
  } else {
    main(argv).catch((e) => {
      console.error(`[watchdog] fatal: ${e?.message || e}`);
      process.exit(1);
    });
  }
}
