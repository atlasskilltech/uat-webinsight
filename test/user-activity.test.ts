import { describe, it, expect } from "vitest";
import {
  sanitizePath,
  sanitizeEvent,
  sanitizeBatch,
  cleanTitle,
  describeActivity,
  allowEvents,
  deviceLabel,
  MAX_EVENTS_PER_REQUEST,
} from "@/lib/activity/core";
import {
  parseActivityParams,
  rangeStart,
  activityQuery,
  resolveWindow,
  dayWindow,
  localInputToIso,
  toDateInput,
  toDateTimeInput,
  DEFAULT_RANGE,
} from "@/lib/activity/filters";

const NOW = Date.UTC(2026, 11, 24, 10, 0, 0);

describe("sanitizePath", () => {
  it("keeps a normal path and harmless query", () => {
    expect(sanitizePath("/work?status=open")).toBe("/work?status=open");
  });
  it("strips secrets from the query string", () => {
    expect(sanitizePath("/api/integrations/google/callback?code=abc&state=xyz&tab=2")).toBe("/api/integrations/google/callback?tab=2");
    expect(sanitizePath("/login?token=t1&next=%2Fwork")).toBe("/login?next=%2Fwork");
  });
  it("rejects anything that is not a same-origin path", () => {
    expect(sanitizePath("https://evil.example/x")).toBeNull();
    expect(sanitizePath("//evil.example/x")).toBeNull();
    expect(sanitizePath("javascript:alert(1)")).toBeNull();
    expect(sanitizePath(42)).toBeNull();
  });
  it("caps very long paths", () => {
    expect(sanitizePath("/" + "a".repeat(900))!.length).toBe(500);
  });
});

describe("sanitizeEvent", () => {
  it("accepts a page view and cleans its title", () => {
    const e = sanitizeEvent({ kind: "page_view", path: "/seo", title: "SEO & Analytics · ATLAS WEB INSIGHT", at: NOW - 1000 }, NOW);
    expect(e).toMatchObject({ kind: "page_view", path: "/seo", pageTitle: "SEO & Analytics", label: null });
    expect(e!.createdAt.getTime()).toBe(NOW - 1000);
  });
  it("names untitled pages from the nav (dashboard)", () => {
    expect(sanitizeEvent({ kind: "page_view", path: "/", title: "ATLAS WEB INSIGHT" }, NOW)!.pageTitle).toBe("Executive Dashboard");
  });
  it("requires a label for actions", () => {
    expect(sanitizeEvent({ kind: "click", path: "/work" }, NOW)).toBeNull();
    expect(sanitizeEvent({ kind: "click", path: "/work", label: "  Add   task " }, NOW)).toMatchObject({ label: "Add task" });
  });
  it("drops unknown kinds and bad input", () => {
    expect(sanitizeEvent({ kind: "keystroke", path: "/work", label: "x" }, NOW)).toBeNull();
    expect(sanitizeEvent(null, NOW)).toBeNull();
    expect(sanitizeEvent("click", NOW)).toBeNull();
  });
  it("clamps timestamps to the last hour (no future, no rewriting history)", () => {
    expect(sanitizeEvent({ kind: "page_view", path: "/", at: NOW + 999_999 }, NOW)!.createdAt.getTime()).toBe(NOW);
    expect(sanitizeEvent({ kind: "page_view", path: "/", at: 0 }, NOW)!.createdAt.getTime()).toBe(NOW - 3_600_000);
  });
  it("cuts long labels", () => {
    expect(sanitizeEvent({ kind: "click", path: "/", label: "x".repeat(500) }, NOW)!.label!.length).toBe(200);
  });
});

describe("sanitizeBatch", () => {
  it("never throws on junk and caps the batch size", () => {
    expect(sanitizeBatch(null)).toEqual([]);
    expect(sanitizeBatch({ events: "nope" })).toEqual([]);
    const many = Array.from({ length: 200 }, () => ({ kind: "page_view", path: "/" }));
    expect(sanitizeBatch({ events: many }, NOW)).toHaveLength(MAX_EVENTS_PER_REQUEST);
  });
});

describe("describeActivity", () => {
  const base = { label: null, context: null, pageTitle: null, path: "/work" };
  it("reads like a sentence", () => {
    expect(describeActivity({ ...base, kind: "page_view", pageTitle: "My Work" })).toBe("Visited My Work");
    expect(describeActivity({ ...base, kind: "page_view" })).toBe("Visited /work");
    expect(describeActivity({ ...base, kind: "click", label: "Save", context: "Edit task" })).toBe("Clicked “Save” in “Edit task”");
    expect(describeActivity({ ...base, kind: "change", label: "Filter by role → Admin" })).toBe("Changed Filter by role → Admin");
  });
});

