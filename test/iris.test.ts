import { describe, it, expect, vi, beforeEach } from "vitest";
import { generateKey, hashKey, keyLast4 } from "@/lib/agent-api/keys";

/**
 * IRIS, Web Insight's portal agent: redaction rules, activity status
 * derivation, manifest gating of ask_iris / iris_brain / iris_memory /
 * iris_activity, brain observations from a fixture, the read-only memory scan
 * against a stubbed database, and the deterministic (no-LLM) ask answer.
 */

// ─── Mocks (DB, metrics, LLM) ─────────────────────────────────────
const KEY = generateKey();
const S = vi.hoisted(() => ({
  scopes: [] as string[],
  users: [] as Array<{ email: string; name: string; role: string; status: string; accessScope: string }>,
  apiLog: [] as Array<Record<string, unknown>>,
  sqlSeen: [] as string[],
}));

vi.mock("@/lib/db", () => ({
  query: vi.fn(async (sql: string) => {
    S.sqlSeen.push(sql);
    if (sql.includes("FROM `Task`")) return [{ total: 10, open: 6, overdue: 3, overdueHi: 1, blocked: 1, dueSoon: 2 }];
    if (sql.includes("GROUP BY `severity`")) return [{ severity: "critical", c: 1 }, { severity: "medium", c: 4 }];
    if (sql.includes("FROM `TechnicalIssue`")) return [{ pending: 2, oldestCritical: new Date(Date.now() - 5 * 86_400_000) }];
    if (sql.includes("FROM `AgentApiLog`")) return S.apiLog;
    return [];
  }),
  queryOne: vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM `AgentApiKey`")) {
      return params[0] === hashKey(KEY)
        ? {
            id: "k1", name: "IntelligenceOS", keyHash: hashKey(KEY), keyLast4: keyLast4(KEY), scopes: S.scopes,
            requireUser: false, allowedIps: null, expiresAt: null, revoked: false, revokedAt: null, revokedBy: null,
            lastUsedAt: null, createdBy: null, createdAt: new Date(), updatedAt: new Date(),
          }
        : null;
    }
    if (sql.includes("FROM `User`")) {
      const email = String(params[0]).toLowerCase();
      return S.users.find((u) => u.email.toLowerCase() === email && u.status === "active") ?? null;
    }
    return null;
  }),
  execute: vi.fn(async () => ({ affectedRows: 1 })),
  transaction: vi.fn(),
  getPool: vi.fn(() => {
    throw new Error("no pool in tests");
  }),
  json: (v: unknown) => (v == null ? null : JSON.stringify(v)),
}));

vi.mock("@/lib/invoice/db", () => ({
  iQuery: vi.fn(async () => []),
  getInvoicePool: vi.fn(() => {
    throw new Error("no pool in tests");
  }),
  isMissingTableError: () => false,
}));

vi.mock("@/lib/metrics", () => ({
  getSeoWithComparison: vi.fn(),
  getAnalyticsWithComparison: vi.fn(),
  getTrend: vi.fn(),
  getTopPages: vi.fn(),
  getTopQueries: vi.fn(),
  getLatestDataDate: vi.fn(async () => null),
}));

vi.mock("@/lib/invoice/agent/llm", () => ({
  aiConfigured: () => false,
  webAgentConfigured: () => false,
  agentModel: () => "test-model",
  callLlm: vi.fn(async () => {
    throw new Error("LLM must not be called in these tests");
  }),
}));

// The in-app agent's write tools import server actions (auth); stub them.
vi.mock("@/app/work/actions", () => ({ createTask: vi.fn(), addWorkLog: vi.fn() }));
vi.mock("@/app/issues/actions", () => ({ createIssue: vi.fn() }));
vi.mock("@/app/inspector/actions", () => ({ runAudit: vi.fn() }));

