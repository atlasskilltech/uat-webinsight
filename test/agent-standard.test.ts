import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AgentUser } from "@/lib/agent-api/common";

/**
 * ATLAS Agent Standard v1 for IRIS: Chat/Agent modes (server-enforced), the
 * read-only database tool (paged, no fixed cap, secrets stripped, role-gated),
 * knowledge search, conduct, speakable voice text, voice routing helpers and
 * the MCP server (JSON-RPC, acts as the token's user, propose-only ask).
 */

const H = vi.hoisted(() => ({
  responses: [] as Array<{ content: Array<Record<string, unknown>>; stop_reason: string }>,
  systems: [] as string[],
  toolNames: [] as string[][],
}));

vi.mock("@/lib/invoice/agent/llm", () => ({
  aiConfigured: () => true,
  webAgentConfigured: () => true,
  agentModel: () => "test-model",
  callLlm: vi.fn(async (i: { system: string; tools: Array<{ name: string }> }) => {
    H.systems.push(i.system);
    H.toolNames.push(i.tools.map((t) => t.name));
    return H.responses.shift() ?? { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" };
  }),
}));
vi.mock("@/app/work/actions", () => ({ createTask: vi.fn(async () => ({ status: "success", message: "Task created.", id: "T1" })), addWorkLog: vi.fn() }));
vi.mock("@/app/issues/actions", () => ({ createIssue: vi.fn() }));
vi.mock("@/app/inspector/actions", () => ({ runAudit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/web-agent/ledger", () => ({
  proposeAction: vi.fn(async (i: Record<string, unknown>) => ({ id: "P1", ...i, status: "proposed" })),
  claimAction: vi.fn(async () => null),
  finishAction: vi.fn(async () => {}),
  cancelAction: vi.fn(async () => true),
  listActions: vi.fn(async () => []),
  consumeQuestion: vi.fn(async () => ({ ok: true, used: 1 })),
}));

const modes = await import("@/lib/web-agent/modes");
const { toolsFor } = await import("@/lib/web-agent/tools");
const { runWebAgent } = await import("@/lib/web-agent/orchestrator");
const core = await import("@/lib/web-agent/database-core");
const { runDatabaseTool } = await import("@/lib/web-agent/database");
const { speakable } = await import("@/lib/web-agent/speakable");
const { greetingFor, greetingInstruction } = await import("@/lib/web-agent/conduct");
const { chunkMarkdown, rankChunks } = await import("@/lib/web-agent/knowledge");
const { routeUtterance, pickVoice } = await import("@/lib/invoice/use-voice");
const { handleMcp, mcpTools } = await import("@/lib/mcp/server");
const { bearerToken, hashToken, generateToken } = await import("@/lib/mcp/tokens");
const { mcpSnippets } = await import("@/lib/mcp/snippets");
const { runAsUser } = await import("@/lib/auth/acting-user");
const { getCurrentUser } = await import("@/lib/auth/session");

const admin: AgentUser = { email: "a@x.com", name: "Asha Admin", role: "admin", accessScope: "full" };
const staff: AgentUser = { email: "u@x.com", name: "Uma", role: "user", accessScope: "full" };
const invoiceOnly: AgentUser = { email: "f@x.com", name: "Finance", role: "user", accessScope: "invoice_only" };

const savedPolicy = process.env.IRIS_ACCESS_POLICY;
beforeEach(() => {
  H.responses = [];
  H.systems = [];
  H.toolNames = [];
  delete process.env.IRIS_ACCESS_POLICY;
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.IRIS_ACCESS_POLICY;
  else process.env.IRIS_ACCESS_POLICY = savedPolicy;
});

describe("§1 modes + §9 policy", () => {
  it("normalises modes and defaults to agent", () => {
    expect(modes.normalizeMode("chat")).toBe("chat");
    expect(modes.normalizeMode("agent")).toBe("agent");
    expect(modes.normalizeMode("weird")).toBe("agent");
  });

  it("the server decides: invoice-only users stay in Chat whatever they send", () => {
    expect(modes.effectiveMode("agent", admin)).toBe("agent");
    expect(modes.effectiveMode("chat", admin)).toBe("chat");
    expect(modes.effectiveMode("agent", invoiceOnly)).toBe("chat");
  });

  it("policy overrides apply per role, but can never widen invoice-only", () => {
    const p = modes.resolvePolicy(JSON.stringify({ user: { actions: false, databaseRead: true, dailyQuestions: 9 }, invoice_only: { actions: true, databaseRead: true } }));
    expect(p.user).toEqual({ enabled: true, dailyQuestions: 9, actions: false, databaseRead: true });
    expect(p.invoice_only.actions).toBe(false);
    expect(p.invoice_only.databaseRead).toBe(false);
    expect(modes.effectiveMode("agent", staff, p)).toBe("chat");
    expect(modes.resolvePolicy("not json").admin.actions).toBe(true);
  });
});

describe("§1 tools per mode", () => {
  it("Chat mode has no write tools but offers the Agent hand-off", () => {
    const names = toolsFor(admin, { mode: "chat" }).map((t) => t.name);
    expect(names).not.toContain("create_task");
    expect(names).toContain("request_agent_mode");
    expect(names).toContain("search_docs");
    expect(names).toContain("iris_database");
  });

  it("Agent mode adds the write tools; invoice-only never gets them or the hand-off", () => {
    expect(toolsFor(admin, { mode: "agent" }).map((t) => t.name)).toContain("create_task");
    const inv = toolsFor(invoiceOnly, { mode: "chat" }).map((t) => t.name);
    expect(inv).not.toContain("request_agent_mode");
    expect(inv).not.toContain("iris_database");
  });

  it("a Chat-mode 'do it' returns needsAgent and runs nothing", async () => {
    H.responses = [{ content: [{ type: "tool_use", id: "t1", name: "request_agent_mode", input: { change: "create a task" } }], stop_reason: "tool_use" }];
    const r = await runWebAgent({ user: admin, history: [], message: "create a task", mode: "chat" });
    expect(r.mode).toBe("chat");
    expect(r.needsAgent).toBe("create a task");
    expect(r.confirm).toBeUndefined();
    expect(H.toolNames[0]).not.toContain("create_task");
  });

  it("an invoice-only user asking for agent mode is served in chat mode", async () => {
    const r = await runWebAgent({ user: invoiceOnly, history: [], message: "hi", mode: "agent" });
    expect(r.mode).toBe("chat");
    expect(H.systems[0]).toMatch(/CHAT mode/);
  });

  it("first turn greets by local hour; later turns do not", async () => {
    await runWebAgent({ user: admin, history: [], message: "hi", tz: "Asia/Kolkata", now: new Date("2026-12-07T03:00:00Z") });
    expect(H.systems[0]).toMatch(/Good morning, Asha/);
    await runWebAgent({ user: admin, history: [{ role: "user", content: "hi" }, { role: "assistant", content: "Hello" }], message: "and?" });
    expect(H.systems[1]).toMatch(/Do not greet again/);
  });
});

describe("§3 database tool — pure core", () => {
  const allowed = new Set(["id", "title", "status", "createdAt"]);

  it("row guard is ≥ 10,000 and configurable", () => {
    expect(core.rowMax(undefined)).toBe(10_000);
    expect(core.rowMax("50000")).toBe(50_000);
    expect(core.rowMax("5")).toBe(10_000);
  });

  it("builds parameterized SELECT with paging probe and rejects unknown columns / ops", () => {
    const b = core.buildSelect("Task", { filters: [{ column: "status", op: "in", value: ["open", "blocked"] }, { column: "title", op: "like", value: "%x%" }], orderBy: "createdAt", desc: true, limit: 50, offset: 100 }, allowed);
    expect(b.sql).toBe("SELECT `id`, `title`, `status`, `createdAt` FROM `Task` WHERE `status` IN (?, ?) AND `title` LIKE ? ORDER BY `createdAt` DESC LIMIT ? OFFSET ?");
    expect(b.params).toEqual(["open", "blocked", "%x%", 51, 100]);
    expect(() => core.buildSelect("Task", { filters: [{ column: "passwordHash", op: "eq", value: 1 }] }, allowed)).toThrow(/Unknown/);
    expect(() => core.buildWhere([{ column: "id", op: "drop" }], allowed)).toThrow(/Unknown filter op/);
    expect(() => core.buildWhere([{ column: "id", op: "eq", value: { $gt: 1 } }], allowed)).toThrow();
  });

  it("builds grouped queries", () => {
    const g = core.buildGroup("Task", { groupBy: ["status"], metrics: [{ fn: "count" }] }, allowed);
    expect(g.sql).toBe("SELECT `status`, COUNT(*) AS `count` FROM `Task` GROUP BY `status` ORDER BY `count` DESC LIMIT ? OFFSET ?");
  });

  it("strips secret columns and pages with nextSkip", () => {
    expect(core.readableColumns(["id", "passwordHash", "apiKey", "email", "access_token_enc"])).toEqual(["id", "email"]);
    const p = core.pageResult([{ a: 1 }, { a: 2 }, { a: 3 }], 2, 10);
    expect(p).toEqual({ rows: [{ a: 1 }, { a: 2 }], hasMore: true, nextSkip: 12 });
  });

  it("the model's read is budgeted with the cut stated, never silent", () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ id: i, title: "x".repeat(50) }));
    const f = JSON.parse(core.factsForModel({ op: "select" }, rows, 3000));
    expect(f.rowsReturned).toBe(500);
    expect(f.rowsShownToYou).toBeLessThan(500);
    expect(f.note).toMatch(/ALL 500 rows/);
    expect(core.budgetedJson("y".repeat(5000), 1000)).toMatch(/\[cut:/);
  });
});

