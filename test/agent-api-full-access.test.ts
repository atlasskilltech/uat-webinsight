import { describe, it, expect, vi, beforeEach } from "vitest";
import { generateKey, hashKey, keyLast4 } from "@/lib/agent-api/keys";
import { SCOPE_IDS, FULL_ACCESS_SCOPE, PRESETS, accessLabel, hasFullAccess, normaliseScopes } from "@/lib/agent-api/scopes";
import { ACTIONS } from "@/lib/agent-api/actions";
import { setStoredPolicy } from "@/lib/web-agent/modes";

/**
 * Agent API "Full access" (the opt-in `actions.write` scope): an EXISTING key
 * gains write actions by a scope change only. Read-only keys are unchanged,
 * in-app IRIS read tools never gain write actions, and every write runs AS
 * the named user through the IRIS ledger (propose → executeConfirmedAction).
 */

const KEY = generateKey();
const state = {
  keyRow: {
    id: "k1",
    name: "IntelligenceOS",
    keyHash: hashKey(KEY),
    keyLast4: keyLast4(KEY),
    scopes: [...SCOPE_IDS] as string[],
    requireUser: true,
    allowedIps: null as string | null,
    expiresAt: null as Date | null,
    revoked: false,
    revokedAt: null,
    revokedBy: null,
    lastUsedAt: null,
    createdBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  users: [] as Array<{ id: string; email: string; name: string; role: string; status: string; accessScope: string; createdAt: Date }>,
};

vi.mock("@/lib/db", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM `AgentApiKey`")) return params[0] === state.keyRow.keyHash ? { ...state.keyRow } : null;
    if (sql.includes("FROM `User`")) {
      const email = String(params[0]).toLowerCase();
      return state.users.find((u) => u.email.toLowerCase() === email && u.status === "active") ?? null;
    }
    return null;
  }),
  execute: vi.fn(async () => ({ affectedRows: 1 })),
  transaction: vi.fn(),
  json: (v: unknown) => (v == null ? null : JSON.stringify(v)),
}));