const redact = await import("@/lib/iris/redact");
const act = await import("@/lib/iris/activity-core");
const { buildObservations, buildVolumes, isStale } = await import("@/lib/iris/brain-core");
const mem = await import("@/lib/iris/memory-core");
const askCore = await import("@/lib/iris/ask-core");
const { handleAgentRequest } = await import("@/lib/agent-api/handler");
const { allowedActions } = await import("@/lib/agent-api/actions");
const { resetBrainCache } = await import("@/lib/iris/brain");
const { toolsFor } = await import("@/lib/web-agent/tools");

// Every Agent API action call names a person (owner rule: no user → 403 USER_REQUIRED).
const ADMIN = "boss@x.com";
function req(path: string, { user = ADMIN }: { user?: string | null } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${KEY}` };
  if (user) headers["x-intelligenceos-user"] = user;
  return new Request(`https://insight.example/api/agent-api${path}`, { headers });
}

beforeEach(() => {
  S.scopes = ["overview.read", "work.read", "issues.read"];
  S.users = [{ email: ADMIN, name: "Boss", role: "admin", status: "active", accessScope: "full" }];
  S.apiLog = [];
  S.sqlSeen = [];
  resetBrainCache();
});

// ─── Redaction (Amendment 1 + 2) ──────────────────────────────────
describe("redaction", () => {
  it("matches on tokens: business names keep values, secrets and personal fields do not", () => {
    for (const keep of ["company", "program_name", "school_name", "course_name", "academic_session_id", "session_name", "status", "expansion"]) {
      expect(redact.classifyField(keep), keep).toBeNull();
    }
    for (const secret of ["pan_number", "api_key", "apiKey", "session_token", "sessionKey", "password", "keyHash", "access_token_enc", "bank_details_enc", "dob"]) {
      expect(redact.classifyField(secret), secret).toBe("secret");
    }
    for (const personal of ["first_name", "fatherMobile", "email", "user_email", "name", "fullName", "address", "contact_phone"]) {
      expect(redact.classifyField(personal), personal).toBe("personal");
    }
  });

  it("drops sampled values that look personal", () => {
    expect(redact.sampleValueOk("in_progress")).toBe(true);
    expect(redact.sampleValueOk("2026-11-30")).toBe(true);
    expect(redact.sampleValueOk("someone@atlas.edu")).toBe(false);
    expect(redact.sampleValueOk("98765 43210")).toBe(false);
    expect(redact.sampleValueOk("ABCDE1234F")).toBe(false);
    expect(redact.sampleValueOk("x".repeat(81))).toBe(false);
  });

  it("scrubs activity titles and treats web-session tables as secret", () => {
    expect(redact.scrubTitle("Asked by a.b@x.com about 9876543210 and ABCDE1234F")).not.toMatch(/@|9876543210|ABCDE1234F/);
    expect(redact.scrubTitle("x".repeat(300)).length).toBe(140);
    expect(redact.isSecretTable("Session", ["id", "sessionToken", "expires"])).toBe(true);
    expect(redact.isSecretTable("AuthToken", ["id"])).toBe(true);
    expect(redact.isSecretTable("academic_sessions", ["id", "session_name", "year"])).toBe(false);
    expect(redact.redactValueText("mail a@b.co or call 9876543210")).toBe("mail [email] or call [phone]");
  });
});

