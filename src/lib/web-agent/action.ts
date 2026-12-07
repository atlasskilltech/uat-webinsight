"use server";

// A "use server" file may export ONLY async functions.
import { requireUser, isAuthError } from "@/lib/auth/guard";
import { runWebAgent, executeConfirmedAction, type WebAgentResult, type WebAgentHistoryMsg } from "./orchestrator";
import type { AgentUser } from "@/lib/agent-api/common";
import { record } from "@/lib/iris/activity";
import { normalizeMode, ruleFor, effectiveMode } from "./modes";
import { cancelAction, consumeQuestion } from "./ledger";
import { refreshIrisSettings, fullAccessOn } from "./settings-store";
import { cleanFiles, cleanImages } from "./files-core";
import type { MissionView, NotificationView } from "./missions";

function agentUserFrom(u: { email: string; name: string; role: string; accessScope: string }): AgentUser {
  return {
    email: u.email,
    name: u.name,
    role: u.role === "admin" ? "admin" : "user",
    accessScope: u.accessScope === "invoice_only" ? "invoice_only" : "full",
  };
}

/**
 * One turn of IRIS. Any active user may use it, within their role's access
 * policy (enabled + daily question limit, enforced here on the server). The
 * tools they get are scoped to their access and to the EFFECTIVE mode — the
 * server decides it, so a read-only role stays in Chat whatever the switch says.
 * Stateless: the widget passes the recent conversation back as `history`.
 */
export async function sendWebAgentMessage(input: {
  history: WebAgentHistoryMsg[];
  message: string;
  mode?: string;
  tz?: string;
  /** True when the question was spoken (ledger metadata; read-back is spoken). */
  voice?: boolean;
  /** Attachments read in the browser: text only, plus small images. */
  files?: Array<{ name: string; kind: string; text: string }>;
  images?: Array<{ name: string; dataUrl: string }>;
}): Promise<WebAgentResult> {
  try {
    const u = await requireUser();
    await refreshIrisSettings();
    const user = agentUserFrom(u);
    const text = (input.message ?? "").trim();
    if (!text) return { ok: false, error: "Empty message.", assistantText: "" };
    const rule = ruleFor(user);
    if (!rule.enabled) {
      const msg = "IRIS is switched off for your role. Ask an admin to enable it.";
      return { ok: false, error: msg, assistantText: msg, mode: "chat" };
    }
    const usage = await consumeQuestion(user.email, rule.dailyQuestions);
    if (!usage.ok) {
      const msg = `You've reached today's limit of ${rule.dailyQuestions} questions to IRIS. It resets at midnight UTC.`;
      return { ok: false, error: msg, assistantText: msg, mode: effectiveMode(input.mode, user) };
    }
    const history = Array.isArray(input.history) ? input.history.slice(-10) : [];
    const started = Date.now();
    const result = await runWebAgent({
      user,
      history,
      message: text.slice(0, 4000),
      mode: normalizeMode(input.mode),
      tz: typeof input.tz === "string" ? input.tz : null,
      source: input.voice ? "voice" : "app",
      files: cleanFiles(input.files),
      images: process.env.IRIS_VISION === "0" ? [] : cleanImages(input.images),
      // Full access never applies to a voice turn (SVAP §8 read-back always).
      autoRun: fullAccessOn() && !input.voice,
    });
    // IRIS activity feed (no question text, only the asker's role).
    record({
      kind: "ask",
      state: result.ok ? "done" : "failed",
      title: result.ok ? (result.confirm ? "IRIS prepared an action for confirmation" : "IRIS answered a question in Web Insight") : "IRIS could not answer a question",
      durationMs: Date.now() - started,
      actorRole: user.role === "admin" ? "an admin" : "a team member",
      actorEmail: user.email,
    });
    return result;
  } catch (e) {
    const msg = isAuthError(e) ? e.message : e instanceof Error ? e.message : "Failed.";
    return { ok: false, error: msg, assistantText: "" };
  }
}

/**
 * Standard §4 / SVAP §8: run a proposal the user explicitly confirmed (button
 * or spoken "yes"). Only the ledger id travels from the client; the server
 * claims the row and runs the STORED tool + args for this user.
 */
export async function confirmWebAgentAction(input: { id: string }): Promise<WebAgentResult> {
  try {
    const u = await requireUser();
    const id = String(input?.id ?? "").trim();
    if (!id) return { ok: false, error: "No action to confirm.", assistantText: "" };
    await refreshIrisSettings();
    return await executeConfirmedAction({ user: agentUserFrom(u), id });
  } catch (e) {
    const msg = isAuthError(e) ? e.message : e instanceof Error ? e.message : "Failed.";
    return { ok: false, error: msg, assistantText: "" };
  }
}

/** Cancel a waiting proposal (only the requester's own). */
export async function cancelWebAgentAction(input: { id: string }): Promise<{ ok: boolean }> {
  try {
    const u = await requireUser();
    const id = String(input?.id ?? "").trim();
    if (!id) return { ok: false };
    return { ok: await cancelAction(id, u.email) };
  } catch {
    return { ok: false };
  }
}

/**
 * Standard §6 "What I noticed": the top observations from IRIS's brain for this
 * user (their scope), for the widget's opening screen. Never throws.
 */
