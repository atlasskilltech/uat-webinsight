import "server-only";
import { allowedActions, type Action, type ActionParam } from "@/lib/agent-api/actions";
import { SCOPE_IDS } from "@/lib/agent-api/scopes";
import type { AgentUser } from "@/lib/agent-api/common";
import { isPathAllowedForScope } from "@/lib/auth/access";
import { createTask, addWorkLog } from "@/app/work/actions";
import { createIssue } from "@/app/issues/actions";
import { runAudit } from "@/app/inspector/actions";
import { idleState } from "@/lib/form-state";
import { IRIS_ACTION_ID_SET } from "@/lib/iris/persona";
import { type AgentMode, canUseAgentMode } from "./modes";
import { databaseAllowed, runDatabaseTool, DATABASE_TOOL_DESCRIPTION, DATABASE_TOOL_SCHEMA, type AgentTable } from "./database";
import { searchDocs } from "./knowledge";
import { budgetedJson } from "./database-core";
import { type AgentChart, cleanChart } from "./chart-core";

/** Build a FormData from a flat object, skipping empty values. */
function formData(obj: Record<string, unknown>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && String(v) !== "") f.append(k, String(v));
  }
  return f;
}

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Tools for the in-app Web Insight Agent. The READ tools reuse the exact same
 * catalogue the external IntelligenceOS Agent API exposes
 * (src/lib/agent-api/actions.ts) — one source of truth for "what the agent can
 * read". A NAVIGATE tool lets the agent take the user to a page.
 *
 * Read tools, navigation, knowledge search and the read-only database tool are
 * available in both modes. Write tools exist only in AGENT mode (and only for
 * full-access users whose policy allows actions); they never run directly —
 * the orchestrator turns a call into a ledger proposal awaiting confirmation.
 */

export interface NavigateDirective {
  path: string;
  label: string;
}

export interface ToolCtx {
  /** Characters of this call's output the model may read (its share of the turn budget). */
  factsBudget?: number;
}

export interface ToolOutput {
  data?: unknown;
  navigate?: NavigateDirective;
  /** Rows for the user's table + CSV (every returned row). */
  table?: AgentTable;
  /** Pre-budgeted text for the model; when absent the orchestrator budgets `data`. */
  facts?: string;
  /** Chat mode hand-off: the user asked for a change. */
  needsAgent?: string;
  /** A chart the agent decided to draw (validated). */
  chart?: AgentChart;
}

export interface WebAgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Returns data (read), a navigation directive, or rows for the user's table. */
  run: (args: Record<string, unknown>, ctx?: ToolCtx) => Promise<ToolOutput>;
  /** SVAP §8: a consequential action — must be confirmed before it runs. */
  consequential?: boolean;
  /** SVAP §8: human read-back of the action + its key parameters, for the confirm gate. */
  readback?: (args: Record<string, unknown>) => string;
  /** Deletes or overwrites data: ALWAYS asks, even with Full access on. */
  destructive?: boolean;
}

// ─── Pages the agent may navigate to ─────────────────────────────
interface RouteDef {
  path: string;
  label: string;
  adminOnly?: boolean;
}
const ROUTES: Record<string, RouteDef> = {
  dashboard: { path: "/", label: "Executive Dashboard" },
  work: { path: "/work", label: "My Work (tasks & daily log)" },
  seo: { path: "/seo", label: "SEO & Analytics" },
  inspector: { path: "/inspector", label: "Page Inspector" },
  issues: { path: "/issues", label: "Technical SEO Issues" },
  operations: { path: "/operations", label: "Backend & Server" },
  competitors: { path: "/competitors", label: "Competitor Intelligence" },
  reports: { path: "/reports", label: "Reports & History" },
  invoices: { path: "/invoices", label: "Invoice Agent" },
  invoice_accounts: { path: "/invoices/email-accounts", label: "Connected inboxes" },
  settings: { path: "/settings", label: "Settings & Integrations", adminOnly: true },
  agent_api: { path: "/settings/agent-api", label: "Agent API (IntelligenceOS)", adminOnly: true },
  users: { path: "/admin/users", label: "User Management", adminOnly: true },
};

/** Route keys this user may be taken to (access scope + admin gated). */
function allowedRouteKeys(user: AgentUser): string[] {
  return Object.entries(ROUTES)
    .filter(([, r]) => isPathAllowedForScope(user.accessScope, r.path) && (!r.adminOnly || user.role === "admin"))
    .map(([key]) => key);
}

// ─── Read-action → LLM tool-schema conversion ────────────────────
function jsonType(t: ActionParam["type"]): string {
  return t === "integer" ? "integer" : t === "number" ? "number" : t === "boolean" ? "boolean" : "string";
}

