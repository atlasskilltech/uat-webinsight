import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AgentUser } from "@/lib/agent-api/common";

/**
 * ATLAS Agent Standard v1, remaining items for IRIS: missions / watchers (§8),
 * taught rules + personal memory (§6), file attachments (§9), the DB-stored
 * access policy (§9), Full access (§4) and agent-decided charts (§7).
 */

const H = vi.hoisted(() => ({
  responses: [] as Array<{ content: Array<Record<string, unknown>>; stop_reason: string }>,
  systems: [] as string[],
  toolNames: [] as string[][],
  messages: [] as unknown[],
  claims: 0,
}));

vi.mock("@/lib/invoice/agent/llm", () => ({
  aiConfigured: () => true,
  webAgentConfigured: () => true,
  agentModel: () => "test-model",
  callLlm: vi.fn(async (i: { system: string; tools: Array<{ name: string }>; messages: unknown[] }) => {
    H.systems.push(i.system);
    H.toolNames.push(i.tools.map((t) => t.name));
    H.messages.push(JSON.parse(JSON.stringify(i.messages)));
    return H.responses.shift() ?? { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" };
  }),
}));
vi.mock("@/app/work/actions", () => ({ createTask: vi.fn(async () => ({ status: "success", message: "Task created.", id: "T1" })), addWorkLog: vi.fn() }));
vi.mock("@/app/issues/actions", () => ({ createIssue: vi.fn() }));
vi.mock("@/app/inspector/actions", () => ({ runAudit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/web-agent/ledger", () => ({
  proposeAction: vi.fn(async (i: Record<string, unknown>) => ({ id: "P1", ...i, status: "proposed" })),
  claimAction: vi.fn(async (id: string, email: string) => {
    H.claims++;
    return H.claims === 1 ? { id, requesterEmail: email, tool: "create_task", args: { title: "Fix meta" }, summary: "", status: "running", source: "app" } : null;
  }),
  finishAction: vi.fn(async () => {}),
  cancelAction: vi.fn(async () => true),
  listActions: vi.fn(async () => []),
  consumeQuestion: vi.fn(async () => ({ ok: true, used: 1 })),
}));
vi.mock("@/lib/web-agent/memory", () => ({
  listMemory: vi.fn(async () => ({ org: [{ id: "R1", scope: "org", text: "Leads means enquiries", createdBy: "a", createdAt: "" }], personal: [{ id: "M1", scope: "me", text: "Answer in bullet points", createdBy: "u", createdAt: "" }] })),
  rememberItem: vi.fn(async () => ({ ok: true, message: "Got it", id: "M2" })),
  forgetItem: vi.fn(async () => ({ ok: true, message: "Forgotten." })),
}));

const schedule = await import("@/lib/web-agent/schedule");
const missionCore = await import("@/lib/web-agent/mission-core");
const memoryCore = await import("@/lib/web-agent/memory-core");
const files = await import("@/lib/web-agent/files-core");
const chart = await import("@/lib/web-agent/chart-core");
const modes = await import("@/lib/web-agent/modes");
const { toolsFor } = await import("@/lib/web-agent/tools");
const { runWebAgent } = await import("@/lib/web-agent/orchestrator");
const { toOpenAiMessages } = await import("@/lib/invoice/ai/openai");

const admin: AgentUser = { email: "a@x.com", name: "Asha Admin", role: "admin", accessScope: "full" };
const staff: AgentUser = { email: "u@x.com", name: "Uma", role: "user", accessScope: "full" };

beforeEach(() => {
  H.responses = [];
  H.systems = [];
  H.toolNames = [];
  H.messages = [];
  H.claims = 0;
  modes.setStoredPolicy(null);
});

// IST = UTC+5:30. 2026-12-07 is a Monday.
const istIso = (s: string) => new Date(new Date(s + "+05:30").toISOString());

describe("§8 schedules (IST, next run strictly after now, missed runs skipped)", () => {
  it("daily: later today if still ahead, else tomorrow", () => {
    const s = { kind: "daily", hour: 9, minute: 0 };
    expect(schedule.nextRunAfter(s, istIso("2026-12-07T08:59:00")).toISOString()).toBe(istIso("2026-12-07T09:00:00").toISOString());
    expect(schedule.nextRunAfter(s, istIso("2026-12-07T09:00:00")).toISOString()).toBe(istIso("2026-12-08T09:00:00").toISOString());
  });

  it("a run missed days ago is skipped: the next run is the next slot after now", () => {
    const now = istIso("2026-12-10T15:00:00");
    const next = schedule.nextRunAfter({ kind: "daily", hour: 9, minute: 0 }, now);
    expect(next.getTime()).toBeGreaterThan(now.getTime());
    expect(next.toISOString()).toBe(istIso("2026-12-11T09:00:00").toISOString());
  });

  it("weekdays skips Saturday and Sunday", () => {
    // Friday 2026-12-11 after 09:00 → Monday 2026-12-14.
    expect(schedule.nextRunAfter({ kind: "weekdays", hour: 9, minute: 0 }, istIso("2026-12-11T10:00:00")).toISOString()).toBe(istIso("2026-12-14T09:00:00").toISOString());
  });

  it("weekly, monthly and hourly", () => {
    expect(schedule.nextRunAfter({ kind: "weekly", weekday: 3, hour: 10, minute: 30 }, istIso("2026-12-07T12:00:00")).toISOString()).toBe(istIso("2026-12-09T10:30:00").toISOString());
    expect(schedule.nextRunAfter({ kind: "monthly", dayOfMonth: 5, hour: 9, minute: 0 }, istIso("2026-12-07T12:00:00")).toISOString()).toBe(istIso("2027-01-05T09:00:00").toISOString());
    expect(schedule.nextRunAfter({ kind: "hourly", minute: 15 }, istIso("2026-12-07T12:20:00")).toISOString()).toBe(istIso("2026-12-07T13:15:00").toISOString());
    expect(schedule.nextRunAfter({ kind: "hourly", minute: 15 }, istIso("2026-12-07T12:15:00")).toISOString()).toBe(istIso("2026-12-07T13:15:00").toISOString());
  });

  it("normalises junk and describes the schedule", () => {
    expect(schedule.normalizeSchedule({ kind: "yearly", hour: 99 })).toEqual({ kind: "daily", hour: 9, minute: 0, weekday: 1, dayOfMonth: 1 });
    expect(schedule.describeSchedule({ kind: "weekdays", hour: 9, minute: 5 })).toBe("Weekdays (Mon–Fri) at 09:05 IST");
  });

  it("watchers: QUIET delivers nothing, ALERT (or anything unexpected) does", () => {
    expect(schedule.parseWatcherReply("QUIET")).toEqual({ alert: false, body: "" });
    expect(schedule.parseWatcherReply("ALERT: 2 sites down")).toEqual({ alert: true, body: "2 sites down" });
    expect(schedule.parseWatcherReply("Something odd").alert).toBe(true);
  });

  it("mission input is validated", () => {
    expect(missionCore.normalizeMissionInput({ prompt: "" }).ok).toBe(false);
    const r = missionCore.normalizeMissionInput({ prompt: "Brief me", kind: "watcher", schedule: { kind: "hourly", minute: 5 } });
    expect(r.ok && r.value.kind).toBe("watcher");
    expect(r.ok && r.value.name).toBe("Brief me");
    expect(r.ok && r.value.emailMe).toBe(true);
  });
});

describe("§8 a mission run is read-only and unattended", () => {
  it("gets no write tools, no navigation, no memory writes and the watcher rule", async () => {
    await runWebAgent({ user: admin, history: [], message: "check sites", purpose: "mission", watcher: true, mode: "agent" });
    const names = H.toolNames[0];
    for (const banned of ["create_task", "record_issue", "navigate", "request_agent_mode", "remember", "forget", "show_chart"]) expect(names).not.toContain(banned);
    expect(H.systems[0]).toMatch(/WATCHER/);
    expect(H.systems[0]).toMatch(/TAUGHT RULES/); // taught rules still apply
    expect(H.systems[0]).not.toMatch(/call `remember`/);
  });

  it("a write tool call in a mission is never proposed", async () => {
    H.responses = [{ content: [{ type: "tool_use", id: "t1", name: "create_task", input: { title: "x" } }], stop_reason: "tool_use" }];
    const r = await runWebAgent({ user: admin, history: [], message: "do it", purpose: "mission" });
    expect(r.confirm).toBeUndefined();
    expect(r.mode).toBe("chat");
  });
});

describe("§6 memory", () => {
  it("refuses secrets everywhere and contact details in personal memory", () => {
    expect(memoryCore.memoryRefusal("my password is hunter2", "me")).toMatch(/secrets/);
    expect(memoryCore.memoryRefusal("call me on +91 98765 43210", "me")).toMatch(/contact/);
    expect(memoryCore.memoryRefusal("send reports to seo@atlas.edu", "me")).toMatch(/contact/);
    expect(memoryCore.memoryRefusal("send reports to seo@atlas.edu", "org")).toBeNull();
    expect(memoryCore.memoryRefusal("Show numbers in lakhs", "me")).toBeNull();
    expect(memoryCore.foldMemory("Show  numbers, in LAKHS!")).toBe("show numbers in lakhs");
  });

  it("chat turns get the memory block and the remember/forget tools", async () => {
    await runWebAgent({ user: staff, history: [], message: "hi" });
    expect(H.systems[0]).toMatch(/Leads means enquiries/);
    expect(H.systems[0]).toMatch(/Answer in bullet points/);
    expect(H.toolNames[0]).toContain("remember");
    expect(H.toolNames[0]).toContain("forget");
  });

  it("MCP never gets memory tools", () => {
    const names = toolsFor(admin, { mode: "chat" }).map((t) => t.name);
    expect(names).not.toContain("remember");
    expect(names).not.toContain("show_chart");
  });
});

describe("§9 file attachments", () => {
  it("bounds text, drops unknown kinds and fences as data", () => {
    const big = "row\n".repeat(20_000);
    const c = files.cleanFiles([{ name: "a.csv", kind: "csv", text: big }, { name: "b.exe", kind: "exe", text: "x" }, { name: "c.txt", kind: "text", text: "  " }]);
    expect(c).toHaveLength(1);
    expect(c[0].truncated).toBe(true);
    expect(c[0].text.length).toBeLessThanOrEqual(files.FILE_TEXT_MAX);
    const fenced = files.fenceFiles(c);
    expect(fenced).toMatch(/DATA the person attached/);
    expect(fenced).toMatch(/<<<FILE_CONTENT name="a.csv"/);
    expect(files.cleanFiles(Array.from({ length: 9 }, (_, i) => ({ name: `f${i}`, kind: "text", text: "x" })))).toHaveLength(files.FILES_MAX);
  });

  it("total across files is bounded", () => {
    const t = "x".repeat(39_000);
    const c = files.cleanFiles([1, 2, 3].map((i) => ({ name: `f${i}.txt`, kind: "text", text: t })));
    expect(c.reduce((n, f) => n + f.text.length, 0)).toBeLessThanOrEqual(files.FILES_TEXT_TOTAL);
  });

  it("images: only small png/jpeg/webp/gif data URLs", () => {
    expect(files.cleanImages([{ dataUrl: "data:image/png;base64,AAAA", name: "s.png" }, { dataUrl: "data:text/html;base64,AAAA" }, { dataUrl: "http://x/y.png" }])).toEqual([
      { mediaType: "image/png", data: "AAAA", name: "s.png" },
    ]);
  });

  it("file kinds by extension", () => {
    expect(files.kindForFileName("Report.XLSX")).toBe("excel");
    expect(files.kindForFileName("old.xls")).toBe("excel");
    expect(files.kindForFileName("a.docx")).toBe("word");
    expect(files.kindForFileName("a.doc")).toBe("legacy");
    expect(files.kindForFileName("a.png")).toBe("image");
    expect(files.kindForFileName("a.exe")).toBeNull();
  });

  it("the attachment reaches the model fenced, and images as image blocks", async () => {
    await runWebAgent({
      user: staff,
      history: [],
      message: "summarise",
      files: files.cleanFiles([{ name: "k.csv", kind: "csv", text: "page,clicks\n/,10" }]),
      images: files.cleanImages([{ dataUrl: "data:image/png;base64,AAAA", name: "s.png" }]),
    });
    const last = (H.messages[0] as Array<{ role: string; content: unknown }>).at(-1)!;
    const blocks = last.content as Array<Record<string, unknown>>;
    expect(blocks[0].text).toMatch(/summarise[\s\S]*FILE_CONTENT name="k.csv"[\s\S]*page,clicks/);
    expect(blocks[1]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
  });

  it("OpenAI conversion turns text + image blocks into content parts", () => {
    const out = toOpenAiMessages("sys", [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }]);
    expect(out[1]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] });
  });
});

