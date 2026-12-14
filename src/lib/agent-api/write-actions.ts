import "server-only";
import { queryOne } from "@/lib/db";
import type { SafeUser } from "@/lib/auth/types";
import { runAsUser } from "@/lib/auth/acting-user";
import { ApiError, type AgentUser } from "./common";
import type { Action, ActionParam } from "./actions";
import { FULL_ACCESS_SCOPE, hasFullAccess } from "./scopes";
import { IRIS } from "@/lib/iris/persona";

/**
 * FULL-ACCESS (write) actions of the Agent API — offered only to a key that
 * holds the opt-in `actions.write` scope (Settings → Agent API → Full access).
 *
 * Nothing here is a new write path. Every change goes through IRIS's own
 * write tools (src/lib/web-agent/tools.ts → the app's server actions) and the
 * IRIS action ledger, run AS the named user (runAsUser):
 *
 *   1. the key must hold `actions.write`,
 *   2. the named user must be an active, full-access user whose role may make
 *      changes in IRIS (Settings → IRIS agent → policy; canUseAgentMode),
 *   3. the server action re-checks the user exactly as for their own click,
 *   4. each change is written to the ledger (`IrisAgentAction`, source "api")
 *      so it shows in IRIS activity like any other change.
 *
 * Kept OUT of `ACTIONS` on purpose: `ACTIONS` is also the catalogue of
 * in-app IRIS read tools, which must stay read-only.
 */

export const WRITE_SCOPE = FULL_ACCESS_SCOPE;
const MAX_TEXT = 4000;

/** Load the full session-shaped user (server actions need the id). Active users only. */
async function safeUserFor(au: AgentUser): Promise<SafeUser> {
  const row = await queryOne<{ id: string; email: string; name: string | null; role: string; status: string; accessScope: string; createdAt: unknown }>(
    "SELECT `id`, `email`, `name`, `role`, `status`, `accessScope`, `createdAt` FROM `User` WHERE LOWER(`email`) = LOWER(?) AND `status` = 'active' LIMIT 1",
    [au.email],
  );
  if (!row) throw new ApiError(403, `${au.email} is not an active Atlas Web Insight user.`);
  return {
    id: row.id,
    name: row.name ?? row.email,
    email: row.email,
    role: row.role === "admin" ? "admin" : "user",
    status: "active",
    accessScope: row.accessScope === "invoice_only" ? "invoice_only" : "full",
    lastLoginAt: null,
    createdAt: row.createdAt ? new Date(row.createdAt as string) : new Date(0),
  };
}

/** Whether this user's role may make changes through IRIS (live policy). */
async function mayChange(user: AgentUser): Promise<boolean> {
  const { canUseAgentMode } = await import("@/lib/web-agent/modes");
  return user.accessScope === "full" && canUseAgentMode(user);
}

function requireUser(user: AgentUser | null): AgentUser {
  if (!user) throw new ApiError(403, "A user must be named (X-IntelligenceOS-User) to make changes.");
  return user;
}

function text(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s.slice(0, MAX_TEXT) : undefined;
}

/**
 * Run one of IRIS's write tools as the user, through the ledger: propose →
 * claim → run → finish (executeConfirmedAction). Only the tool's declared
 * fields are passed on; the tool's server action validates them.
 */
async function runWriteTool(toolName: string, params: ActionParam[], input: Record<string, string>, user: AgentUser, origin: string | null | undefined) {
  if (!(await mayChange(user))) {
    throw new ApiError(403, `${user.email} may not make changes through ${IRIS.name} (Settings → IRIS agent → access policy).`);
  }
  const args: Record<string, string> = {};
  for (const p of params) {
    const v = text(input[p.name]);
    if (v !== undefined) args[p.name] = v;
    else if (p.required) throw new ApiError(400, `${p.name} is required`);
    if (v !== undefined && p.enum && !p.enum.includes(v)) throw new ApiError(400, `${p.name} must be one of: ${p.enum.join(", ")}`);
  }

  const [{ toolsFor }, { executeConfirmedAction }, { proposeAction }] = await Promise.all([
    import("@/lib/web-agent/tools"),
    import("@/lib/web-agent/orchestrator"),
    import("@/lib/web-agent/ledger"),
  ]);
  const tool = toolsFor(user, { mode: "agent" }).find((t) => t.name === toolName && t.consequential);
  if (!tool) throw new ApiError(403, `${user.email} may not make this change.`);

  const safe = await safeUserFor(user);
  const summary = tool.readback ? tool.readback(args) : `Perform ${tool.name}.`;
  return runAsUser(safe, async () => {
    let id: string;
    try {
      id = (await proposeAction({ requesterEmail: user.email, tool: tool.name, args, summary, source: "api" })).id;
    } catch {
      throw new ApiError(503, "The IRIS action ledger is unavailable (an admin needs to run npm run db:init). Nothing was changed.");
    }
    const r = await executeConfirmedAction({ user, id });
    if (!r.ok) throw new ApiError(422, r.assistantText || "That change did not go through.");
    return {
      ok: true,
      done: true,
      summary,
      message: r.assistantText,
      actionId: id,
      openPage: r.navigate ? `${origin ?? ""}${r.navigate.path}` : null,
    };
  });
}