function fakeSources(log: string[]) {
  const cols: Record<string, string[]> = { Task: ["id", "title", "status"], User: ["id", "email", "passwordHash"], Session: ["id", "sessionToken"] };
  const exec = async (sql: string, params: unknown[] = []) => {
    log.push(sql);
    if (sql.includes("information_schema.`TABLES`")) return Object.keys(cols).map((name) => ({ name, est: 3 }));
    if (sql.includes("information_schema.`COLUMNS`")) return (cols[String(params[0])] ?? []).map((c) => ({ name: c, type: "varchar", ckey: c === "id" ? "PRI" : "", nullable: "NO" }));
    if (sql.startsWith("SELECT COUNT(*)")) return [{ count: 3 }];
    const limit = Number(params[params.length - 2]);
    const offset = Number(params[params.length - 1]);
    const all = [{ id: "1", title: "a", status: "open" }, { id: "2", title: "b", status: "done" }, { id: "3", title: "c", status: "open" }];
    return all.slice(offset, offset + limit);
  };
  return () => [{ schema: "app" as const, exec }];
}

describe("§3 database tool — access + paging", () => {
  it("admin lists every table except blocked ones", async () => {
    const r = await runDatabaseTool(admin, { op: "list" }, { sources: fakeSources([]) });
    const names = (r.data.tables as Array<{ table: string }>).map((t) => t.table);
    expect(names).toEqual(["Task", "User"]);
  });

  it("describe hides secret columns; select never selects them", async () => {
    const log: string[] = [];
    const d = await runDatabaseTool(admin, { op: "describe", table: "User" }, { sources: fakeSources(log) });
    expect((d.data.columns as Array<{ column: string }>).map((c) => c.column)).toEqual(["id", "email"]);
    expect(d.data.hiddenSecretColumns).toBe(1);
    await runDatabaseTool(admin, { op: "select", table: "User" }, { sources: fakeSources(log) });
    expect(log.some((s) => s.includes("passwordHash"))).toBe(false);
  });

  it("select pages: every row to the user's table, nextSkip when more", async () => {
    const r = await runDatabaseTool(admin, { op: "select", table: "Task", limit: 2 }, { sources: fakeSources([]) });
    expect(r.table?.rows).toHaveLength(2);
    expect(r.data.nextSkip).toBe(2);
    const r2 = await runDatabaseTool(admin, { op: "select", table: "Task", limit: 2, offset: 2 }, { sources: fakeSources([]) });
    expect(r2.data.nextSkip).toBeNull();
    expect(r2.table?.rows).toHaveLength(1);
  });

  it("non-admin staff are refused by default; with the policy on they never see admin tables", async () => {
    await expect(runDatabaseTool(staff, { op: "list" }, { sources: fakeSources([]) })).rejects.toThrow(/not enabled/);
    process.env.IRIS_ACCESS_POLICY = JSON.stringify({ user: { databaseRead: true } });
    const r = await runDatabaseTool(staff, { op: "list" }, { sources: fakeSources([]) });
    const names = (r.data.tables as Array<{ table: string }>).map((t) => t.table);
    expect(names).toContain("Task");
    expect(names).not.toContain("User");
    await expect(runDatabaseTool(staff, { op: "select", table: "User" }, { sources: fakeSources([]) })).rejects.toThrow(/Unknown or unreadable table/);
    await expect(runDatabaseTool(invoiceOnly, { op: "list" }, { sources: fakeSources([]) })).rejects.toThrow();
  });
});