function actionInputSchema(action: Action): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of action.params) {
    properties[p.name] = {
      type: jsonType(p.type),
      ...(p.enum ? { enum: p.enum } : {}),
      ...(p.description ? { description: p.description } : {}),
    };
    if (p.required) required.push(p.name);
  }
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

/** Split a flat args object into the action's path vs query params. */
function splitArgs(action: Action, args: Record<string, unknown>): { path: Record<string, string>; query: Record<string, string> } {
  const path: Record<string, string> = {};
  const query: Record<string, string> = {};
  for (const p of action.params) {
    const v = args[p.name];
    if (v === undefined || v === null || v === "") continue;
    (p.in === "path" ? path : query)[p.name] = String(v);
  }
  return { path, query };
}

/**
 * Read tools over the Agent API read catalogue: every read action `scopes`
 * allow for `user`, named `read_<action id>`. The IRIS persona actions
 * (ask_iris, iris_brain, …) are excluded — they are the agent's own surface,
 * not data tools (and asking IRIS from inside IRIS would recurse).
 * `runUser` is who the action runs as (null = unscoped, e.g. full-access staff).
 * Shared by the in-app agent and IRIS's `ask_iris`.
 */
export function readToolsFor(user: AgentUser | null, scopes: string[], runUser: AgentUser | null): WebAgentTool[] {
  const reads = allowedActions(scopes, user).filter((a) => a.risk === "read" && !IRIS_ACTION_ID_SET.has(a.id)); // read tools only, ever
  return reads.map((action) => ({
    name: `read_${action.id}`,
    description: action.description,
    inputSchema: actionInputSchema(action),
    run: async (args, ctx) => {
      const { path, query } = splitArgs(action, args);
      const data = await action.run({ path, query, user: runUser, scopes });
      return { data, facts: ctx?.factsBudget ? budgetedJson(data, ctx.factsBudget) : undefined };
    },
  }));
}

/**
 * The tools this user's agent can use: every read action their access allows,
 * plus a navigate tool. Read-tool names are prefixed `read_` so they never
 * collide with the navigate tool and read clearly in the transcript.
 */
export function toolsFor(user: AgentUser, opts: { mode?: AgentMode; memory?: boolean; charts?: boolean } = {}): WebAgentTool[] {
  const mode: AgentMode = opts.mode ?? "agent";
  // A full-access user is internal staff with access to the whole workspace, so
  // their reads are UNSCOPED (all organisations' invoices, etc.) — pass no user
  // to the action. An invoice-only user stays scoped to their own organisations.
  const runUser = user.accessScope === "full" ? null : user;
  const readTools = readToolsFor(user, SCOPE_IDS, runUser); // ACTIONS filtered by scope + access

  const routeKeys = allowedRouteKeys(user);
  const navTool: WebAgentTool = {
    name: "navigate",
    description:
      "Take the user to a page in Web Insight. Call this whenever the user asks to go to, open, show or see a page or view. The page opens in their browser.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["to"],
      properties: {
        to: {
          type: "string",
          enum: routeKeys,
          description:
            "Which page to open: " + routeKeys.map((k) => `${k} (${ROUTES[k].label})`).join(", ") + ".",
        },
      },
    },
    run: async (args) => {
      const key = String(args.to ?? "");
      const route = ROUTES[key];
      if (!route || !routeKeys.includes(key)) {
        return { data: { error: `Unknown or not-permitted page "${key}". Allowed: ${routeKeys.join(", ")}.` } };
      }
      return { navigate: { path: route.path, label: route.label } };
    },
  };

  const knowledgeTool: WebAgentTool = {
    name: "search_docs",
    description:
      "Search Web Insight's own documentation (README, setup guide, module docs) to explain how something works. Cite the source file and heading. Use for 'how does X work / why does Y happen / how do I set up Z' questions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["question"],
      properties: { question: { type: "string", description: "What to look up, in plain words" } },
    },
    run: async (args) => ({ data: searchDocs(user, String(args.question ?? "")) }),
  };

  const brainTool: WebAgentTool = {
    name: "what_i_noticed",
    description:
      "IRIS's brain: the current picture of the portal's data (volumes, trends) and observations that need attention, each with a suggested fix. Use for 'what needs my attention', 'anything unusual', briefings, or to add useful context to an answer.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    run: async () => {
      const { getBrain } = await import("@/lib/iris/brain");
      const b = await getBrain({ scopes: SCOPE_IDS, user: runUser });
      return { data: { builtAt: b.builtAt, stale: b.stale, volumes: b.volumes, observations: b.observations, gaps: b.gaps } };
    },
  };

  const extra: WebAgentTool[] = [knowledgeTool, brainTool];
  if (opts.charts) extra.push(chartTool());
  if (opts.memory) extra.push(...memoryTools(user));
  if (databaseAllowed(user)) {
    extra.push({
      name: "iris_database",
      description: DATABASE_TOOL_DESCRIPTION,
      inputSchema: DATABASE_TOOL_SCHEMA,
      run: async (args, ctx) => {
        const r = await runDatabaseTool(user, args, { factsBudget: ctx?.factsBudget });
        return { data: r.data, facts: r.facts, table: r.table };
      },
    });
  }

  const agentAllowed = canUseAgentMode(user) && runUser === null;
  if (mode === "agent") {
    // Write actions: only for full-access users the policy allows (the
    // underlying server actions enforce access too). They are PROPOSED, never
    // run directly — see orchestrator.ts.
    return [navTool, ...(agentAllowed ? writeToolsFor() : []), ...extra, ...readTools];
  }

  // CHAT mode: read-only. A "do it" request hands off to Agent mode.
  if (agentAllowed) {
    extra.push({
      name: "request_agent_mode",
      description:
        "CHAT mode only: call this when the user asks you to make a change (create a task, log work, record an issue, run an audit…). Nothing is changed; the user is offered a button to switch to Agent mode and re-ask.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["change"],
        properties: { change: { type: "string", description: "One line describing the change the user wants" } },
      },
      run: async (args) => ({ needsAgent: String(args.change ?? "").slice(0, 300) || "make a change" }),
    });
  }
  return [navTool, ...extra, ...readTools];
}

