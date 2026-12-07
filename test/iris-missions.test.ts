import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Standard §8: the mission runner. A due run is claimed by ONE conditional
 * UPDATE (a lost claim runs nothing), runs READ-ONLY as the owner, and a
 * watcher delivers only on ALERT.
 */

const H = vi.hoisted(() => ({
  executes: [] as Array<{ sql: string; params: unknown[] }>,
  claimWins: true,
  due: [] as Array<Record<string, unknown>>,
  owner: { id: "U1", email: "u@x.com", name: "Uma", role: "user", accessScope: "full", createdAt: null } as Record<string, unknown> | null,
  reply: "QUIET",
  runs: [] as Array<Record<string, unknown>>,
  emails: 0,
}));

vi.mock("@/lib/db", () => ({
  execute: vi.fn(async (sql: string, params: unknown[]) => {
    H.executes.push({ sql, params });
    if (sql.includes("SET `nextRunAt` = ?, `claimedUntil` = ?")) return { affectedRows: H.claimWins ? 1 : 0 };
    return { affectedRows: 1 };
  }),
  query: vi.fn(async () => H.due),
  queryOne: vi.fn(async (sql: string) => (sql.includes("FROM `User`") ? H.owner : null)),
}));
vi.mock("@/lib/web-agent/orchestrator", () => ({
  runWebAgent: vi.fn(async (i: Record<string, unknown>) => {
    H.runs.push(i);
    return { ok: true, assistantText: H.reply };
  }),
}));
vi.mock("@/lib/web-agent/settings-store", () => ({ refreshIrisSettings: vi.fn(async () => {}) }));
vi.mock("@/lib/iris/activity", () => ({ record: vi.fn(() => null) }));
vi.mock("@/lib/email", () => ({ escapeHtml: (s: string) => s, isEmailConfigured: () => true, sendEmail: vi.fn(async () => { H.emails++; return { ok: true }; }) }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));

const { runDueMissions } = await import("@/lib/web-agent/missions");

const mission = (kind: string) => ({
  id: "M1",
  ownerEmail: "u@x.com",
  name: "Site watcher",
  prompt: "Alert if any site is down",
  kind,
  scheduleJson: JSON.stringify({ kind: "hourly", minute: 5 }),
  enabled: true,
  emailMe: true,
  nextRunAt: new Date("2026-12-07T05:00:00Z"),
  claimedUntil: null,
  lastRunAt: null,
  lastStatus: null,
  lastResult: null,
  runCount: 0,
});

const notified = () => H.executes.filter((e) => e.sql.includes("INSERT INTO `IrisNotification`")).length;

beforeEach(() => {
  H.executes = [];
  H.claimWins = true;
  H.due = [];
  H.reply = "QUIET";
  H.runs = [];
  H.emails = 0;
  H.owner = { id: "U1", email: "u@x.com", name: "Uma", role: "user", accessScope: "full", createdAt: null };
});

describe("IRIS mission runner", () => {
  const now = new Date("2026-12-07T05:01:00Z");

  it("a lost claim runs nothing", async () => {
    H.due = [mission("watcher")];
    H.claimWins = false;
    expect((await runDueMissions(now)).ran).toBe(0);
    expect(H.runs).toHaveLength(0);
  });

  it("the claim moves nextRunAt strictly after now", async () => {
    H.due = [mission("watcher")];
    await runDueMissions(now);
    const claim = H.executes.find((e) => e.sql.includes("SET `nextRunAt` = ?, `claimedUntil` = ?"))!;
    expect((claim.params[0] as Date).getTime()).toBeGreaterThan(now.getTime());
  });

  it("runs read-only as the owner; a QUIET watcher delivers nothing", async () => {
    H.due = [mission("watcher")];
    expect((await runDueMissions(now)).ran).toBe(1);
    expect(H.runs[0]).toMatchObject({ purpose: "mission", watcher: true, message: "Alert if any site is down" });
    expect((H.runs[0].user as { email: string }).email).toBe("u@x.com");
    expect(notified()).toBe(0);
    expect(H.emails).toBe(0);
  });

  it("an ALERT watcher delivers in-app and by email", async () => {
    H.due = [mission("watcher")];
    H.reply = "ALERT: atlas.edu is down";
    await runDueMissions(now);
    expect(notified()).toBe(1);
    expect(H.emails).toBe(1);
  });

  it("a mission always delivers", async () => {
    H.due = [mission("mission")];
    H.reply = "Here is your briefing.";
    await runDueMissions(now);
    expect(notified()).toBe(1);
  });

  it("an inactive owner's mission is paused and runs nothing", async () => {
    H.due = [mission("mission")];
    H.owner = null;
    await runDueMissions(now);
    expect(H.runs).toHaveLength(0);
    expect(H.executes.some((e) => e.sql.includes("SET `enabled` = false"))).toBe(true);
  });
});
