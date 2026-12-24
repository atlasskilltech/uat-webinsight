/**
 * User activity tracking: shared, pure rules (no DOM, no DB) so they can be
 * unit tested and used by both the browser tracker and the API route.
 *
 * Separate from `AdminAuditLog` (sign-in / sign-out / account changes, shown as
 * "Recent account activity"): this records which PAGES a user visits and what
 * they DO there (buttons pressed, filters changed, IRIS questions sent...).
 *
 * Privacy: only labels of controls (button text, aria-label) and page paths are
 * stored. Typed text, field values and passwords are never captured, and query
 * parameters that can carry secrets (tokens, OAuth codes...) are stripped.
 */

import { activeNavItem } from "@/lib/nav";

export const ACTIVITY_KINDS = ["page_view", "click", "change"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const KIND_LABEL: Record<ActivityKind, string> = {
  page_view: "Page visit",
  click: "Action",
  change: "Changed setting",
};

/** One event as the browser sends it. */
export interface ClientActivityEvent {
  kind: ActivityKind;
  path: string;
  title?: string;
  label?: string;
  context?: string;
  /** Client epoch ms when it happened (batched sends arrive a little later). */
  at?: number;
}

/** Most events accepted in one request (the tracker sends far fewer). */
export const MAX_EVENTS_PER_REQUEST = 50;

/** Query parameters that may carry secrets or personal data: never stored. */
const SENSITIVE_PARAM = /^(token|code|state|key|api[_-]?key|secret|password|pass|pwd|auth|session|sig|signature|otp|invite|reset|access[_-]?token|refresh[_-]?token|id[_-]?token)$/i;

/** Collapse whitespace and cut to `max` characters (with an ellipsis). */
export function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const s = value.replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Normalise a page path for storage: same-origin path + query only, sensitive
 * query parameters removed. Returns null for anything that is not a path.
 */
export function sanitizePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s.startsWith("/") || s.startsWith("//")) return null;
  let url: URL;
  try {
    url = new URL(s, "http://local");
  } catch {
    return null;
  }
  for (const k of [...url.searchParams.keys()]) {
    if (SENSITIVE_PARAM.test(k)) url.searchParams.delete(k);
  }
  const q = url.searchParams.toString();
  const out = url.pathname + (q ? `?${q}` : "");
  return out.length > 500 ? out.slice(0, 500) : out;
}

/** Strip the app's " · ATLAS WEB INSIGHT" title suffix (the bare app name alone is no title). */
export function cleanTitle(title: unknown): string | undefined {
  const t = clip(title, 200);
  const s = t?.replace(/\s*·\s*ATLAS WEB INSIGHT\s*$/i, "").trim();
  return s && !/^ATLAS WEB INSIGHT$/i.test(s) ? s : undefined;
}

export interface SanitizedEvent {
  kind: ActivityKind;
  path: string;
  pageTitle: string | null;
  label: string | null;
  context: string | null;
  createdAt: Date;
}

/**
 * Validate one browser event. Unknown kinds, bad paths and action events
 * without a label are dropped (null). The timestamp is clamped to the last
 * hour so a wrong device clock cannot rewrite history.
 */
export function sanitizeEvent(raw: unknown, now = Date.now()): SanitizedEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  if (!ACTIVITY_KINDS.includes(e.kind as ActivityKind)) return null;
  const kind = e.kind as ActivityKind;
  const path = sanitizePath(e.path);
  if (!path) return null;
  const label = clip(e.label, 200) ?? null;
  if (kind !== "page_view" && !label) return null;
  const at = typeof e.at === "number" && Number.isFinite(e.at) ? e.at : now;
  const createdAt = new Date(Math.min(now, Math.max(now - 60 * 60 * 1000, at)));
  return {
    kind,
    path,
    // Pages without their own <title> (e.g. the dashboard) fall back to their nav label.
    pageTitle: cleanTitle(e.title) ?? activeNavItem(path.split("?")[0])?.label ?? null,
    label,
    context: clip(e.context, 200) ?? null,
    createdAt,
  };
}

/** Sanitize a whole request body ({events: [...]}); never throws. */
export function sanitizeBatch(body: unknown, now = Date.now()): SanitizedEvent[] {
  const list = body && typeof body === "object" ? (body as { events?: unknown }).events : null;
  if (!Array.isArray(list)) return [];
  const out: SanitizedEvent[] = [];
  for (const raw of list.slice(0, MAX_EVENTS_PER_REQUEST)) {
    const ev = sanitizeEvent(raw, now);
    if (ev) out.push(ev);
  }
  return out;
}

/** One human sentence for an event, as shown to admins. */
export function describeActivity(e: { kind: string; label: string | null; context: string | null; pageTitle: string | null; path: string }): string {
  if (e.kind === "page_view") return `Visited ${e.pageTitle || e.path}`;
  const where = e.context ? ` in “${e.context}”` : "";
  if (e.kind === "change") return `Changed ${e.label}${where}`;
  return `Clicked “${e.label}”${where}`;
}

/**
 * Simple per-user rate limit (fixed window) so a stuck or hostile client cannot
 * flood the table. Pure: the caller owns the map.
 */
export function allowEvents(
  buckets: Map<string, { start: number; count: number }>,
  userId: string,
  n: number,
  now = Date.now(),
  limit = 600,
  windowMs = 5 * 60 * 1000,
): number {
  const b = buckets.get(userId);
  if (!b || now - b.start >= windowMs) {
    const take = Math.min(n, limit);
    buckets.set(userId, { start: now, count: take });
    return take;
  }
  const take = Math.max(0, Math.min(n, limit - b.count));
  b.count += take;
  return take;
}

/** Short "Browser · OS" label from a user-agent string ("" when unknown). */
export function deviceLabel(ua: string | null | undefined): string {
  if (!ua) return "";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  const os = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return [browser, os].filter(Boolean).join(" · ");
}