// ─── Chart (Standard §7: the agent decides; the data decides what fits) ───
function chartTool(): WebAgentTool {
  return {
    name: "show_chart",
    description:
      "Draw a chart for the person from numbers you already got from tools. Use when a comparison, a share of a whole or a change over time is clearer as a picture; not for a single number. kind: line (change over time), pie (share in 2–6 parts), bar (comparison) or auto.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "labels", "series"],
      properties: {
        title: { type: "string" },
        kind: { type: "string", enum: ["auto", "bar", "line", "pie"] },
        labels: { type: "array", items: { type: "string" }, description: "X-axis labels / slice names" },
        series: {
          type: "array",
          description: "1–6 series, each with one number per label",
          items: { type: "object", properties: { name: { type: "string" }, values: { type: "array", items: { type: "number" } } }, required: ["name", "values"] },
        },
      },
    },
    run: async (args) => {
      const chart = cleanChart(args);
      if (!chart) return { data: { ok: false, error: "That chart is not drawable: give labels and 1–6 series of finite numbers, one per label." } };
      return { chart, data: { ok: true, drawn: chart.kind, note: "The chart is shown to the person; describe the takeaway in one line." } };
    },
  };
}

// ─── Memory (Standard §6: taught rules + personal memory) ───
function memoryTools(user: AgentUser): WebAgentTool[] {
  return [
    {
      name: "remember",
      description:
        "Remember something for later turns. scope=me: this person's preference (how they like answers, what they focus on). scope=org (admin only): a rule for everyone (what a term means, how to report something). Never secrets or contact details.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: { text: { type: "string" }, scope: { type: "string", enum: ["me", "org"] } },
      },
      run: async (args) => {
        const { rememberItem } = await import("./memory");
        try {
          return { data: await rememberItem({ scope: args.scope === "org" ? "org" : "me", text: String(args.text ?? ""), userEmail: user.email, isAdmin: user.role === "admin" }) };
        } catch {
          return { data: { ok: false, message: "My memory store is unavailable (an admin needs to run npm run db:init)." } };
        }
      },
    },
    {
      name: "forget",
      description: "Forget a remembered item by its id (shown in [brackets] in your memory). Personal items: the person's own; org rules: admin only.",
      inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
      run: async (args) => {
        const { forgetItem } = await import("./memory");
        try {
          return { data: await forgetItem({ id: String(args.id ?? ""), userEmail: user.email, isAdmin: user.role === "admin" }) };
        } catch {
          return { data: { ok: false, message: "My memory store is unavailable." } };
        }
      },
    },
  ];
}

/** Names of every consequential (write) tool — used by MCP and tests. */
export const WRITE_TOOL_NAMES = ["create_task", "add_work_log", "record_issue", "start_audit"] as const;

// ─── Write tools (full-access only) ──────────────────────────────
function str(args: Record<string, unknown>, k: string): string | undefined {
  const v = args[k];
  return v === undefined || v === null || v === "" ? undefined : String(v);
}

