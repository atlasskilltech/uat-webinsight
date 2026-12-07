import "server-only";
import type { SafeUser } from "@/lib/auth/types";
import type { AgentUser } from "@/lib/agent-api/common";
import { runAsUser } from "@/lib/auth/acting-user";
import { IRIS } from "@/lib/iris/persona";
import { SCOPE_IDS } from "@/lib/agent-api/scopes";
import { toolsFor, type WebAgentTool } from "@/lib/web-agent/tools";
import { runWebAgent, executeConfirmedAction } from "@/lib/web-agent/orchestrator";
import { cancelAction, listActions, consumeQuestion } from "@/lib/web-agent/ledger";
import { docFilesFor, readDoc } from "@/lib/web-agent/knowledge";
import { normalizeMode, ruleFor } from "@/lib/web-agent/modes";
import { runDatabaseTool, databaseAllowed } from "@/lib/web-agent/database";

/**
 * ATLAS Agent Standard §5 — IRIS's Model Context Protocol server (streamable
 * HTTP, JSON-RPC 2.0, stateless). Framework-agnostic: route.ts authenticates
 * the bearer token and hands the parsed body + the token's user here.
 *
 * Every call runs AS that user (runAsUser), so the same scopes, role policy
 * and server-action guards apply as in the app. `iris_ask` is PROPOSE-ONLY:
 * a change is only prepared on the ledger; it runs when the user confirms it
 * in the app or calls `iris_confirm` with the proposal id.
 */

export const SERVER_NAME = "atlas-web-insight-iris";
export const SERVER_VERSION = "1.0.0";
export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export class McpError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface CallLog {
  method: string;
  tool?: string | null;
  ok: boolean;
  ms: number;
  error?: string | null;
}

function agentUser(u: SafeUser): AgentUser {
  return { email: u.email, name: u.name, role: u.role === "admin" ? "admin" : "user", accessScope: u.accessScope === "invoice_only" ? "invoice_only" : "full" };
}

const INSTRUCTIONS =
  `${IRIS.name} (${IRIS.meaning}) is the agent of ${IRIS.portal}: SEO & analytics, tasks and work logs, technical SEO issues, page audits, operations, competitors, reports and the Invoice Agent. ` +
  "Read tools (read_*) return the user's data within their access. iris_database reads any table the user's role may see (paged with offset/nextSkip; secret columns never returned). " +
  "iris_ask answers in plain language and may PREPARE a change; a prepared change is only a proposal — show it to the person and call iris_confirm with its id only after they say yes. Never confirm on your own.";

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call: (args: Record<string, unknown>) => Promise<unknown>;
}

function wrapAgentTool(t: WebAgentTool, au: AgentUser): McpTool {
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    call: async (args) => {
      if (t.name === "iris_database") return (await runDatabaseTool(au, args)).data; // whole page, no model budget
      const out = await t.run(args);
      return out.data ?? null;
    },
  };
}

export function mcpTools(u: SafeUser): McpTool[] {
  const au = agentUser(u);
  const shared = toolsFor(au, { mode: "chat" }).filter((t) => t.name !== "navigate" && t.name !== "request_agent_mode");
  const own: McpTool[] = [
    {
      name: "iris_ask",
      description:
        "Ask IRIS a question in plain language (answers, reports, explanations). In mode=agent IRIS may PREPARE a change; it is returned as a proposal {id, summary} and is NOT run — confirm only after the person agrees, with iris_confirm.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["question"],
        properties: {
          question: { type: "string" },
          mode: { type: "string", enum: ["chat", "agent"], description: "chat = read-only (default); agent = may prepare changes" },
          timezone: { type: "string", description: "The person's IANA time zone, for the greeting" },
        },
      },
      call: async (args) => {
        const rule = ruleFor(au);
        if (!rule.enabled) throw new McpError(-32001, "IRIS is switched off for your role.");
        const usage = await consumeQuestion(au.email, rule.dailyQuestions);
        if (!usage.ok) throw new McpError(-32002, `Daily limit of ${rule.dailyQuestions} questions reached.`);
        const question = String(args.question ?? "").trim().slice(0, 4000);
        if (!question) throw new McpError(-32602, "question is required");
        const r = await runWebAgent({ user: au, history: [], message: question, mode: normalizeMode(args.mode ?? "chat"), tz: typeof args.timezone === "string" ? args.timezone : null, source: "mcp" });
        return {
          ok: r.ok,
          mode: r.mode,
          answer: r.assistantText,
          proposal: r.confirm ? { id: r.confirm.id, summary: r.confirm.summary, status: "proposed", howToConfirm: "Ask the person; if they say yes, call iris_confirm with this id (or they confirm in the app)." } : null,
          needsAgentMode: r.needsAgent ?? null,
          tables: r.tables ?? [],
          openPage: r.navigate ?? null,
        };
      },
    },
    {
      name: "iris_pending",
      description: "List this person's proposals that are waiting for confirmation.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      call: async () => ({ proposals: (await listActions(au.email, { status: "proposed" })).map((a) => ({ id: a.id, summary: a.summary, source: a.source, createdAt: a.createdAt, expiresAt: a.expiresAt })) }),
    },
    {
      name: "iris_confirm",
      description: "Run a proposal the PERSON has explicitly agreed to. Never call this on your own initiative.",
      inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
      call: async (args) => {
        const r = await executeConfirmedAction({ user: au, id: String(args.id ?? "") });
        return { ok: r.ok, message: r.assistantText, openPage: r.navigate ?? null };
      },
    },
    {
      name: "iris_cancel",
      description: "Cancel a waiting proposal.",
      inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
      call: async (args) => ({ ok: await cancelAction(String(args.id ?? ""), au.email) }),
    },
    {
      name: "iris_brain",
      description: "IRIS's current picture of the portal: volumes, trends and observations (\"What I noticed\") with suggested fixes.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      call: async () => {
        const { getBrain } = await import("@/lib/iris/brain");
        return getBrain({ scopes: SCOPE_IDS, user: au.accessScope === "full" ? null : au });
      },
    },
  ];
  return [...own, ...shared.map((t) => wrapAgentTool(t, au))];
}