describe("§9 access policy stored in the DB, env as fallback", () => {
  it("the stored policy wins over IRIS_ACCESS_POLICY; invoice-only can never be widened", () => {
    process.env.IRIS_ACCESS_POLICY = JSON.stringify({ user: { dailyQuestions: 5 } });
    expect(modes.resolvePolicy().user.dailyQuestions).toBe(5);
    modes.setStoredPolicy(JSON.stringify({ user: { dailyQuestions: 77, actions: false }, invoice_only: { actions: true } }));
    expect(modes.resolvePolicy().user.dailyQuestions).toBe(77);
    expect(modes.canUseAgentMode(staff)).toBe(false);
    expect(modes.resolvePolicy().invoice_only.actions).toBe(false);
    modes.setStoredPolicy(null);
    expect(modes.resolvePolicy().user.dailyQuestions).toBe(5);
    delete process.env.IRIS_ACCESS_POLICY;
  });
});

describe("§4 Full access", () => {
  const writeCall = { content: [{ type: "tool_use", id: "t1", name: "create_task", input: { title: "Fix meta" } }], stop_reason: "tool_use" };

  it("off (default): a change is only proposed", async () => {
    H.responses = [writeCall];
    const r = await runWebAgent({ user: admin, history: [], message: "create a task", mode: "agent" });
    expect(r.confirm?.id).toBe("P1");
    expect(r.autoRan).toBeUndefined();
    expect(H.claims).toBe(0);
  });

  it("on: a SAFE typed change runs once, through the same claim", async () => {
    H.responses = [writeCall];
    const r = await runWebAgent({ user: admin, history: [], message: "create a task", mode: "agent", autoRun: true, source: "app" });
    expect(r.autoRan).toBe("P1");
    expect(r.confirm).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(H.claims).toBe(1);
  });

  it("on, but a VOICE turn still asks", async () => {
    H.responses = [writeCall];
    const r = await runWebAgent({ user: admin, history: [], message: "create a task", mode: "agent", autoRun: true, source: "voice" });
    expect(r.confirm?.id).toBe("P1");
    expect(H.claims).toBe(0);
  });

  it("on, but MCP still asks", async () => {
    H.responses = [writeCall];
    const r = await runWebAgent({ user: admin, history: [], message: "create a task", mode: "agent", autoRun: true, source: "mcp" });
    expect(r.confirm?.id).toBe("P1");
    expect(H.claims).toBe(0);
  });
});