describe("allowEvents (rate limit)", () => {
  it("allows up to the limit per window, then resets", () => {
    const b = new Map();
    expect(allowEvents(b, "u1", 8, NOW, 10)).toBe(8);
    expect(allowEvents(b, "u1", 8, NOW + 1, 10)).toBe(2);
    expect(allowEvents(b, "u1", 1, NOW + 2, 10)).toBe(0);
    expect(allowEvents(b, "u2", 5, NOW + 2, 10)).toBe(5); // per user
    expect(allowEvents(b, "u1", 3, NOW + 5 * 60_000, 10)).toBe(3); // new window
  });
});

describe("helpers", () => {
  it("cleanTitle strips the app suffix", () => {
    expect(cleanTitle("User Activity · ATLAS WEB INSIGHT")).toBe("User Activity");
    expect(cleanTitle("")).toBeUndefined();
  });
  it("deviceLabel names common browsers", () => {
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")).toBe("Chrome · Windows");
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")).toBe("Safari · iOS");
    expect(deviceLabel(null)).toBe("");
  });
});

describe("activity filters", () => {
  it("parses and validates URL params", () => {
    expect(parseActivityParams({ kind: "click", range: "30d", page: "3", q: " seo ", user: "u1" })).toEqual({ user: "u1", kind: "click", q: "seo", range: "30d", from: "", to: "", page: 3 });
    expect(parseActivityParams({ kind: "drop table", range: "1y", page: "-4" })).toMatchObject({ kind: "", range: DEFAULT_RANGE, page: 1 });
    expect(parseActivityParams(new URLSearchParams("kind=page_view"))).toMatchObject({ kind: "page_view" });
  });
  it("computes the range start", () => {
    expect(rangeStart("24h", NOW)!.getTime()).toBe(NOW - 86_400_000);
    expect(rangeStart("all", NOW)).toBeUndefined();
  });
  it("builds short query strings", () => {
    expect(activityQuery({ range: DEFAULT_RANGE, page: 1 })).toBe("");
    expect(activityQuery({ user: "u1", kind: "click", range: "30d", page: 2 })).toBe("user=u1&kind=click&range=30d&page=2");
  });
});

describe("custom dates", () => {
  const A = "2026-12-20T03:30:00.000Z";
  const B = "2026-12-24T12:00:00.000Z";

  it("keeps from/to only for an explicit range, and validates them", () => {
    expect(parseActivityParams({ range: "custom", from: A, to: B })).toMatchObject({ range: "custom", from: A, to: B });
    expect(parseActivityParams({ range: "7d", from: A, to: B })).toMatchObject({ from: "", to: "" });
    expect(parseActivityParams({ range: "custom", from: "not-a-date", to: B })).toMatchObject({ from: "", to: B });
  });
  it("swaps a window picked backwards", () => {
    expect(parseActivityParams({ range: "custom", from: B, to: A })).toMatchObject({ from: A, to: B });
  });
  it("resolves the query window", () => {
    expect(resolveWindow({ range: "custom", from: A, to: B })).toEqual({ from: new Date(A), to: new Date(B) });
    expect(resolveWindow({ range: "custom", from: A, to: "" })).toEqual({ from: new Date(A), to: undefined });
    expect(resolveWindow({ range: "24h", from: "", to: "" }, NOW)).toEqual({ from: new Date(NOW - 86_400_000) });
    expect(resolveWindow({ range: "all", from: "", to: "" })).toEqual({ from: undefined });
  });
  it("puts from/to in the URL only for explicit ranges", () => {
    expect(activityQuery({ range: "custom", from: A, to: B })).toBe(`range=custom&from=${encodeURIComponent(A)}&to=${encodeURIComponent(B)}`);
    expect(activityQuery({ range: "30d", from: A, to: B })).toBe("range=30d");
  });
  it("dayWindow covers one whole local day", () => {
    const w = dayWindow("2026-12-24")!;
    expect(toDateInput(new Date(w.from))).toBe("2026-12-24");
    expect(new Date(w.from).getHours()).toBe(0);
    expect(toDateInput(new Date(w.to))).toBe("2026-12-25");
    expect(dayWindow("24/12/2026")).toBeNull();
  });
  it("local datetime inputs round-trip through ISO", () => {
    expect(toDateTimeInput(new Date(localInputToIso("2026-12-24T09:45")))).toBe("2026-12-24T09:45");
    expect(localInputToIso("")).toBe("");
    expect(localInputToIso("garbage")).toBe("");
  });
});
