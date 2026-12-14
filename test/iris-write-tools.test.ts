/* eslint-disable @typescript-eslint/no-unused-vars -- mock signatures name their params for typed .mock.calls */
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * IRIS write tools (src/lib/web-agent/write-tools.ts): the catalogue that lets
 * IRIS automate the website side of Web Insight — in the app, over MCP and
 * through the Agent API. Server actions are mocked: these tests check what the
 * tools send them (partial updates keep the other fields), validation, "not
 * found" reporting, and who is offered which tool.
 */

const rows: Record<string, Record<string, unknown>> = {
  T1: { id: "T1", title: "Fix sitemap", description: "old", category: "seo", status: "in_progress", priority: "high", dueDate: new Date("2026-12-20T00:00:00Z"), progress: 40, notes: null },
  I1: { id: "I1", title: "Broken canonical", urls: JSON.stringify(["https://a.example/x", "https://a.example/y"]), category: "other", severity: "high", priority: "medium", status: "open", approvalStatus: "pending" },
  R1: { id: "R1", organisation: "Rival", observation: "New blog", researchDate: new Date("2026-12-01T00:00:00Z"), isAssumption: 1, category: "seo", effort: "medium", recommendation: "investigate", status: "new" },
};

vi.mock("@/lib/db", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async (sql: string, params: unknown[]) => rows[String(params[0])] ?? null),
  execute: vi.fn(async () => ({ affectedRows: 1 })),
  json: (v: unknown) => JSON.stringify(v),
}));

const ok = (message: string, id?: string) => ({ status: "success" as const, message, id });
const work = {
  createTask: vi.fn(async (_p: unknown, _f: FormData) => ok("Task created.", "T9")),
  updateTask: vi.fn(async (_p: unknown, _f: FormData) => ok("Task updated.", "T1")),
  setTaskStatus: vi.fn(async (_id: string, _s: string) => {}),
  deleteTask: vi.fn(async (_id: string) => {}),
  addWorkLog: vi.fn(async (_p: unknown, _f: FormData) => ok("Work log added.")),
  deleteWorkLog: vi.fn(async (_id: string) => {}),
};
const issues = {
  createIssue: vi.fn(async () => ok("Issue recorded.", "I9")),
  updateIssue: vi.fn(async (_p: unknown, _f: FormData) => ok("Issue updated.", "I1")),
  setIssueStatus: vi.fn(async () => {}),
  deleteIssue: vi.fn(async () => {}),
};
const competitors = {
  createResearch: vi.fn(async (_p: unknown, _f: FormData) => ok("Research entry added.")),
  updateResearch: vi.fn(async (_p: unknown, _f: FormData) => ok("Research entry updated.")),
  setResearchStatus: vi.fn(async () => {}),
  deleteResearch: vi.fn(async () => {}),
};
vi.mock("@/app/work/actions", () => work);
vi.mock("@/app/issues/actions", () => issues);
vi.mock("@/app/competitors/actions", () => competitors);
vi.mock("@/app/inspector/actions", () => ({ runAudit: vi.fn(async () => ok("Audit complete.", "A1")), deleteAudit: vi.fn(), createIssueFromFinding: vi.fn() }));
vi.mock("@/app/operations/actions", () => ({}));
vi.mock("@/app/reports/actions", () => ({}));
vi.mock("@/app/settings/actions", () => ({}));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));

const { allWriteTools, writeToolsFor, WRITE_TOOL_NAMES } = await import("@/lib/web-agent/write-tools");
const { toolsFor } = await import("@/lib/web-agent/tools");

const STAFF = { email: "s@x.com", name: "S", role: "user" as const, accessScope: "full" as const };
const ADMIN = { ...STAFF, email: "a@x.com", role: "admin" as const };
const tool = (name: string) => allWriteTools().find((t) => t.name === name)!;
const form = (f: FormData) => Object.fromEntries(f.entries());

beforeEach(() => vi.clearAllMocks());