describe("§7 charts — the agent decides, the data decides what fits", () => {
  it("cleans and validates a chart", () => {
    expect(chart.cleanChart({ labels: [], series: [] })).toBeNull();
    expect(chart.cleanChart({ labels: ["a", "b"], series: [{ name: "x", values: [1, "nope"] }] })).toBeNull();
    const c = chart.cleanChart({ title: "Clicks", kind: "pie", labels: ["a", "b", "c"], series: [{ name: "clicks", values: [1, 2, 3] }] });
    expect(c?.kind).toBe("pie");
  });

  it("a requested kind is applied only where it fits", () => {
    const many = { labels: Array.from({ length: 12 }, (_, i) => `p${i}`), series: [{ name: "x", values: Array.from({ length: 12 }, (_, i) => i) }] };
    expect(chart.kindFor("pie", many)).toBe("bar"); // > 8 slices
    expect(chart.kindFor("line", { labels: ["a", "b"], series: [{ name: "x", values: [1, 2] }] })).not.toBe("line"); // < 3 points
    expect(chart.kindFor("pie", { labels: ["a", "b"], series: [{ name: "x", values: [1, -2] }] })).toBe("bar"); // negatives
    expect(chart.bestKind({ labels: ["2026-01", "2026-02", "2026-03"], series: [{ name: "x", values: [1, 2, 3] }] })).toBe("line");
    expect(chart.bestKind({ labels: ["a", "b", "c"], series: [{ name: "x", values: [1, 2, 3] }] })).toBe("pie");
  });

  it("chat turns carry the chart rule and tool; a show_chart call comes back as a chart", async () => {
    H.responses = [
      { content: [{ type: "tool_use", id: "c1", name: "show_chart", input: { title: "Clicks", kind: "line", labels: ["Mon", "Tue", "Wed"], series: [{ name: "clicks", values: [3, 4, 5] }] } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Clicks rose." }], stop_reason: "end_turn" },
    ];
    const r = await runWebAgent({ user: staff, history: [], message: "graph my clicks" });
    expect(H.systems[0]).toMatch(/YOU decide whether a chart helps/);
    expect(H.systems[0]).toMatch(/asked for a picture/);
    expect(r.charts?.[0]).toMatchObject({ kind: "line", labels: ["Mon", "Tue", "Wed"] });
    expect(r.assistantText).toBe("Clicks rose.");
  });
});
