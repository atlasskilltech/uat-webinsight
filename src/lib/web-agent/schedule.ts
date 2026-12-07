/**
 * ATLAS Agent Standard §8 — mission schedules, read in IST (Asia/Kolkata, a
 * fixed +05:30 with no DST). Pure: the next run is computed from `now`, and is
 * ALWAYS strictly after `now` — so a run missed while the server was down is
 * skipped, never replayed (the next due time is simply the next slot).
 * Model: AILA `src/utils/agentSchedule.js`.
 */

export type ScheduleKind = "hourly" | "daily" | "weekdays" | "weekly" | "monthly";
export const SCHEDULE_KINDS: readonly ScheduleKind[] = ["hourly", "daily", "weekdays", "weekly", "monthly"];

export interface Schedule {
  kind: ScheduleKind;
  /** IST hour 0–23 (ignored for hourly). */
  hour: number;
  /** Minute 0–59. */
  minute: number;
  /** 0 = Sunday … 6 = Saturday (weekly only). */
  weekday: number;
  /** 1–28 (monthly only; capped at 28 so every month has it). */
  dayOfMonth: number;
}

const IST_OFFSET_MS = 330 * 60_000;
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function intIn(v: unknown, lo: number, hi: number, d: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : d;
}

/** Normalise anything into a valid schedule (defaults: daily 09:00 IST). */
export function normalizeSchedule(raw: unknown): Schedule {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const kind = SCHEDULE_KINDS.includes(o.kind as ScheduleKind) ? (o.kind as ScheduleKind) : "daily";
  return {
    kind,
    hour: intIn(o.hour, 0, 23, 9),
    minute: intIn(o.minute, 0, 59, 0),
    weekday: intIn(o.weekday, 0, 6, 1),
    dayOfMonth: intIn(o.dayOfMonth, 1, 28, 1),
  };
}

/** IST wall-clock parts of an instant. */
function istParts(ms: number) {
  const d = new Date(ms + IST_OFFSET_MS);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), wd: d.getUTCDay() };
}

/** UTC instant of an IST wall-clock time (handles day/month overflow). */
function fromIst(y: number, mo: number, day: number, h: number, mi: number): number {
  return Date.UTC(y, mo, day, h, mi) - IST_OFFSET_MS;
}

/** The next run strictly after `now`. */
export function nextRunAfter(raw: unknown, now: Date = new Date()): Date {
  const s = normalizeSchedule(raw);
  const t = now.getTime();
  if (s.kind === "hourly") {
    // :minute past every hour (IST and UTC share minutes; offset is :30, so compute in IST).
    const p = new Date(t + IST_OFFSET_MS);
    let cand = Date.UTC(p.getUTCFullYear(), p.getUTCMonth(), p.getUTCDate(), p.getUTCHours(), s.minute) - IST_OFFSET_MS;
    if (cand <= t) cand += 3600_000;
    return new Date(cand);
  }
  const p = istParts(t);
  for (let i = 0; i <= 62; i++) {
    const cand = fromIst(p.y, p.mo, p.day + i, s.hour, s.minute);
    if (cand <= t) continue;
    const cp = istParts(cand);
    if (s.kind === "daily") return new Date(cand);
    if (s.kind === "weekdays" && cp.wd >= 1 && cp.wd <= 5) return new Date(cand);
    if (s.kind === "weekly" && cp.wd === s.weekday) return new Date(cand);
    if (s.kind === "monthly" && cp.day === s.dayOfMonth) return new Date(cand);
  }
  return new Date(t + 24 * 3600_000); // unreachable in practice
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Plain-language description, e.g. "Weekdays at 09:00 IST". */
export function describeSchedule(raw: unknown): string {
  const s = normalizeSchedule(raw);
  const at = `${pad(s.hour)}:${pad(s.minute)} IST`;
  switch (s.kind) {
    case "hourly":
      return `Every hour at :${pad(s.minute)}`;
    case "daily":
      return `Daily at ${at}`;
    case "weekdays":
      return `Weekdays (Mon–Fri) at ${at}`;
    case "weekly":
      return `Every ${WEEKDAY_NAMES[s.weekday]} at ${at}`;
    case "monthly":
      return `Monthly on day ${s.dayOfMonth} at ${at}`;
  }
}

/**
 * A watcher's reply starts with ALERT: when something needs attention, or
 * QUIET when it does not. Anything else is treated as an alert (fail loud —
 * a watcher that said something unexpected is worth showing).
 */
export function parseWatcherReply(text: string): { alert: boolean; body: string } {
  const t = String(text ?? "").trim();
  if (/^quiet\b/i.test(t)) return { alert: false, body: t.replace(/^quiet\b[:.\s-]*/i, "").trim() };
  if (/^alert\b/i.test(t)) return { alert: true, body: t.replace(/^alert\b[:.\s-]*/i, "").trim() };
  return { alert: true, body: t };
}
