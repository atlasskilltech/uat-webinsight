import "server-only";
import { execute, query, queryOne } from "@/lib/db";
import { createId } from "@/lib/id";
import type { SafeUser } from "@/lib/auth/types";
import type { AgentUser } from "@/lib/agent-api/common";
import { runAsUser } from "@/lib/auth/acting-user";
import { record } from "@/lib/iris/activity";
import { escapeHtml, isEmailConfigured, sendEmail } from "@/lib/email";
import { nextRunAfter, describeSchedule, parseWatcherReply, normalizeSchedule, type Schedule } from "./schedule";
import { type MissionInput, type MissionKind, MISSIONS_PER_USER } from "./mission-core";
import { ruleFor } from "./modes";
import { refreshIrisSettings } from "./settings-store";

/**
 * ATLAS Agent Standard §8 — IRIS missions and watchers (`IrisMission`).
 *
 * A mission is a prompt IRIS runs for its owner on an IST schedule, through
 * the same agent loop in READ-ONLY mission mode (no proposals, no navigation,
 * no memory writes) and AS the owner (runAsUser → the same access gates as
 * their own click). A watcher only delivers when its reply starts "ALERT:".
 * Delivery: an in-app notification (`IrisNotification`) and, when email is
 * configured and the owner asked for it, an email.
 *
 * The claim lock: a due run is claimed by ONE conditional UPDATE that moves
 * `nextRunAt` to the next slot (strictly after now — a missed run is skipped,
 * never replayed) and sets `claimedUntil`; two processes cannot both win it.
 */

const CLAIM_MS = 10 * 60_000;
const DUE_BATCH = 5;

export interface MissionView {
  id: string;
  name: string;
  prompt: string;
  kind: MissionKind;
  schedule: Schedule;
  scheduleText: string;
  enabled: boolean;
  emailMe: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastResult: string | null;
  runCount: number;
}

interface Row {
  id: string;
  ownerEmail: string;
  name: string;
  prompt: string;
  kind: string;
  scheduleJson: string;
  enabled: boolean | number;
  emailMe: boolean | number;
  nextRunAt: Date | string | null;
  claimedUntil: Date | string | null;
  lastRunAt: Date | string | null;
  lastStatus: string | null;
  lastResult: string | null;
  runCount: number;
}

const iso = (v: Date | string | null) => (v ? (v instanceof Date ? v : new Date(v)).toISOString() : null);

function parseSchedule(json: string): Schedule {
  try {
    return normalizeSchedule(JSON.parse(json));
  } catch {
    return normalizeSchedule(null);
  }
}

function toView(r: Row): MissionView {
  const schedule = parseSchedule(r.scheduleJson);
  return {
    id: r.id,
    name: r.name,
    prompt: r.prompt,
    kind: r.kind === "watcher" ? "watcher" : "mission",
    schedule,
    scheduleText: describeSchedule(schedule),
    enabled: !!r.enabled,
    emailMe: !!r.emailMe,
    nextRunAt: iso(r.nextRunAt),
    lastRunAt: iso(r.lastRunAt),
    lastStatus: r.lastStatus,
    lastResult: r.lastResult,
    runCount: Number(r.runCount ?? 0),
  };
}

export async function listMissions(ownerEmail: string): Promise<MissionView[]> {
  const rows = await query<Row>("SELECT * FROM `IrisMission` WHERE LOWER(`ownerEmail`) = LOWER(?) ORDER BY `createdAt` ASC LIMIT 100", [ownerEmail]);
  return rows.map(toView);
}

export async function createMission(ownerEmail: string, input: MissionInput, now = new Date()): Promise<MissionView> {
  const n = await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM `IrisMission` WHERE LOWER(`ownerEmail`) = LOWER(?)", [ownerEmail]);
  if (Number(n?.n ?? 0) >= MISSIONS_PER_USER) throw new Error(`You can have up to ${MISSIONS_PER_USER} missions. Delete one first.`);
  const id = createId();
  const next = input.enabled ? nextRunAfter(input.schedule, now) : null;
  await execute(
    "INSERT INTO `IrisMission` (`id`, `ownerEmail`, `name`, `prompt`, `kind`, `scheduleJson`, `enabled`, `emailMe`, `nextRunAt`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [id, ownerEmail.toLowerCase(), input.name, input.prompt, input.kind, JSON.stringify(input.schedule), input.enabled, input.emailMe, next],
  );
  const row = await queryOne<Row>("SELECT * FROM `IrisMission` WHERE `id` = ? LIMIT 1", [id]);
  return toView(row!);
}

