/**
 * ATLAS Agent Standard §8 — mission / watcher input rules (pure). A mission is
 * a prompt IRIS runs on a schedule for its owner, READ-ONLY; a watcher is a
 * mission that only notifies when something needs attention.
 */
import { type Schedule, normalizeSchedule } from "./schedule";

export type MissionKind = "mission" | "watcher";
export const MISSIONS_PER_USER = 20;
export const MISSION_PROMPT_MAX = 2000;

export interface MissionInput {
  name: string;
  prompt: string;
  kind: MissionKind;
  schedule: Schedule;
  emailMe: boolean;
  enabled: boolean;
}

export function normalizeMissionInput(raw: unknown): { ok: true; value: MissionInput } | { ok: false; error: string } {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const prompt = String(o.prompt ?? "").trim();
  if (!prompt) return { ok: false, error: "Say what IRIS should do on each run." };
  if (prompt.length > MISSION_PROMPT_MAX) return { ok: false, error: `Keep the prompt under ${MISSION_PROMPT_MAX} characters.` };
  const name = (String(o.name ?? "").trim() || prompt.slice(0, 60)).slice(0, 120);
  return {
    ok: true,
    value: {
      name,
      prompt,
      kind: o.kind === "watcher" ? "watcher" : "mission",
      schedule: normalizeSchedule(o.schedule),
      emailMe: o.emailMe !== false,
      enabled: o.enabled !== false,
    },
  };
}

/** Mission templates offered in the panel (one click to start from). */
export const MISSION_TEMPLATES: ReadonlyArray<{ name: string; prompt: string; kind: MissionKind; schedule: Partial<Schedule> }> = [
  { name: "Morning briefing", prompt: "Give me a short briefing: my open and overdue tasks, new technical SEO issues, and anything unusual in SEO traffic since yesterday.", kind: "mission", schedule: { kind: "weekdays", hour: 9, minute: 0 } },
  { name: "Site-down watcher", prompt: "Check the server inventory and domain monitor. Alert only if any site is down or its SSL certificate expires within 14 days.", kind: "watcher", schedule: { kind: "hourly", minute: 5 } },
  { name: "Overdue invoices watcher", prompt: "Check invoices. Alert only if any invoice is overdue or needs review.", kind: "watcher", schedule: { kind: "daily", hour: 10, minute: 0 } },
  { name: "Weekly SEO summary", prompt: "Summarise this week's SEO performance: clicks, impressions, top movers and the biggest open issues, with one recommendation.", kind: "mission", schedule: { kind: "weekly", weekday: 1, hour: 9, minute: 30 } },
];