vi.mock("@/app/work/actions", () => ({ createTask: vi.fn(), addWorkLog: vi.fn() }));
vi.mock("@/app/issues/actions", () => ({ createIssue: vi.fn() }));
vi.mock("@/app/inspector/actions", () => ({ runAudit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/web-agent/settings-store", () => ({ refreshIrisSettings: vi.fn(async () => {}) }));

const ledger = {
  proposeAction: vi.fn(async (i: { tool: string; args: Record<string, unknown>; summary: string; source: string }) => ({ id: "L1", ...i })),
  consumeQuestion: vi.fn(async () => ({ ok: true, used: 1 })),
  cancelAction: vi.fn(async () => true),
};
vi.mock("@/lib/web-agent/ledger", async (orig) => ({ ...(await orig<object>()), ...ledger }));

const orchestrator = {
  executeConfirmedAction: vi.fn(async (input: { id: string }) => (void input, { ok: true, assistantText: "Task created.", navigate: { path: "/work", label: "My Work" } })),
  runWebAgent: vi.fn(),
};
vi.mock("@/lib/web-agent/orchestrator", () => orchestrator);

const acting: string[] = [];
vi.mock("@/lib/auth/acting-user", () => ({
  runAsUser: vi.fn(async (u: { email: string }, fn: () => Promise<unknown>) => {
    acting.push(u.email);
    return fn();
  }),
  actingUser: () => undefined,
}));

const { handleAgentRequest } = await import("@/lib/agent-api/handler");
const { WRITE_ACTIONS } = await import("@/lib/agent-api/write-actions");
const { readToolsFor } = await import("@/lib/web-agent/tools");

const STAFF = "staff@x.com";
function req(path: string, { method = "GET", user = STAFF, body }: { method?: string; user?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${KEY}` };
  if (user) headers["x-intelligenceos-user"] = user;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://insight.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const segs = (p: string) => p.split("?")[0].split("/").filter(Boolean);
const post = (p: string, body?: unknown, user: string | null = STAFF) => handleAgentRequest(req(p, { method: "POST", body, user }), segs(p), "POST");
const manifestIds = async (user: string | null = STAFF) =>
  ((await handleAgentRequest(req("/manifest", { user }), ["manifest"], "GET")).body as { actions: Array<{ id: string }> }).actions.map((a) => a.id);

beforeEach(() => {
  state.keyRow.scopes = [...SCOPE_IDS];
  state.keyRow.revoked = false;
  state.users = [
    { id: "u1", email: STAFF, name: "Staff", role: "user", status: "active", accessScope: "full", createdAt: new Date() },
    { id: "u2", email: "boss@x.com", name: "Boss", role: "admin", status: "active", accessScope: "full", createdAt: new Date() },
  ];
  setStoredPolicy(null);
  acting.length = 0;
  vi.clearAllMocks();
});

describe("scope catalogue", () => {
  it("Full access is opt-in: not in SCOPE_IDS nor the Read-everything preset", () => {
    expect(SCOPE_IDS).not.toContain(FULL_ACCESS_SCOPE);
    expect(PRESETS.read_all.scopes).not.toContain(FULL_ACCESS_SCOPE);
    expect(normaliseScopes([FULL_ACCESS_SCOPE, "work.read", "bogus"])).toEqual(["work.read", FULL_ACCESS_SCOPE]);
  });

  it("labels keys honestly", () => {
    expect(accessLabel(SCOPE_IDS)).toBe("Read only (all areas)");
    expect(accessLabel(["work.read"])).toBe("Read only");
    expect(accessLabel([...SCOPE_IDS, FULL_ACCESS_SCOPE])).toBe("Full access (all areas)");
    expect(accessLabel(["work.read", FULL_ACCESS_SCOPE])).toBe("Full access");
    expect(hasFullAccess(SCOPE_IDS)).toBe(false);
  });

  it("write actions are POST/write and never part of ACTIONS or in-app read tools", () => {
    for (const a of WRITE_ACTIONS) {
      expect(a.method).toBe("POST");
      expect(a.risk).toBe("write");
      expect(a.scope).toBe(FULL_ACCESS_SCOPE);
      expect(ACTIONS.find((r) => r.id === a.id)).toBeUndefined();
    }
    const names = readToolsFor(null, [...SCOPE_IDS, FULL_ACCESS_SCOPE], null).map((t) => t.name);
    for (const a of WRITE_ACTIONS) expect(names).not.toContain(`read_${a.id}`);
  });
});

describe("read-only key (unchanged behaviour)", () => {
  it("manifest has no write actions and a write call is refused with KEY_READ_ONLY", async () => {
    const ids = await manifestIds();
    expect(ids).toContain("search_tasks");
    for (const a of WRITE_ACTIONS) expect(ids).not.toContain(a.id);
    const r = await post("/tasks", { title: "x" });
    expect(r.status).toBe(403);
    expect((r.body as { code: string }).code).toBe("KEY_READ_ONLY");
    expect(ledger.proposeAction).not.toHaveBeenCalled();
  });

  it("reads still work", async () => {
    expect((await handleAgentRequest(req("/tasks"), ["tasks"], "GET")).status).toBe(200);
  });
});

describe("Full-access key (same key, scope added)", () => {
  beforeEach(() => {
    state.keyRow.scopes = [...SCOPE_IDS, FULL_ACCESS_SCOPE];
  });

  it("manifest lists reads AND write actions, with Full access label", async () => {
    const r = await handleAgentRequest(req("/manifest"), ["manifest"], "GET");
    const body = r.body as { key: { access: string }; actions: Array<{ id: string; method: string; risk: string }> };
    expect(body.key.access).toBe("Full access (all areas)");
    const ids = body.actions.map((a) => a.id);
    expect(ids).toContain("search_tasks");
    const adminOnly = new Set(["sync_google_data", "send_test_report", "send_test_alert"]);
    for (const a of WRITE_ACTIONS) expect(ids.includes(a.id), a.id).toBe(!adminOnly.has(a.id));
    // An admin gets the admin-only ones too.
    const adminIds = await manifestIds("boss@x.com");
    for (const a of WRITE_ACTIONS) expect(adminIds, a.id).toContain(a.id);
    expect(body.actions.find((a) => a.id === "create_task")).toMatchObject({ method: "POST", risk: "write" });
  });

  it("invoice write actions need invoices.read on the key too", async () => {
    expect(await manifestIds()).toContain("approve_invoice_forward");
    state.keyRow.scopes = SCOPE_IDS.filter((x) => x !== "invoices.read").concat(FULL_ACCESS_SCOPE);
    const ids = await manifestIds();
    expect(ids).toContain("create_task");
    expect(ids).not.toContain("approve_invoice_forward");
  });

  it("the manifest without a user offers no write actions", async () => {
    const ids = await manifestIds(null);
    for (const a of WRITE_ACTIONS) expect(ids).not.toContain(a.id);
  });

  it("create_task runs as the named user through the ledger (JSON body)", async () => {
    const r = await post("/tasks", { title: "Fix sitemap", priority: "high", junk: "ignored" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, done: true, actionId: "L1", openPage: "https://insight.example/work" });
    expect(ledger.proposeAction).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "create_task", source: "api", requesterEmail: STAFF, args: { title: "Fix sitemap", priority: "high" } }),
    );
    expect(orchestrator.executeConfirmedAction).toHaveBeenCalledWith(expect.objectContaining({ id: "L1" }));
    expect(acting).toEqual([STAFF]);
  });

  it("params may also come in the query string", async () => {
    const r = await handleAgentRequest(req("/work-logs?summary=Fixed%20tags", { method: "POST" }), ["work-logs"], "POST");
    expect(r.status).toBe(200);
    expect(ledger.proposeAction).toHaveBeenCalledWith(expect.objectContaining({ tool: "add_work_log", args: { summary: "Fixed tags" } }));
  });

  it("validates required and enum params (400) before anything is written", async () => {
    expect((await post("/tasks", {})).status).toBe(400);
    expect((await post("/issues", { title: "x", severity: "huge" })).status).toBe(400);
    expect(ledger.proposeAction).not.toHaveBeenCalled();
  });

  it("rejects a non-JSON body (400)", async () => {
    const bad = new Request("https://insight.example/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "x-intelligenceos-user": STAFF, "content-type": "application/json" },
      body: "{not json",
    });
    expect((await handleAgentRequest(bad, ["tasks"], "POST")).status).toBe(400);
  });

  it("a failed change is reported (422), not as success", async () => {
    orchestrator.executeConfirmedAction.mockResolvedValueOnce({ ok: false, assistantText: "Title is required.", navigate: undefined as never });
    const r = await post("/tasks", { title: "x" });
    expect(r.status).toBe(422);
  });

  it("a write call naming no user is refused (USER_REQUIRED)", async () => {
    const r = await post("/tasks", { title: "x" }, null);
    expect(r.status).toBe(403);
    expect((r.body as { code: string }).code).toBe("USER_REQUIRED");
  });

  it("the IRIS role policy still applies: a role with changes off gets USER_CANNOT_CHANGE", async () => {
    setStoredPolicy(JSON.stringify({ user: { actions: false } }));
    const ids = await manifestIds();
    expect(ids).not.toContain("create_task");
    const r = await post("/tasks", { title: "x" });
    expect(r.status).toBe(403);
    expect((r.body as { code: string }).code).toBe("USER_CANNOT_CHANGE");
    // An admin (policy still allows) can.
    expect((await post("/tasks", { title: "x" }, "boss@x.com")).status).toBe(200);
  });

  it("invoice-only users are still refused entirely", async () => {
    state.users.push({ id: "u3", email: "fin@x.com", name: "Fin", role: "user", status: "active", accessScope: "invoice_only", createdAt: new Date() });
    expect((await post("/tasks", { title: "x" }, "fin@x.com")).status).toBe(403);
  });

  it("iris_act carries out the prepared change at once", async () => {
    orchestrator.runWebAgent.mockResolvedValueOnce({ ok: true, assistantText: "Prepared.", confirm: { id: "P9", tool: "create_task", args: { title: "x" }, summary: 'Create a task "x".' } });
    const r = await post("/iris/act", { instruction: "create a task x" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ done: true, change: { id: "P9" } });
    expect(orchestrator.runWebAgent).toHaveBeenCalledWith(expect.objectContaining({ mode: "agent", source: "api" }));
    expect(orchestrator.executeConfirmedAction).toHaveBeenCalledWith(expect.objectContaining({ id: "P9" }));
  });

  it("iris_act with nothing to change just answers", async () => {
    orchestrator.runWebAgent.mockResolvedValueOnce({ ok: true, assistantText: "You have 3 open tasks." });
    const r = await post("/iris/act", { instruction: "how many tasks?" });
    expect(r.body).toMatchObject({ done: false, answer: "You have 3 open tasks." });
    expect(orchestrator.executeConfirmedAction).not.toHaveBeenCalled();
  });

  it("iris_confirm and iris_cancel act on a waiting proposal", async () => {
    expect((await post("/iris/confirm", { id: "P1" })).status).toBe(200);
    expect((await post("/iris/cancel", { id: "P2" })).status).toBe(200);
    expect(ledger.cancelAction).toHaveBeenCalledWith("P2", STAFF);
  });

  it("GET routes are unaffected by POST routes on the same path", async () => {
    expect((await handleAgentRequest(req("/tasks"), ["tasks"], "GET")).status).toBe(200);
    expect((await handleAgentRequest(req("/nothing", { method: "POST" }), ["nothing"], "POST")).status).toBe(404);
  });
});
