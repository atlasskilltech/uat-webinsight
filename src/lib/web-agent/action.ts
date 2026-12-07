"use server";

// A "use server" file may export ONLY async functions.
import { requireUser, isAuthError } from "@/lib/auth/guard";
import { runWebAgent, executeConfirmedAction, type WebAgentResult, type WebAgentHistoryMsg } from "./orchestrator";
import type { AgentUser } from "@/lib/agent-api/common";
import { record } from "@/lib/iris/activity";
import { normalizeMode, ruleFor, effectiveMode } from "./modes";
import { cancelAction, consumeQuestion } from "./ledger";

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
}): Promise<WebAgentResult> {
  try {
    const u = await requireUser();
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
