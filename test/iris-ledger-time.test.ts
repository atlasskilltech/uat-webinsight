import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: proposals must not look expired the moment they are made when
 * the MySQL server runs in a non-UTC zone (e.g. IST). The pool writes Dates as
 * UTC (timezone "Z"), so expiry checks must compare against a JS Date passed
 * as a parameter — never MySQL NOW(), which is in the server's own zone.
 */

const calls: Array<{ sql: string; params: unknown[] }> = [];
vi.mock("@/lib/db", () => ({
  execute: vi.fn(async (sql: string, params: unknown[]) => {
    calls.push({ sql, params });
    return { affectedRows: 1 };
  }),
  query: vi.fn(async (sql: string, params: unknown[]) => {
    calls.push({ sql, params });
    return [];
  }),
  queryOne: vi.fn(async () => ({
    id: "L1", requesterEmail: "a@x.com", tool: "create_task", argsJson: "{}", summary: "s",
    status: "running", source: "app", resultMessage: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
  })),
}));

const { claimAction, cancelAction, listActions } = await import("@/lib/web-agent/ledger");

beforeEach(() => {
  calls.length = 0;
});

describe("ledger expiry uses app time, not MySQL NOW()", () => {
  it("claimAction compares expiresAt with a JS Date parameter", async () => {
    const now = new Date("2026-12-14T10:00:00Z");
    await claimAction("L1", "a@x.com", now);
    const upd = calls.find((c) => c.sql.startsWith("UPDATE"))!;
    expect(upd.sql).not.toMatch(/NOW\(/);
    expect(upd.sql).toMatch(/`expiresAt` > \?/);
    expect(upd.params).toEqual([now, "L1", "a@x.com", now]);
  });

  it("cancelAction and the pending list never use NOW()", async () => {
    await cancelAction("L1", "a@x.com");
    await listActions("a@x.com", { status: "proposed" });
    for (const c of calls) expect(c.sql).not.toMatch(/NOW\(/);
    const list = calls.find((c) => c.sql.startsWith("SELECT"))!;
    expect(list.params[2]).toBeInstanceOf(Date);
  });

  it("listing other statuses keeps its parameters", async () => {
    await listActions("a@x.com", { status: "done", limit: 5 });
    expect(calls[0].params).toEqual(["a@x.com", "done", 5]);
  });
});