// ─── Activity status (C4) ─────────────────────────────────────────
describe("activity status derivation", () => {
  const now = Date.parse("2026-12-01T06:00:00Z"); // 11:30 IST
  const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
  const a = (o: Partial<import("@/lib/iris/activity-core").Activity> & { id: string }) =>
    act.makeActivity({ kind: "ask", state: "done", title: "x", ...o });

  it("working when a started row is fresh and not closed; waiting on proposals; else idle", () => {
    const started = a({ id: "1", kind: "brain", state: "started", ref: "r1", startedAt: at(2) });
    expect(act.deriveStatus([started], 0, now).state).toBe("working");
    const closed = a({ id: "2", kind: "brain", state: "done", ref: "r1", endedAt: at(1) });
    expect(act.deriveStatus([started, closed], 0, now).state).toBe("idle");
    const old = a({ id: "3", state: "started", ref: "r3", startedAt: at(45) });
    expect(act.deriveStatus([old], 0, now).workingNow).toHaveLength(0);
    expect(act.deriveStatus([old], 2, now).state).toBe("waiting");
    expect(act.deriveStatus([], 0, now)).toMatchObject({ state: "idle", waitingConfirmations: 0, lastActivityAt: null });
  });

  it("counts today in IST and maps the request log without parameters", () => {
    const rows = [
      act.activityFromApiLog({ id: 1, at: at(5), action: "ask_iris", status: 200, ms: 1200 })!,
      act.activityFromApiLog({ id: 2, at: at(6), action: "search_tasks", status: 500, ms: 10 }, { search_tasks: "Search tasks" })!,
      a({ id: "p", kind: "proposal", state: "waiting", startedAt: at(10) }),
      a({ id: "y", kind: "ask", endedAt: new Date(now - 13 * 3600_000).toISOString() }), // yesterday in IST
    ];
    expect(act.todayCounts(rows, now)).toEqual({ asks: 2, proposals: 1, actions: 0, missions: 0, failures: 1 });
    expect(rows[0].title).toBe("IntelligenceOS asked IRIS a question");
    expect(rows[1]).toMatchObject({ kind: "intos", state: "failed" });
    expect(rows[1].title).toContain('"Search tasks"');
    expect(act.activityFromApiLog({ id: 3, at: at(1), action: "manifest", status: 200, ms: 1 })).toBeNull();
    expect(act.activityFromApiLog({ id: 4, at: at(1), action: "iris_activity", status: 200, ms: 1 })).toBeNull();
  });

  it("parses since / limit and merges newest first", () => {
    expect(act.activityParams({ limit: "500" }).limit).toBe(100);
    expect(act.activityParams({ limit: "abc" }).limit).toBe(30);
    const list = act.mergeActivities([[a({ id: "old", endedAt: at(60) }), a({ id: "new", endedAt: at(1) })]], { since: now - 30 * 60_000 });
    expect(list.map((x) => x.id)).toEqual(["new"]);
  });

  it("invoice runs and approvals never expose instruction text", () => {
    const run = act.activityFromInvoiceRun({ id: "r", status: "running", started_at: at(3), finished_at: null });
    expect(run).toMatchObject({ kind: "ask", state: "started" });
    const appr = act.activityFromInvoiceApproval({ id: "p", action: "forward_invoice_email", status: "pending", created_at: at(4), decided_at: null });
    expect(appr).toMatchObject({ kind: "proposal", state: "waiting" });
    expect(appr.title).toBe("Invoice Agent prepared forward_invoice_email for approval");
  });
});