// ─── Param definitions (mirror IRIS's write tools) ──────────────────
const PRIORITY = ["low", "medium", "high", "urgent"];
const SEVERITY = ["low", "medium", "high", "critical"];

const TASK_PARAMS: ActionParam[] = [
  { name: "title", in: "query", type: "string", required: true, description: "Short task title." },
  { name: "description", in: "query", type: "string", description: "Details (optional)." },
  { name: "category", in: "query", type: "string", description: "e.g. seo, content, technical, other." },
  { name: "priority", in: "query", type: "string", enum: PRIORITY },
  { name: "dueDate", in: "query", type: "string", description: "Due date, YYYY-MM-DD (optional)." },
];
const WORK_LOG_PARAMS: ActionParam[] = [
  { name: "summary", in: "query", type: "string", required: true, description: "What was done." },
  { name: "category", in: "query", type: "string", description: "e.g. seo, content, technical, other." },
  { name: "minutes", in: "query", type: "integer", description: "Minutes spent (optional)." },
  { name: "date", in: "query", type: "string", description: "Date YYYY-MM-DD (default today)." },
];
const ISSUE_PARAMS: ActionParam[] = [
  { name: "title", in: "query", type: "string", required: true, description: "Issue title." },
  { name: "category", in: "query", type: "string", description: "e.g. indexing, performance, content, other." },
  { name: "severity", in: "query", type: "string", enum: SEVERITY },
  { name: "priority", in: "query", type: "string", enum: PRIORITY },
  { name: "impact", in: "query", type: "string" },
  { name: "recommendedFix", in: "query", type: "string" },
  { name: "urls", in: "query", type: "string", description: "Affected URL(s), comma or newline separated." },
];
const AUDIT_PARAMS: ActionParam[] = [
  { name: "url", in: "query", type: "string", required: true, description: "Full URL to audit, e.g. https://atlasuniversity.edu.in/" },
];

/** Note shown on every write action (manifest description). */
const AS_USER = "Runs as the named user with their permissions and is recorded in IRIS activity. Ask the person before calling.";