describe("catalogue", () => {
  it("every tool is consequential with a unique name, API path and an object schema", () => {
    const tools = allWriteTools();
    expect(tools.length).toBeGreaterThanOrEqual(30);
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    expect(new Set(tools.map((t) => t.apiPath)).size).toBe(tools.length);
    for (const t of tools) {
      expect(t.consequential, t.name).toBe(true);
      expect((t.inputSchema as { type: string }).type).toBe("object");
      expect(typeof t.readback).toBe("function");
    }
    expect(WRITE_TOOL_NAMES).toEqual(tools.map((t) => t.name));
  });

  it("deletes, removals, disconnects and outgoing email always ask (destructive); nothing else does", () => {
    const alwaysAsk = /^(delete_|remove_|disconnect_)|^approve_invoice_forward$|^forward_invoice_email$/;
    for (const t of allWriteTools()) expect(!!t.destructive, t.name).toBe(alwaysAsk.test(t.name));
  });

  it("keeps the original four tools (create_task, add_work_log, record_issue, start_audit) and their API paths", () => {
    expect(tool("create_task").apiPath).toBe("/tasks");
    expect(tool("add_work_log").apiPath).toBe("/work-logs");
    expect(tool("record_issue").apiPath).toBe("/issues");
    expect(tool("start_audit").apiPath).toBe("/inspector/audits");
  });

  it("never offers security-sensitive changes", () => {
    for (const name of WRITE_TOOL_NAMES) expect(name).not.toMatch(/user|key|token|policy|full_access|settings/);
  });

  it("admin-only tools go to admins only", () => {
    const staff = writeToolsFor(STAFF).map((t) => t.name);
    const admin = writeToolsFor(ADMIN).map((t) => t.name);
    expect(staff).not.toContain("sync_google_data");
    expect(admin).toContain("sync_google_data");
    expect(admin.length).toBeGreaterThan(staff.length);
  });

  it("IRIS gets them in Agent mode only, and never as read tools", () => {
    const agent = toolsFor(STAFF, { mode: "agent" }).map((t) => t.name);
    const chat = toolsFor(STAFF, { mode: "chat" }).map((t) => t.name);
    expect(agent).toContain("update_task");
    expect(agent).toContain("delete_report");
    for (const name of WRITE_TOOL_NAMES) expect(chat).not.toContain(name);
  });
});

describe("partial updates keep every other field", () => {
  it("update_task changes only what was given", async () => {
    const out = await tool("update_task").run({ id: "T1", status: "completed" });
    expect((out.data as { ok: boolean }).ok).toBe(true);
    const sent = form(work.updateTask.mock.calls[0][1]);
    expect(sent).toMatchObject({ id: "T1", title: "Fix sitemap", description: "old", status: "completed", priority: "high", dueDate: "2026-12-20", progress: "40" });
    expect(sent).not.toHaveProperty("notes"); // still blank
  });

  it("update_task can clear a field with an empty value", async () => {
    await tool("update_task").run({ id: "T1", description: "" });
    expect(form(work.updateTask.mock.calls[0][1])).not.toHaveProperty("description");
  });

  it("update_issue keeps the stored URLs", async () => {
    await tool("update_issue").run({ id: "I1", status: "fixed" });
    expect(form(issues.updateIssue.mock.calls[0][1])).toMatchObject({ title: "Broken canonical", status: "fixed", urls: "https://a.example/x\nhttps://a.example/y" });
  });

  it("update_competitor_research keeps the assumption flag and dates", async () => {
    await tool("update_competitor_research").run({ id: "R1", status: "actioned" });
    expect(form(competitors.updateResearch.mock.calls[0][1])).toMatchObject({ isAssumption: "true", researchDate: "2026-12-01", status: "actioned" });
  });

  it("an unknown id is reported, not silently ignored", async () => {
    const out = await tool("update_task").run({ id: "NOPE", title: "x" });
    expect(out.data).toMatchObject({ ok: false });
    expect(work.updateTask).not.toHaveBeenCalled();
  });
});

describe("status changes and deletes", () => {
  it("set_task_status validates the status", async () => {
    const out = await tool("set_task_status").run({ id: "T1", status: "finished" });
    expect(out.data).toMatchObject({ ok: false });
    expect(work.setTaskStatus).not.toHaveBeenCalled();
  });

  it("acts on several ids and lists the ones not found", async () => {
    const out = await tool("set_task_status").run({ id: "T1, NOPE", status: "completed" });
    expect(work.setTaskStatus).toHaveBeenCalledTimes(1);
    expect(work.setTaskStatus).toHaveBeenCalledWith("T1", "completed");
    expect(out.data).toMatchObject({ ok: true, done: ["T1"], missing: ["NOPE"] });
  });

  it("delete_task calls the app's delete for each found id", async () => {
    const out = await tool("delete_task").run({ id: "T1" });
    expect(work.deleteTask).toHaveBeenCalledWith("T1");
    expect(out.data).toMatchObject({ ok: true });
  });
});

describe("creates", () => {
  it("create_task passes only known fields", async () => {
    await tool("create_task").run({ title: "New", priority: "urgent", bogus: "x" });
    const sent = form(work.createTask.mock.calls[0][1]);
    expect(sent).toEqual({ title: "New", priority: "urgent" });
  });

  it("add_work_log defaults the date to today", async () => {
    await tool("add_work_log").run({ summary: "Did things" });
    expect(form(work.addWorkLog.mock.calls[0][1]).date).toBe(new Date().toISOString().slice(0, 10));
  });

  it("a validation error from the app comes back with its field errors", async () => {
    work.createTask.mockResolvedValueOnce({ status: "error", message: "Fix the errors.", fieldErrors: { title: "Title is required" } } as never);
    const out = await tool("create_task").run({ title: "" });
    expect(out.data).toMatchObject({ ok: false, fieldErrors: { title: "Title is required" } });
    expect(out.navigate).toBeUndefined();
  });
});