// ─── Manifest gating ──────────────────────────────────────────────
describe("manifest gating", () => {
  it("lists the four IRIS actions (GET, read) and the agent block only with overview.read", async () => {
    let res = await handleAgentRequest(req("/manifest"), ["manifest"], "GET");
    const body = res.body as { agent: { name: string; avatarUrl: string }; actions: Array<{ id: string; method: string; risk: string; params: Array<{ required?: boolean; name: string }> }> };
    const iris = body.actions.filter((x) => ["ask_iris", "iris_brain", "iris_memory", "iris_activity"].includes(x.id));
    expect(iris.map((x) => x.id).sort()).toEqual(["ask_iris", "iris_activity", "iris_brain", "iris_memory"]);
    expect(iris.every((x) => x.method === "GET" && x.risk === "read")).toBe(true);
    // memory / brain / activity have no required params (IntelligenceOS fetches them bare)
    expect(iris.filter((x) => x.id !== "ask_iris").every((x) => !x.params.some((p) => p.required))).toBe(true);
    expect(iris.find((x) => x.id === "ask_iris")!.params.find((p) => p.name === "question")?.required).toBe(true);
    expect(body.agent).toMatchObject({ name: "IRIS", avatarUrl: expect.stringMatching(/\/agents\/iris\.svg$/) });

    S.scopes = ["work.read"];
    res = await handleAgentRequest(req("/manifest"), ["manifest"], "GET");
    expect((res.body as typeof body).actions.some((x) => x.id.includes("iris"))).toBe(false);
    res = await handleAgentRequest(req("/iris/brain"), ["iris", "brain"], "GET");
    expect(res.status).toBe(403);
  });

  it("the brain only covers areas the key may read", async () => {
    const res = await handleAgentRequest(req("/iris/brain"), ["iris", "brain"], "GET");
    expect(res.status).toBe(200);
    const brain = res.body as { scope: { areas: string[] }; observations: Array<{ area: string; link: string }>; volumes: Record<string, unknown>; builtAt: string; stale: boolean; gaps: unknown[] };
    expect(brain.scope.areas).toEqual(["work.read", "issues.read"]);
    expect(Object.keys(brain.volumes).sort()).toEqual(["tasks", "technicalIssues"]);
    expect(brain.observations.every((o) => ["work.read", "issues.read"].includes(o.area))).toBe(true);
    expect(brain.observations.find((o) => o.area === "work.read")?.link).toBe("https://insight.example/work");
    expect(brain.stale).toBe(false);
    expect(S.sqlSeen.some((s) => s.includes("ServerAsset") || s.includes("`Report`"))).toBe(false);
  });

  it("the brain is cached (no re-query within 5 minutes)", async () => {
    await handleAgentRequest(req("/iris/brain"), ["iris", "brain"], "GET");
    const n = S.sqlSeen.filter((s) => s.includes("FROM `Task`")).length;
    await handleAgentRequest(req("/iris/brain"), ["iris", "brain"], "GET");
    expect(S.sqlSeen.filter((s) => s.includes("FROM `Task`")).length).toBe(n);
  });

  it("ask_iris without an LLM answers from the brain, says so, and requires a question", async () => {
    const bad = await handleAgentRequest(req("/iris/ask"), ["iris", "ask"], "GET");
    expect(bad.status).toBe(400);
    const res = await handleAgentRequest(req("/iris/ask?question=Which%20tasks%20are%20overdue%3F"), ["iris", "ask"], "GET");
    expect(res.status).toBe(200);
    const body = res.body as { mode: string; answer: string; note: string; readOnly: boolean; toolsUsed: string[] };
    expect(body.mode).toBe("brief");
    expect(body.readOnly).toBe(true);
    expect(body.answer).toContain("3 tasks overdue (1 high or urgent)");
    expect(body.answer).not.toContain("technical issue"); // only the area asked about
    expect(body.note).toMatch(/not configured/);
  });

  it("activity answers the C4 shape and hides plumbing calls", async () => {
    S.apiLog = [
      { id: 9, at: new Date(), action: "iris_brain", status: 200, ms: 40, runId: null },
      { id: 8, at: new Date(), action: "manifest", status: 200, ms: 5, runId: null },
    ];
    const res = await handleAgentRequest(req("/iris/activity?limit=5"), ["iris", "activity"], "GET");
    expect(res.status).toBe(200);
    const body = res.body as { persona: { name: string }; status: { state: string; waitingConfirmations: number }; today: Record<string, number>; recent: Array<{ id: string; title: string }> };
    expect(body.persona.name).toBe("IRIS");
    expect(["working", "waiting", "idle"]).toContain(body.status.state);
    expect(Object.keys(body.today).sort()).toEqual(["actions", "asks", "failures", "missions", "proposals"]);
    expect(body.recent.some((r) => r.id === "api-9")).toBe(true);
    expect(body.recent.some((r) => r.id === "api-8")).toBe(false);
  });

  it("IRIS actions are not offered as data tools to the in-app agent", () => {
    expect(allowedActions(["overview.read"]).map((a) => a.id)).toContain("iris_brain");
    const names = toolsFor({ email: "u@x.com", name: "U", role: "user", accessScope: "full" }).map((t) => t.name);
    expect(names.some((n) => n.includes("iris"))).toBe(false);
  });
});