function writeToolsFor(): WebAgentTool[] {
  return [
    {
      name: "create_task",
      consequential: true,
      readback: (args) => {
        const title = str(args, "title") ?? "(untitled)";
        const pri = str(args, "priority");
        const due = str(args, "dueDate");
        return `Create a task "${title}"${pri ? ` with ${pri} priority` : ""}${due ? `, due ${due}` : ""}.`;
      },
      description:
        "Create a new task in My Work. Use when the user asks to add/create a task or to-do. Returns the created task; then the user is taken to My Work.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string", description: "Short task title" },
          description: { type: "string" },
          category: { type: "string", description: "e.g. seo, content, technical, other" },
          priority: { type: "string", enum: ["low", "medium", "high", "urgent"] },
          dueDate: { type: "string", description: "Due date, YYYY-MM-DD (optional)" },
        },
      },
      run: async (args) => {
        const res = await createTask(idleState, formData({
          title: str(args, "title"),
          description: str(args, "description"),
          category: str(args, "category"),
          priority: str(args, "priority"),
          dueDate: str(args, "dueDate"),
        }));
        return {
          data: { ok: res.status === "success", message: res.message ?? "", taskId: res.id ?? null },
          navigate: res.status === "success" ? { path: "/work", label: "My Work" } : undefined,
        };
      },
    },
    {
      name: "add_work_log",
      consequential: true,
      readback: (args) => {
        const summary = str(args, "summary") ?? "(no summary)";
        const mins = str(args, "minutes");
        const date = str(args, "date");
        return `Log work: "${summary}"${mins ? ` (${mins} min)` : ""}${date ? ` on ${date}` : ""}.`;
      },
      description: "Add a daily work-log entry (what was done). Use when the user wants to log work they did.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["summary"],
        properties: {
          summary: { type: "string", description: "What was done" },
          category: { type: "string", description: "e.g. seo, content, technical, other" },
          minutes: { type: "integer", description: "Minutes spent (optional)" },
          date: { type: "string", description: "Date YYYY-MM-DD (defaults to today)" },
        },
      },
      run: async (args) => {
        const res = await addWorkLog(idleState, formData({
          summary: str(args, "summary"),
          category: str(args, "category"),
          minutes: str(args, "minutes"),
          date: str(args, "date") ?? todayISO(),
        }));
        return {
          data: { ok: res.status === "success", message: res.message ?? "" },
          navigate: res.status === "success" ? { path: "/work", label: "My Work" } : undefined,
        };
      },
    },
    {
      name: "record_issue",
      consequential: true,
      readback: (args) => {
        const title = str(args, "title") ?? "(untitled)";
        const sev = str(args, "severity");
        return `Record an issue "${title}"${sev ? ` (${sev} severity)` : ""}.`;
      },
      description: "Record a technical SEO issue in the issue register. Use when the user wants to log/record an issue.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string" },
          category: { type: "string", description: "e.g. indexing, performance, content, other" },
          severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
          priority: { type: "string", enum: ["low", "medium", "high", "urgent"] },
          impact: { type: "string" },
          recommendedFix: { type: "string" },
          urls: { type: "string", description: "Affected URL(s), comma or newline separated (optional)" },
        },
      },
      run: async (args) => {
        const res = await createIssue(idleState, formData({
          title: str(args, "title"),
          category: str(args, "category"),
          severity: str(args, "severity"),
          priority: str(args, "priority"),
          impact: str(args, "impact"),
          recommendedFix: str(args, "recommendedFix"),
          urls: str(args, "urls"),
        }));
        return {
          data: { ok: res.status === "success", message: res.message ?? "", issueId: res.id ?? null },
          navigate: res.status === "success" ? { path: "/issues", label: "Technical SEO Issues" } : undefined,
        };
      },
    },
    {
      name: "start_audit",
      consequential: true,
      readback: (args) => `Run a Page Inspector audit on ${str(args, "url") ?? "(no URL)"}.`,
      description:
        "Run a Page Inspector audit on a URL (on-page SEO / technical checks). Use when the user asks to audit, inspect or check a page. Then the user is taken to the audit result.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: { url: { type: "string", description: "Full URL to audit, e.g. https://atlasuniversity.edu.in/" } },
      },
      run: async (args) => {
        const res = await runAudit(idleState, formData({ url: str(args, "url") }));
        return {
          data: { ok: res.status === "success", message: res.message ?? "" },
          navigate: res.status === "success" && res.id ? { path: `/inspector/${res.id}`, label: "Page Inspector" } : undefined,
        };
      },
    },
  ];
}

/** Human-readable catalogue of pages, for the system prompt. */
export function routeCatalogText(user: AgentUser): string {
  return allowedRouteKeys(user)
    .map((k) => `- ${k}: ${ROUTES[k].label} (${ROUTES[k].path})`)
    .join("\n");
}