describe("§6 knowledge, §7 conduct, §2 speakable", () => {
  it("chunks markdown by heading and ranks by relevance", () => {
    const chunks = chunkMarkdown("docs/x.md", "# Intro\nhello\n## Forwarding\nInvoices are forwarded to finance.\n## SEO\nclicks and impressions", false);
    expect(chunks.map((c) => c.heading)).toEqual(["Intro", "Forwarding", "SEO"]);
    expect(rankChunks(chunks, "how are invoices forwarded")[0].heading).toBe("Forwarding");
  });

  it("greets by the person's local hour, never 'Good night'", () => {
    expect(greetingFor("Asia/Kolkata", new Date("2026-12-07T03:00:00Z"))).toBe("Good morning");
    expect(greetingFor("Asia/Kolkata", new Date("2026-12-07T09:00:00Z"))).toBe("Good afternoon");
    expect(greetingFor("Asia/Kolkata", new Date("2026-12-07T13:00:00Z"))).toBe("Good evening");
    expect(greetingFor("Asia/Kolkata", new Date("2026-12-07T20:00:00Z"))).toBe("Hello");
    expect(greetingFor("Not/AZone", new Date("2026-12-07T03:00:00Z"))).toBe("Good morning"); // falls back to IST
    expect(greetingInstruction(false, "UTC", "X")).toMatch(/Do not greet/);
  });

  it("never speaks URLs, emails, phone numbers or long ids — keeps dates", () => {
    const s = speakable("Mail ops@atlas.edu or call +91 98765 43210, see https://x.com/a?b=1, id cm3xk9z0a1b2c3d4, due 2026-12-07.");
    expect(s).not.toMatch(/ops@atlas|98765|https|cm3xk9z0a1b2c3d4/);
    expect(s).toMatch(/2026-12-07/);
    expect(s).toMatch(/on screen/);
  });
});