/** Edit / pause / resume — only the owner's own mission. Recomputes the next run from now. */
export async function updateMission(ownerEmail: string, id: string, input: MissionInput, now = new Date()): Promise<MissionView | null> {
  const next = input.enabled ? nextRunAfter(input.schedule, now) : null;
  const res = await execute(
    "UPDATE `IrisMission` SET `name` = ?, `prompt` = ?, `kind` = ?, `scheduleJson` = ?, `enabled` = ?, `emailMe` = ?, `nextRunAt` = ? WHERE `id` = ? AND LOWER(`ownerEmail`) = LOWER(?)",
    [input.name, input.prompt, input.kind, JSON.stringify(input.schedule), input.enabled, input.emailMe, next, id, ownerEmail],
  );
  if (res.affectedRows !== 1) return null;
  const row = await queryOne<Row>("SELECT * FROM `IrisMission` WHERE `id` = ? LIMIT 1", [id]);
  return row ? toView(row) : null;
}

export async function setMissionEnabled(ownerEmail: string, id: string, enabled: boolean, now = new Date()): Promise<boolean> {
  const row = await queryOne<Row>("SELECT * FROM `IrisMission` WHERE `id` = ? AND LOWER(`ownerEmail`) = LOWER(?) LIMIT 1", [id, ownerEmail]);
  if (!row) return false;
  const next = enabled ? nextRunAfter(parseSchedule(row.scheduleJson), now) : null;
  const res = await execute("UPDATE `IrisMission` SET `enabled` = ?, `nextRunAt` = ? WHERE `id` = ?", [enabled, next, id]);
  return res.affectedRows === 1;
}

export async function deleteMission(ownerEmail: string, id: string): Promise<boolean> {
  const res = await execute("DELETE FROM `IrisMission` WHERE `id` = ? AND LOWER(`ownerEmail`) = LOWER(?)", [id, ownerEmail]);
  return res.affectedRows === 1;
}

async function ownerUser(email: string): Promise<SafeUser | null> {
  const u = await queryOne<{ id: string; email: string; name: string | null; role: string; accessScope: string; createdAt: unknown }>(
    "SELECT `id`, `email`, `name`, `role`, `accessScope`, `createdAt` FROM `User` WHERE LOWER(`email`) = LOWER(?) AND `status` = 'active' LIMIT 1",
    [email],
  );
  if (!u) return null;
  return {
    id: u.id,
    name: u.name ?? u.email,
    email: u.email,
    role: u.role === "admin" ? "admin" : "user",
    status: "active",
    accessScope: u.accessScope === "invoice_only" ? "invoice_only" : "full",
    lastLoginAt: null,
    createdAt: u.createdAt ? new Date(u.createdAt as string) : new Date(0),
  };
}

async function deliver(owner: SafeUser, m: Row, title: string, body: string): Promise<void> {
  await execute("INSERT INTO `IrisNotification` (`id`, `userEmail`, `title`, `body`, `missionId`) VALUES (?, ?, ?, ?, ?)", [
    createId(),
    owner.email.toLowerCase(),
    title.slice(0, 200),
    body.slice(0, 20_000),
    m.id,
  ]).catch(() => {});
  if (m.emailMe && isEmailConfigured()) {
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111"><p style="color:#555">IRIS · ${escapeHtml(describeSchedule(parseSchedule(m.scheduleJson)))}</p><h2 style="font-size:16px">${escapeHtml(title)}</h2><div style="white-space:pre-wrap;line-height:1.5">${escapeHtml(body)}</div><p style="color:#888;font-size:12px">Read-only mission run by IRIS for you in Atlas Web Insight. Manage it from IRIS → Missions.</p></div>`;
    await sendEmail({ to: [owner.email], subject: title, html, text: body }).catch(() => {});
  }
}

/** Run one CLAIMED mission. Never throws. */
async function executeMission(m: Row, now: Date): Promise<{ status: string }> {
  const ref = `mission:${m.id}:${now.getTime()}`;
  const finish = async (status: string, result: string) => {
    await execute(
      "UPDATE `IrisMission` SET `lastRunAt` = ?, `lastStatus` = ?, `lastResult` = ?, `runCount` = `runCount` + 1, `claimedUntil` = NULL WHERE `id` = ?",
      [now, status, result.slice(0, 20_000), m.id],
    ).catch(() => {});
    return { status };
  };
  try {
    const owner = await ownerUser(m.ownerEmail);
    if (!owner) {
      await execute("UPDATE `IrisMission` SET `enabled` = false, `nextRunAt` = NULL WHERE `id` = ?", [m.id]).catch(() => {});
      return finish("failed", "The owner's account is inactive, so this mission was paused.");
    }
    const au: AgentUser = { email: owner.email, name: owner.name, role: owner.role, accessScope: owner.accessScope };
    if (!ruleFor(au).enabled) return finish("failed", "IRIS is switched off for the owner's role.");
    record({ kind: "mission", state: "started", ref, title: `IRIS started a ${m.kind}`, actorEmail: owner.email, actorRole: owner.role === "admin" ? "an admin" : "a team member" });
    const { runWebAgent } = await import("./orchestrator");
    const r = await runAsUser(owner, () =>
      runWebAgent({ user: au, history: [], message: m.prompt, purpose: "mission", watcher: m.kind === "watcher", source: "app", now }),
    );
    if (!r.ok) {
      record({ kind: "mission", state: "failed", ref, title: `IRIS ${m.kind} failed`, actorEmail: owner.email });
      return finish("failed", r.error || r.assistantText || "The run failed.");
    }
    if (m.kind === "watcher") {
      const w = parseWatcherReply(r.assistantText);
      if (!w.alert) {
        record({ kind: "mission", state: "done", ref, title: "IRIS watcher checked: nothing needs attention", actorEmail: owner.email });
        return finish("quiet", w.body || "Nothing needs attention.");
      }
      await deliver(owner, m, `IRIS alert: ${m.name}`, w.body || r.assistantText);
      record({ kind: "alert", state: "done", ref, title: "IRIS watcher raised an alert", actorEmail: owner.email });
      return finish("alert", w.body || r.assistantText);
    }
    await deliver(owner, m, `IRIS: ${m.name}`, r.assistantText);
    record({ kind: "mission", state: "done", ref, title: "IRIS mission delivered", actorEmail: owner.email });
    return finish("ok", r.assistantText);
  } catch (e) {
    return finish("failed", e instanceof Error ? e.message : "The run failed.");
  }
}