// ─── Brain observations from a fixture ────────────────────────────
describe("brain observations", () => {
  const now = Date.parse("2026-12-01T06:00:00Z");
  const fixture = {
    tasks: { total: 20, open: 9, overdue: 4, overdueHighOrUrgent: 2, blocked: 1, dueWithin7Days: 3 },
    issues: { open: 6, bySeverity: { critical: 1, high: 2, low: 3 }, awaitingApproval: 2, oldestCriticalDays: 12 },
    operations: { monitored: 5, down: 1, degraded: 0, longestDownMinutes: 14, sslExpiringWithin30Days: 2, sslExpired: 0, soonestSslDays: 5 },
    seo: {
      range: { from: "2026-11-04", to: "2026-12-01" }, hasData: true, latestDataDate: "2026-11-30",
      change: { clicks: -45.2, impressions: -10, views: -22, activeUsers: 5 },
      current: { clicks: 1200, impressions: 40000, views: 9000, activeUsers: 3000 },
    },
    reports: { total: 4, lastWeeklyEnd: "2026-11-16", lastMonthlyEnd: "2026-10-31", staleDrafts: 1 },
    invoices: {
      available: true, total: 30,
      outstanding: [{ direction: "incoming", currency: "INR", amount: "125000.00", invoices: 5 }],
      overdue: [{ direction: "incoming", invoices: 2, amount: "40000.00" }],
    },
  };

  it("derives one observation per rule with evidence, most severe first", () => {
    const obs = buildObservations(fixture, { now, origin: "https://insight.example" });
    const ids = obs.map((o) => o.id);
    expect(ids).toEqual(expect.arrayContaining([
      "tasks_overdue", "tasks_blocked", "tasks_due_soon", "issues_critical_high", "issues_awaiting_approval", "sites_down",
      "ssl_expiring", "seo_drop_clicks", "seo_drop_views", "report_weekly_due", "report_drafts", "invoices_overdue", "invoices_outstanding",
    ]));
    expect(ids).not.toContain("seo_drop_impressions"); // -10% is under the 20% threshold
    expect(ids).not.toContain("seo_drop_activeUsers");
    expect(ids).not.toContain("seo_data_stale");
    const sev = obs.map((o) => o.severity);
    expect(sev.indexOf("low")).toBeGreaterThan(sev.lastIndexOf("high"));
    const byId = Object.fromEntries(obs.map((o) => [o.id, o]));
    expect(byId.tasks_overdue).toMatchObject({ severity: "high", count: 4, title: "4 tasks overdue (2 high or urgent)", link: "https://insight.example/work" });
    expect(byId.seo_drop_clicks).toMatchObject({ severity: "high", count: 45 });
    expect(byId.seo_drop_views.severity).toBe("medium");
    expect(byId.ssl_expiring.severity).toBe("high"); // soonest in 5 days
    expect(byId.report_weekly_due.title).toContain("15 days ago");
    expect(obs.every((o) => o.question && o.fix)).toBe(true);
  });

  it("zero evidence gives no observation; missing areas give none either", () => {
    const quiet = {
      tasks: { total: 3, open: 1, overdue: 0, overdueHighOrUrgent: 0, blocked: 0, dueWithin7Days: 0 },
      operations: { monitored: 2, down: 0, degraded: 0, longestDownMinutes: null, sslExpiringWithin30Days: 0, sslExpired: 0, soonestSslDays: null },
    };
    expect(buildObservations(quiet, { now })).toEqual([]);
    expect(Object.keys(buildVolumes(quiet)).sort()).toEqual(["servers", "tasks"]);
    expect(buildObservations({ seo: { ...fixture.seo, hasData: false } }, { now }).map((o) => o.id)).toEqual(["seo_no_data"]);
  });

  it("flags stale snapshots after 26 hours", () => {
    expect(isStale(new Date(now - 25 * 3600_000).toISOString(), now)).toBe(false);
    expect(isStale(new Date(now - 27 * 3600_000).toISOString(), now)).toBe(true);
    expect(isStale(null, now)).toBe(true);
  });
});