describe("§2 voice helpers", () => {
  it("low-confidence utterances go to the box, not out", () => {
    expect(routeUtterance("create a task", [0.9])).toBe("send");
    expect(routeUtterance("create a task", [0.3])).toBe("box");
    expect(routeUtterance("create a task", [])).toBe("send"); // engine reports none
    expect(routeUtterance("  ", [0.9])).toBe("drop");
  });

  it("prefers an Indian, female device voice; male voices last", () => {
    const v = pickVoice([{ name: "Google UK English Male", lang: "en-GB" }, { name: "Rishi", lang: "en-IN" }, { name: "Veena", lang: "en-IN" }], "en-IN");
    expect(v?.name).toBe("Veena");
  });
});

describe("§5 MCP", () => {
  const safe = { id: "U1", name: "Asha Admin", email: "a@x.com", role: "admin" as const, status: "active" as const, accessScope: "full" as const, lastLoginAt: null, createdAt: new Date(0) };

  it("tokens: prefix, hash, bearer parsing", () => {
    const t = generateToken();
    expect(t.startsWith("irs_")).toBe(true);
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(bearerToken(`Bearer ${t}`)).toBe(t);
    expect(bearerToken("Bearer atl_x")).toBeNull();
  });

  it("initialize, tools/list (no raw write tools), notifications get no reply", async () => {
    const init = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, safe)) as { result: { protocolVersion: string; capabilities: Record<string, unknown> } };
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.capabilities).toHaveProperty("tools");
    const list = (await handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, safe)) as { result: { tools: Array<{ name: string }> } };
    const names = list.result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["iris_ask", "iris_confirm", "iris_cancel", "iris_pending", "iris_brain", "search_docs", "iris_database"]));
    expect(names).not.toContain("create_task");
    expect(names).not.toContain("navigate");
    expect(await handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, safe)).toBeNull();
    const bad = (await handleMcp({ jsonrpc: "2.0", id: 3, method: "nope" }, safe)) as { error: { code: number } };
    expect(bad.error.code).toBe(-32601);
  });

  it("iris_ask is propose-only: a write becomes a proposal, nothing runs", async () => {
    H.responses = [{ content: [{ type: "tool_use", id: "t1", name: "create_task", input: { title: "Fix" } }], stop_reason: "tool_use" }];
    const res = (await handleMcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "iris_ask", arguments: { question: "create a task Fix", mode: "agent" } } }, safe)) as { result: { content: Array<{ text: string }> } };
    const body = JSON.parse(res.result.content[0].text);
    expect(body.proposal).toMatchObject({ id: "P1", status: "proposed" });
    const { createTask } = await import("@/app/work/actions");
    expect(createTask).not.toHaveBeenCalled();
  });

  it("an invoice-only token sees no database tool", () => {
    const names = mcpTools({ ...safe, accessScope: "invoice_only", role: "user" }).map((t) => t.name);
    expect(names).not.toContain("iris_database");
  });

  it("runAsUser makes getCurrentUser() the token's user (same guards as a click)", async () => {
    expect(await getCurrentUser()).toBeNull();
    const seen = await runAsUser(safe, () => getCurrentUser());
    expect(seen?.email).toBe("a@x.com");
  });

  it("connect snippets carry the URL and token", () => {
    const s = mcpSnippets("https://wi.example/mcp", "irs_abc");
    expect(s.claudeCode).toContain("--transport http iris https://wi.example/mcp");
    expect(s.claudeCode).toContain("Bearer irs_abc");
    expect(JSON.parse(s.json).iris.url).toBe("https://wi.example/mcp");
  });
});