function resources(u: SafeUser) {
  const au = agentUser(u);
  return [
    ...docFilesFor(au).map((f) => ({ uri: `webinsight://docs/${f}`, name: f, mimeType: "text/markdown", description: `Web Insight documentation: ${f}` })),
    { uri: "webinsight://iris/brain", name: "IRIS brain", mimeType: "application/json", description: "What IRIS noticed in the portal's data" },
  ];
}

const PROMPTS = [
  { name: "daily_briefing", description: "A short briefing: what needs attention today in Web Insight.", arguments: [] as Array<{ name: string; description: string; required: boolean }> },
  { name: "explain_page", description: "Explain what a Web Insight page is for and how to use it.", arguments: [{ name: "page", description: "e.g. SEO & Analytics, Page Inspector", required: true }] },
  { name: "ask_iris", description: "Ask IRIS anything about Web Insight.", arguments: [{ name: "question", description: "Your question", required: true }] },
];

function promptText(name: string, args: Record<string, unknown>): string {
  if (name === "daily_briefing") return "Use iris_brain and the read_* tools to give me a short briefing of what needs my attention today in Web Insight (overdue tasks, open high-severity issues, SEO changes, pending invoices). End with the three most useful next actions.";
  if (name === "explain_page") return `Using search_docs, explain what the "${String(args.page ?? "")}" page in Web Insight is for and how to use it, citing the docs.`;
  if (name === "ask_iris") return `Call iris_ask with this question and report the answer: ${String(args.question ?? "")}`;
  throw new McpError(-32602, `Unknown prompt "${name}"`);
}

function text(value: unknown) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

async function dispatch(req: JsonRpcRequest, u: SafeUser, log: (l: CallLog) => void): Promise<unknown> {
  const method = String(req.method ?? "");
  const params = (req.params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "initialize": {
      const asked = String(params.protocolVersion ?? "");
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, title: `${IRIS.name} — ${IRIS.portal}`, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: mcpTools(u).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) };
    case "tools/call": {
      const name = String(params.name ?? "");
      const tool = mcpTools(u).find((t) => t.name === name);
      if (!tool) throw new McpError(-32602, `Unknown tool "${name}"`);
      const started = Date.now();
      try {
        const out = await runAsUser(u, () => tool.call((params.arguments ?? {}) as Record<string, unknown>));
        log({ method, tool: name, ok: true, ms: Date.now() - started });
        return text(out);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Tool failed.";
        log({ method, tool: name, ok: false, ms: Date.now() - started, error: msg });
        if (e instanceof McpError && e.code === -32602) throw e;
        return { ...text(`Error: ${msg}`), isError: true };
      }
    }
    case "resources/list":
      return { resources: resources(u) };
    case "resources/read": {
      const uri = String(params.uri ?? "");
      const au = agentUser(u);
      if (uri === "webinsight://iris/brain") {
        const { getBrain } = await import("@/lib/iris/brain");
        const brain = await runAsUser(u, () => getBrain({ scopes: SCOPE_IDS, user: au.accessScope === "full" ? null : au }));
        return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(brain, null, 2) }] };
      }
      const prefix = "webinsight://docs/";
      if (uri.startsWith(prefix)) {
        const body = readDoc(au, uri.slice(prefix.length));
        if (body === null) throw new McpError(-32002, "Resource not found");
        return { contents: [{ uri, mimeType: "text/markdown", text: body }] };
      }
      throw new McpError(-32002, "Resource not found");
    }
    case "prompts/list":
      return { prompts: PROMPTS };
    case "prompts/get": {
      const name = String(params.name ?? "");
      const p = PROMPTS.find((x) => x.name === name);
      if (!p) throw new McpError(-32602, `Unknown prompt "${name}"`);
      return { description: p.description, messages: [{ role: "user", content: { type: "text", text: promptText(name, (params.arguments ?? {}) as Record<string, unknown>) } }] };
    }
    default:
      throw new McpError(-32601, `Method not found: ${method}`);
  }
}

/**
 * Handle one JSON-RPC message or a batch. Notifications (no id) get no reply.
 * Returns null when nothing needs to be sent back (HTTP 202).
 */
export async function handleMcp(body: unknown, u: SafeUser, log: (l: CallLog) => void = () => {}): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  const one = async (req: JsonRpcRequest): Promise<JsonRpcResponse | null> => {
    const isNotification = req?.id === undefined;
    if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return isNotification ? null : { jsonrpc: "2.0", id: req?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
    }
    if (isNotification) return null; // notifications/initialized etc.
    try {
      const result = await dispatch(req, u, log);
      if (req.method !== "tools/call") log({ method: req.method, ok: true, ms: 0 });
      return { jsonrpc: "2.0", id: req.id ?? null, result };
    } catch (e) {
      const code = e instanceof McpError ? e.code : -32603;
      const message = e instanceof Error ? e.message : "Internal error";
      log({ method: req.method, ok: false, ms: 0, error: message });
      return { jsonrpc: "2.0", id: req.id ?? null, error: { code, message } };
    }
  };
  if (Array.isArray(body)) {
    if (!body.length) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    const out = (await Promise.all(body.map((r) => one(r as JsonRpcRequest)))).filter((r): r is JsonRpcResponse => r !== null);
    return out.length ? out : null;
  }
  return one(body as JsonRpcRequest);
}

export { databaseAllowed };