export async function irisNoticed(): Promise<Array<{ title: string; severity: string; question: string }>> {
  try {
    const u = await requireUser();
    const user = agentUserFrom(u);
    const { getBrain } = await import("@/lib/iris/brain");
    const { SCOPE_IDS } = await import("@/lib/agent-api/scopes");
    const b = await getBrain({ scopes: SCOPE_IDS, user: user.accessScope === "full" ? null : user });
    return b.observations.slice(0, 3).map((o) => ({ title: o.title, severity: o.severity, question: o.question }));
  } catch {
    return [];
  }
}

// ─── Memory panel (Standard §6) ───────────────────────────────────

export interface MemoryView {
  ok: boolean;
  isAdmin: boolean;
  org: Array<{ id: string; text: string; createdBy: string; createdAt: string }>;
  personal: Array<{ id: string; text: string; createdAt: string }>;
  error?: string;
}

export async function irisMemoryList(): Promise<MemoryView> {
  try {
    const u = await requireUser();
    const { listMemory } = await import("./memory");
    const m = await listMemory(u.email);
    return {
      ok: true,
      isAdmin: u.role === "admin" && u.accessScope === "full",
      org: m.org.map((x) => ({ id: x.id, text: x.text, createdBy: x.createdBy, createdAt: x.createdAt })),
      personal: m.personal.map((x) => ({ id: x.id, text: x.text, createdAt: x.createdAt })),
    };
  } catch (e) {
    return { ok: false, isAdmin: false, org: [], personal: [], error: e instanceof Error ? e.message : "Failed." };
  }
}

export async function irisMemoryAdd(input: { text: string; scope: "me" | "org" }): Promise<{ ok: boolean; message: string }> {
  try {
    const u = await requireUser();
    const { rememberItem } = await import("./memory");
    return await rememberItem({ scope: input?.scope === "org" ? "org" : "me", text: String(input?.text ?? ""), userEmail: u.email, isAdmin: u.role === "admin" && u.accessScope === "full" });
  } catch (e) {
    return { ok: false, message: isAuthError(e) ? e.message : "The memory store is unavailable (an admin needs to run npm run db:init)." };
  }
}

export async function irisMemoryForget(input: { id: string }): Promise<{ ok: boolean; message: string }> {
  try {
    const u = await requireUser();
    const { forgetItem } = await import("./memory");
    return await forgetItem({ id: String(input?.id ?? ""), userEmail: u.email, isAdmin: u.role === "admin" && u.accessScope === "full" });
  } catch (e) {
    return { ok: false, message: isAuthError(e) ? e.message : "The memory store is unavailable." };
  }
}

// ─── Missions & watchers (Standard §8) ────────────────────────────


export async function irisMissionList(): Promise<{ ok: boolean; missions: MissionView[]; error?: string }> {
  try {
    const u = await requireUser();
    const { listMissions } = await import("./missions");
    return { ok: true, missions: await listMissions(u.email) };
  } catch (e) {
    return { ok: false, missions: [], error: isAuthError(e) ? e.message : "The missions store is unavailable (an admin needs to run npm run db:init)." };
  }
}

/** Create (no id) or edit (id) the caller's own mission. */
export async function irisMissionSave(input: { id?: string; mission: unknown }): Promise<{ ok: boolean; mission?: MissionView; error?: string }> {
  try {
    const u = await requireUser();
    await refreshIrisSettings();
    if (!ruleFor(agentUserFrom(u)).enabled) return { ok: false, error: "IRIS is switched off for your role." };
    const { normalizeMissionInput } = await import("./mission-core");
    const v = normalizeMissionInput(input?.mission);
    if (!v.ok) return { ok: false, error: v.error };
    const { createMission, updateMission } = await import("./missions");
    const id = String(input?.id ?? "").trim();
    const mission = id ? await updateMission(u.email, id, v.value) : await createMission(u.email, v.value);
    if (!mission) return { ok: false, error: "Mission not found." };
    return { ok: true, mission };
  } catch (e) {
    return { ok: false, error: isAuthError(e) ? e.message : e instanceof Error ? e.message : "Failed." };
  }
}

export async function irisMissionToggle(input: { id: string; enabled: boolean }): Promise<{ ok: boolean }> {
  try {
    const u = await requireUser();
    const { setMissionEnabled } = await import("./missions");
    return { ok: await setMissionEnabled(u.email, String(input?.id ?? ""), input?.enabled === true) };
  } catch {
    return { ok: false };
  }
}

export async function irisMissionDelete(input: { id: string }): Promise<{ ok: boolean }> {
  try {
    const u = await requireUser();
    const { deleteMission } = await import("./missions");
    return { ok: await deleteMission(u.email, String(input?.id ?? "")) };
  } catch {
    return { ok: false };
  }
}

export async function irisMissionRunNow(input: { id: string }): Promise<{ ok: boolean; status?: string; result?: string; message?: string }> {
  try {
    const u = await requireUser();
    const { runMissionNow } = await import("./missions");
    return await runMissionNow(u.email, String(input?.id ?? ""));
  } catch (e) {
    return { ok: false, message: isAuthError(e) ? e.message : "The missions store is unavailable." };
  }
}

export async function irisNotificationList(): Promise<{ items: NotificationView[]; unread: number }> {
  try {
    const u = await requireUser();
    const { listNotifications } = await import("./missions");
    return await listNotifications(u.email);
  } catch {
    return { items: [], unread: 0 };
  }
}

export async function irisNotificationsRead(): Promise<{ ok: boolean }> {
  try {
    const u = await requireUser();
    const { markNotificationsRead } = await import("./missions");
    await markNotificationsRead(u.email);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
