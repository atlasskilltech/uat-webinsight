/**
 * Display formatting for the Invoice Agent. Money arrives as DECIMAL strings
 * (never JS floats) and is formatted for display only.
 */

const CURRENCY_SYMBOL: Record<string, string> = {
  INR: "₹",
  USD: "$",
  EUR: "€",
  GBP: "£",
};

export function fmtMoney(value: string | null | undefined, currency = "INR"): string {
  if (value == null || value === "") return "—";
  const sym = CURRENCY_SYMBOL[currency] ?? `${currency} `;
  const neg = value.startsWith("-");
  const [intPart, frac = "00"] = (neg ? value.slice(1) : value).split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${sym}${grouped}.${frac.padEnd(2, "0").slice(0, 2)}`;
}

/** Format a DATE/DATETIME value (string or Date) as e.g. "21 Nov 2026". */
export function fmtDate(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** YYYY-MM-DD for a Date (UTC), for <input type="date"> and DATE columns. */
export function toDateInput(value: string | Date | null | undefined): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

/** Current Indian financial year label, e.g. "2026-2027" (Apr–Mar). */
export function currentFinancialYear(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth(); // 0=Jan
  const start = m >= 3 ? y : y - 1; // FY starts in April
  return `${start}-${start + 1}`;
}

const IST = "Asia/Kolkata";

/** Format an instant as an India-time date + time, e.g. { date: "16 Dec 2026", time: "3:45 pm IST" }. */
export function fmtDateTimeIST(value: string | Date | null | undefined): { date: string; time: string } | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const date = d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: IST });
  const time = d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: IST });
  return { date, time: `${time} IST` };
}

/**
 * Convert a "YYYY-MM-DD" calendar day in India time to the UTC instant at its
 * start (00:00 IST). `endOfDay` returns the start of the NEXT day instead, for
 * an exclusive upper bound. Returns undefined for invalid input.
 */
export function istDayToUtc(day: string | null | undefined, endOfDay = false): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
  if (!m) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (endOfDay ? 1 : 0)) - 330 * 60 * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