// ─── Memory scan (stubbed DB) ─────────────────────────────────────
describe("memory scan", () => {
  const COLS: Record<string, Array<[string, string, string]>> = {
    User: [["id", "varchar", "PRI"], ["email", "varchar", "UNI"], ["name", "varchar", ""], ["role", "varchar", ""], ["passwordHash", "varchar", ""]],
    Task: [["id", "varchar", "PRI"], ["title", "varchar", ""], ["status", "varchar", ""], ["projectId", "varchar", "MUL"], ["notes", "text", ""], ["createdAt", "datetime", ""]],
    Project: [["id", "varchar", "PRI"], ["name", "varchar", ""]],
    Session: [["id", "varchar", "PRI"], ["sessionToken", "varchar", "UNI"], ["expires", "datetime", ""]],
  };
  function stubExec(opts: { failTable?: string } = {}) {
    const seen: string[] = [];
    const exec: import("@/lib/iris/memory-core").Exec = async (sql) => {
      seen.push(sql);
      if (sql.includes("information_schema.`TABLES`")) return Object.keys(COLS).map((t) => ({ t, r: 40 }));
      if (sql.includes("information_schema.`COLUMNS`")) return Object.entries(COLS).flatMap(([t, cs]) => cs.map(([c, ty, k]) => ({ t, c, ty, k })));
      if (sql.includes("KEY_COLUMN_USAGE")) return [{ t: "Task", c: "projectId", rt: "Project", rc: "id" }];
      if (opts.failTable && sql.includes(`FROM \`${opts.failTable}\``)) throw new Error("Query inactivity timeout");
      if (sql.startsWith("SELECT MIN(")) return [{ o: new Date("2026-01-01T00:00:00Z"), n: new Date("2026-11-30T00:00:00Z") }];
      if (sql.includes("FROM `User`")) return Array.from({ length: 10 }, (_, i) => ({ id: `u${i}`, email: true, name: true, role: i < 8 ? "user" : "admin" }));
      if (sql.includes("FROM `Task`")) return Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: true, status: i % 3 ? "done" : "in_progress", projectId: true, notes: i % 2 === 0, createdAt: true }));
      return [];
    };
    return { exec, seen };
  }

  it("never selects secrets, keeps personal fields as fill only, and keeps vocabularies", async () => {
    const { exec, seen } = stubExec();
    const scan = await mem.scanSchemas([{ schema: "app", exec }], { pauseMs: 0 });
    const userSample = seen.find((s) => s.startsWith("SELECT") && s.includes("FROM `User` ORDER BY"))!;
    expect(userSample).not.toContain("passwordHash");
    expect(userSample).toContain("(`email` IS NOT NULL AND `email` <> '') AS `email`");
    expect(userSample).toContain("LIMIT 200");
    const user = scan.tables.find((t) => t.table === "User")!;
    expect(user.secretColumnsSkipped).toBe(1);
    expect(user.columns.find((c) => c.name === "email")).toMatchObject({ personal: true, fill: 100 });
    expect(user.columns.find((c) => c.name === "email")!.top).toBeUndefined();
    expect(user.columns.find((c) => c.name === "role")!.top).toEqual([{ value: "user", count: 8 }, { value: "admin", count: 2 }]);
    expect(user.area).toBe("admin");

    const task = scan.tables.find((t) => t.table === "Task")!;
    expect(task.columns.find((c) => c.name === "title")!.top).toBeUndefined(); // free text never a vocabulary
    expect(task.columns.find((c) => c.name === "notes")!.fill).toBe(50);
    expect(task.relations).toEqual([{ column: "projectId", to: "Project.id", declared: true }]);
    expect(task).toMatchObject({ area: "work.read", rows: 40, newest: "2026-11-30T00:00:00.000Z", oldest: "2026-01-01T00:00:00.000Z" });

    const session = scan.tables.find((t) => t.table === "Session")!;
    expect(session.restricted).toBeTruthy();
    expect(session.columns).toEqual([]);
    expect(seen.some((s) => s.includes("FROM `Session` ORDER BY"))).toBe(false);
    expect(scan.complete).toBe(true);
  });

  it("records a failing table as a gap (never zeros) and stops at the time budget, resuming next run", async () => {
    const { exec } = stubExec({ failTable: "Task" });
    const scan = await mem.scanSchemas([{ schema: "app", exec }], { pauseMs: 0 });
    expect(scan.gaps).toEqual([{ table: "Task", area: "work.read", error: "Timed out (statement limit)." }]);
    expect(scan.tables.find((t) => t.table === "Task")).toBeUndefined();

    let clock = 0;
    const tick = () => (clock += 400);
    const partial = await mem.scanSchemas([{ schema: "app", exec: stubExec().exec }], { pauseMs: 0, budgetMs: 1000, now: tick });
    expect(partial.complete).toBe(false);
    expect(partial.resume.length).toBeGreaterThan(0);
    const next = await mem.scanSchemas([{ schema: "app", exec: stubExec().exec }], { pauseMs: 0, previous: partial, priority: partial.resume });
    expect(next.complete).toBe(true);
    expect(next.tables).toHaveLength(4);
  });

  it("filters tables (and their gaps) by what the caller may read", async () => {
    const { exec } = stubExec({ failTable: "Task" });
    const scan = await mem.scanSchemas([{ schema: "app", exec }], { pauseMs: 0 });
    const nonAdmin = mem.visibleTables(scan, ["seo.read"], false);
    expect(nonAdmin.tables.map((t) => t.table)).toEqual([]);
    expect(nonAdmin.gaps).toEqual([]); // the Task gap is hidden without work.read
    const admin = mem.visibleTables(scan, ["work.read"], true);
    expect(admin.tables.map((t) => t.table).sort()).toEqual(["Project", "Session", "User"]);
    expect(admin.gaps).toEqual([{ table: "Task", error: "Timed out (statement limit)." }]);
  });
});

