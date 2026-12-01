/**
 * IRIS ask — PURE helpers: reading the question IntelligenceOS sends, the
 * deterministic (no-LLM) answer built from the brain, and the etiquette text.
 * The deterministic answer never invents a number: every figure in it is a
 * count already in the brain snapshot.
 */
import type { Observation } from "./brain-core";

export const QUESTION_MAX = 2000;

/** The question, from whichever field the caller used (IntelligenceOS planners differ). */
export function questionFrom(q: Record<string, unknown>): string {
  for (const k of ["question", "q", "query", "prompt", "message", "text", "ask"]) {
    const v = q[k];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, QUESTION_MAX);
  }
  return "";
}

/** A valid IANA zone, else Asia/Kolkata (etiquette A1). */
export function resolveTimeZone(tz: unknown): string {
  const s = typeof tz === "string" ? tz.trim() : "";
  if (!s) return "Asia/Kolkata";
  try {
    new Intl.DateTimeFormat("en", { timeZone: s });
    return s;
  } catch {
    return "Asia/Kolkata";
  }
}

const AREA_WORDS: Array<[string, RegExp]> = [
  ["work.read", /\b(task|tasks|work|blocked|deadline|deadlines|to-?do)\b/i],
  ["issues.read", /\b(issue|issues|bug|bugs|technical|severity|critical)\b/i],
  ["operations.read", /\b(server|servers|site|sites|down|uptime|ssl|certificate|outage|monitor|hosting)\b/i],
  ["seo.read", /\b(seo|traffic|clicks?|impressions?|search|ranking|rankings|analytics|ga4|views?|users?|visitors?|drop|dropped)\b/i],
  ["reports.read", /\b(report|reports|weekly|monthly)\b/i],
  ["invoices.read", /\b(invoice|invoices|bill|bills|payment|payments|outstanding|vendor|supplier|finance)\b/i],
];

/** Which brain areas a question is about (empty = general). */
export function areasForQuestion(question: string): string[] {
  const areas = AREA_WORDS.filter(([, re]) => re.test(question)).map(([a]) => a);
  // "overdue" / "due" alone means tasks, unless the question is about invoices.
  if (/\b(overdue|due)\b/i.test(question) && !areas.includes("invoices.read") && !areas.includes("work.read")) areas.unshift("work.read");
  return areas;
}

export interface BriefInput {
  question: string;
  builtAt: string;
  areas: string[];
  observations: Observation[];
  gaps: Array<{ area: string; error: string }>;
}

const AREA_LABEL: Record<string, string> = {
  "work.read": "tasks",
  "issues.read": "technical issues",
  "operations.read": "servers and SSL",
  "seo.read": "SEO and analytics",
  "reports.read": "reports",
  "invoices.read": "invoices",
};

/** The deterministic answer from the brain (used when no LLM is configured, or it failed). */
export function briefAnswer(input: BriefInput): string {
  const asked = areasForQuestion(input.question);
  const relevant = asked.length ? asked.filter((a) => input.areas.includes(a)) : input.areas;
  const notReadable = asked.filter((a) => !input.areas.includes(a));
  const obs = input.observations.filter((o) => relevant.includes(o.area));
  const lines: string[] = [];
  const when = input.builtAt.replace("T", " ").slice(0, 16) + " UTC";
  if (notReadable.length) {
    lines.push(`This connection can't read ${notReadable.map((a) => AREA_LABEL[a] ?? a).join(" or ")}, so I can't answer that part.`);
  }
  if (obs.length) {
    lines.push(`What needs attention${asked.length ? ` in ${relevant.map((a) => AREA_LABEL[a] ?? a).join(", ")}` : ""} (snapshot of ${when}):`);
    for (const o of obs.slice(0, 8)) lines.push(`- [${o.severity}] ${o.title}. Next step: ${o.fix}`);
    if (obs.length > 8) lines.push(`- …and ${obs.length - 8} more.`);
  } else if (relevant.length) {
    lines.push(`Nothing needs attention in ${relevant.map((a) => AREA_LABEL[a] ?? a).join(", ")} as of the snapshot of ${when}.`);
  }
  const gaps = input.gaps.filter((g) => relevant.includes(g.area));
  if (gaps.length) lines.push(`Couldn't read: ${gaps.map((g) => `${AREA_LABEL[g.area] ?? g.area} (${g.error})`).join("; ")}.`);
  if (!lines.length) lines.push("I have no readable areas for this connection.");
  return lines.join("\n");
}

/** Etiquette rules (AGENT_ETIQUETTE_AND_MEMORY.md A2), adapted for agent-to-agent answers. */
export const ETIQUETTE_RULES = [
  "Professional, warm, concise. No pet names or slang; minimal emoji.",
  "Reply in the language the question used.",
  "Indian formats: ₹ with Indian grouping (1,25,000), lakh / crore for large amounts, dates as 27 Nov 2026, times as 3:30 PM IST (or the named zone).",
  "Never invent numbers, names or policy. If something is unknown or not permitted, say so plainly and say which Web Insight screen shows it.",
  "Respect permissions and privacy: never put personal contact details (emails, phone numbers, IDs) in an answer to another agent.",
  "You are read-only here: you cannot change anything. If a change is needed, say what a person should do and on which screen.",
  "When you make a mistake, acknowledge it briefly and correct it.",
  "Sunday is the weekly off; mention it when a date falls on a Sunday.",
  "End with one useful next step when there is an obvious one; don't pad.",
  "Never claim to be human. If asked what your name means: Insight, Reporting & Intelligence Scout.",
];