export const WRITE_ACTIONS: Action[] = [
  {
    id: "create_task",
    name: "Create a task",
    description: `Create a new task in My Work. ${AS_USER}`,
    method: "POST",
    path: "/tasks",
    risk: "write",
    scope: WRITE_SCOPE,
    params: TASK_PARAMS,
    run: ({ query, user, origin }) => runWriteTool("create_task", TASK_PARAMS, query, requireUser(user), origin),
  },
  {
    id: "add_work_log",
    name: "Log work",
    description: `Add a daily work-log entry (what was done). ${AS_USER}`,
    method: "POST",
    path: "/work-logs",
    risk: "write",
    scope: WRITE_SCOPE,
    params: WORK_LOG_PARAMS,
    run: ({ query, user, origin }) => runWriteTool("add_work_log", WORK_LOG_PARAMS, query, requireUser(user), origin),
  },
  {
    id: "record_issue",
    name: "Record a technical issue",
    description: `Record a technical SEO issue in the issue register. ${AS_USER}`,
    method: "POST",
    path: "/issues",
    risk: "write",
    scope: WRITE_SCOPE,
    params: ISSUE_PARAMS,
    run: ({ query, user, origin }) => runWriteTool("record_issue", ISSUE_PARAMS, query, requireUser(user), origin),
  },
  {
    id: "start_audit",
    name: "Run a page audit",
    description: `Run a Page Inspector audit (on-page SEO / technical checks) on a URL. ${AS_USER}`,
    method: "POST",
    path: "/inspector/audits",
    risk: "write",
    scope: WRITE_SCOPE,
    params: AUDIT_PARAMS,
    run: ({ query, user, origin }) => runWriteTool("start_audit", AUDIT_PARAMS, query, requireUser(user), origin),
  },
  {
    id: "iris_act",
    name: `Tell ${IRIS.name} to do something`,
    description:
      `Give ${IRIS.name} an instruction in plain language (e.g. "create a high-priority task to fix the sitemap, due Friday"). ` +
      `${IRIS.name} reads what it needs and CARRIES OUT the change at once (Full access). A change that deletes or overwrites data is never run here: it comes back as a proposal to run with iris_confirm. ${AS_USER}`,
    method: "POST",
    path: "/iris/act",
    risk: "write",
    scope: WRITE_SCOPE,
    params: [
      { name: "instruction", in: "query", type: "string", required: true, description: "What to do, in plain language." },
      { name: "tz", in: "query", type: "string", description: "The person's IANA time zone (default Asia/Kolkata)." },
    ],
    run: async ({ query, user, origin, timeZone }) => {
      const au = requireUser(user);
      const instruction = text(query.instruction);
      if (!instruction) throw new ApiError(400, "instruction is required");
      if (!(await mayChange(au))) {
        throw new ApiError(403, `${au.email} may not make changes through ${IRIS.name} (Settings → IRIS agent → access policy).`);
      }
      const [{ ruleFor }, { consumeQuestion }, { runWebAgent, executeConfirmedAction }, { toolsFor }] = await Promise.all([
        import("@/lib/web-agent/modes"),
        import("@/lib/web-agent/ledger"),
        import("@/lib/web-agent/orchestrator"),
        import("@/lib/web-agent/tools"),
      ]);
      const rule = ruleFor(au);
      if (!rule.enabled) throw new ApiError(403, `${IRIS.name} is switched off for ${au.email}'s role.`);
      const usage = await consumeQuestion(au.email, rule.dailyQuestions);
      if (!usage.ok) throw new ApiError(429, `Daily limit of ${rule.dailyQuestions} ${IRIS.name} questions reached for ${au.email}.`);

      const safe = await safeUserFor(au);
      return runAsUser(safe, async () => {
        const r = await runWebAgent({
          user: au,
          history: [],
          message: instruction,
          mode: "agent",
          tz: text(query.tz) ?? timeZone ?? null,
          source: "api",
          purpose: "mcp",
        });
        if (!r.ok && !r.confirm) throw new ApiError(503, r.error || r.assistantText || `${IRIS.name} could not answer right now.`);
        const openPage = (p?: { path: string } | null) => (p ? `${origin ?? ""}${p.path}` : null);
        if (!r.confirm) {
          // Nothing to change (a question, or IRIS needs a detail): pass the answer on.
          return { ok: true, done: false, answer: r.assistantText, change: null, proposal: null, tables: r.tables ?? [], openPage: openPage(r.navigate) };
        }
        const tool = toolsFor(au, { mode: "agent" }).find((t) => t.name === r.confirm!.tool);
        if (tool?.destructive) {
          return {
            ok: true,
            done: false,
            answer: r.assistantText,
            change: null,
            proposal: { id: r.confirm.id, summary: r.confirm.summary, status: "proposed", howToConfirm: "This change deletes or overwrites data. Ask the person; if they agree, call iris_confirm with this id." },
            tables: r.tables ?? [],
            openPage: null,
          };
        }
        const ran = await executeConfirmedAction({ user: au, id: r.confirm.id });
        if (!ran.ok) throw new ApiError(422, ran.assistantText || "That change did not go through.");
        return {
          ok: true,
          done: true,
          answer: ran.assistantText,
          change: { id: r.confirm.id, summary: r.confirm.summary },
          proposal: null,
          tables: r.tables ?? [],
          openPage: openPage(ran.navigate),
        };
      });
    },
  },
  {
    id: "iris_confirm",
    name: `Run a waiting ${IRIS.name} change`,
    description: `Run a change ${IRIS.name} prepared and is waiting on (from iris_act, or prepared in the app). Only after the person agrees. ${AS_USER}`,
    method: "POST",
    path: "/iris/confirm",
    risk: "write",
    scope: WRITE_SCOPE,
    params: [{ name: "id", in: "query", type: "string", required: true, description: "The proposal id." }],
    run: async ({ query, user, origin }) => {
      const au = requireUser(user);
      const id = text(query.id);
      if (!id) throw new ApiError(400, "id is required");
      if (!(await mayChange(au))) {
        throw new ApiError(403, `${au.email} may not make changes through ${IRIS.name} (Settings → IRIS agent → access policy).`);
      }
      const { executeConfirmedAction } = await import("@/lib/web-agent/orchestrator");
      const safe = await safeUserFor(au);
      const r = await runAsUser(safe, () => executeConfirmedAction({ user: au, id }));
      if (!r.ok) throw new ApiError(422, r.assistantText || "That change did not go through.");
      return { ok: true, done: true, message: r.assistantText, openPage: r.navigate ? `${origin ?? ""}${r.navigate.path}` : null };
    },
  },
  {
    id: "iris_cancel",
    name: `Cancel a waiting ${IRIS.name} change`,
    description: `Cancel a change ${IRIS.name} prepared that is still waiting. Nothing is run.`,
    method: "POST",
    path: "/iris/cancel",
    risk: "write",
    scope: WRITE_SCOPE,
    params: [{ name: "id", in: "query", type: "string", required: true, description: "The proposal id." }],
    run: async ({ query, user }) => {
      const au = requireUser(user);
      const id = text(query.id);
      if (!id) throw new ApiError(400, "id is required");
      const { cancelAction } = await import("@/lib/web-agent/ledger");
      const ok = await cancelAction(id, au.email);
      if (!ok) throw new ApiError(404, "That change is not waiting (already run, cancelled or expired).");
      return { ok: true, cancelled: true };
    },
  },
];

/**
 * The write actions a key + user may use: the key must hold Full access and the
 * user must be a full-access user whose role may make changes (live policy).
 */
export async function allowedWriteActions(keyScopes: string[], user: AgentUser | null): Promise<Action[]> {
  if (!hasFullAccess(keyScopes) || !user) return [];
  return (await mayChange(user)) ? WRITE_ACTIONS : [];
}