// ─── Ask helpers ──────────────────────────────────────────────────
describe("ask helpers", () => {
  it("reads the question from any field IntelligenceOS may use and validates the zone", () => {
    expect(askCore.questionFrom({ question: " What is down? " })).toBe("What is down?");
    expect(askCore.questionFrom({ q: "x" })).toBe("x");
    expect(askCore.questionFrom({ prompt: "y" })).toBe("y");
    expect(askCore.questionFrom({})).toBe("");
    expect(askCore.resolveTimeZone("Europe/London")).toBe("Europe/London");
    expect(askCore.resolveTimeZone("Mars/Base")).toBe("Asia/Kolkata");
  });

  it("the brief answer only repeats counts already in the brain and says what is not readable", () => {
    const text = askCore.briefAnswer({
      question: "How is SEO and are invoices overdue?",
      builtAt: "2026-12-01T06:00:00.000Z",
      areas: ["seo.read"],
      observations: [{ id: "seo_drop_clicks", area: "seo.read", severity: "high", title: "Search clicks down 45% vs the previous period", count: 45, question: "q", fix: "Compare top pages.", link: null }],
      gaps: [],
    });
    expect(text).toContain("can't read invoices");
    expect(text).toContain("Search clicks down 45%");
    expect((text.match(/\d+/g) ?? []).every((n) => ["45", "2026", "12", "01", "06", "00"].includes(n))).toBe(true);
  });
});

// ─── Avatar wiring ────────────────────────────────────────────────
describe("avatar", () => {
  it("ships the approved IRIS art at the persona's path, byte-for-byte", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { IRIS } = await import("@/lib/iris/persona");
    const local = path.join(process.cwd(), "public", IRIS.avatar);
    expect(fs.readFileSync(local, "utf8")).toContain('aria-label="IRIS"');
    const { createHash } = await import("node:crypto");
    // SHA-256 of IntelligenceOS public/agents/iris.svg (approved art, Nov 2026).
    expect(createHash("sha256").update(fs.readFileSync(local)).digest("hex")).toBe("2db6830171685195c17cf04bd560b5e4674775593ddba35387fe03453ac942e6");
    expect(IRIS).toMatchObject({ name: "IRIS", role: "Web Analyst · Web Insight", color: "#0891b2" });
  });
});