/** Claim one due run (the lock). true = this process won it. */
async function claim(m: Row, now: Date): Promise<boolean> {
  const next = nextRunAfter(parseSchedule(m.scheduleJson), now);
  const res = await execute(
    "UPDATE `IrisMission` SET `nextRunAt` = ?, `claimedUntil` = ? WHERE `id` = ? AND `enabled` = true AND `nextRunAt` IS NOT NULL AND `nextRunAt` <= ? AND (`claimedUntil` IS NULL OR `claimedUntil` < ?)",
    [next, new Date(now.getTime() + CLAIM_MS), m.id, now, now],
  );
  return res.affectedRows === 1;
}

/** The scheduler tick: run every due mission this process can claim. */
export async function runDueMissions(now = new Date()): Promise<{ ran: number }> {
  await refreshIrisSettings();
  const due = await query<Row>(
    "SELECT * FROM `IrisMission` WHERE `enabled` = true AND `nextRunAt` IS NOT NULL AND `nextRunAt` <= ? AND (`claimedUntil` IS NULL OR `claimedUntil` < ?) ORDER BY `nextRunAt` ASC LIMIT ?",
    [now, now, DUE_BATCH],
  );
  let ran = 0;
  for (const m of due) {
    if (!(await claim(m, now))) continue; // another process won it
    await executeMission(m, now);
    ran++;
  }
  return { ran };
}

/** "Run now" from the panel: the owner's own mission, once, outside the schedule (same claim lock). */
export async function runMissionNow(ownerEmail: string, id: string, now = new Date()): Promise<{ ok: boolean; status?: string; result?: string; message?: string }> {
  await refreshIrisSettings();
  const res = await execute(
    "UPDATE `IrisMission` SET `claimedUntil` = ? WHERE `id` = ? AND LOWER(`ownerEmail`) = LOWER(?) AND (`claimedUntil` IS NULL OR `claimedUntil` < ?)",
    [new Date(now.getTime() + CLAIM_MS), id, ownerEmail, now],
  );
  if (res.affectedRows !== 1) return { ok: false, message: "That mission is not yours, or it is running right now." };
  const m = await queryOne<Row>("SELECT * FROM `IrisMission` WHERE `id` = ? LIMIT 1", [id]);
  if (!m) return { ok: false, message: "Mission not found." };
  const r = await executeMission(m, now);
  const after = await queryOne<Row>("SELECT * FROM `IrisMission` WHERE `id` = ? LIMIT 1", [id]);
  return { ok: r.status !== "failed", status: r.status, result: after?.lastResult ?? undefined };
}

// ─── Notifications ──────────────────────────────────────────────

export interface NotificationView {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
}

export async function listNotifications(userEmail: string, limit = 20): Promise<{ items: NotificationView[]; unread: number }> {
  const rows = await query<{ id: string; title: string; body: string; createdAt: Date | string; readAt: Date | string | null }>(
    "SELECT `id`, `title`, `body`, `createdAt`, `readAt` FROM `IrisNotification` WHERE `userEmail` = LOWER(?) ORDER BY `createdAt` DESC LIMIT ?",
    [userEmail, Math.min(100, Math.max(1, limit))],
  );
  const unread = await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM `IrisNotification` WHERE `userEmail` = LOWER(?) AND `readAt` IS NULL", [userEmail]);
  return {
    items: rows.map((r) => ({ id: r.id, title: r.title, body: r.body, createdAt: iso(r.createdAt)!, read: !!r.readAt })),
    unread: Number(unread?.n ?? 0),
  };
}

export async function markNotificationsRead(userEmail: string): Promise<void> {
  await execute("UPDATE `IrisNotification` SET `readAt` = NOW(3) WHERE `userEmail` = LOWER(?) AND `readAt` IS NULL", [userEmail]);
}
