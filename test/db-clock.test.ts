import { describe, it, expect, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { dbClockToIso } from "@/lib/invoice/db";
import { fmtDateTimeIST } from "@/lib/invoice/format";

describe("DB-clock times shown in Asia/Kolkata", () => {
  it("a UTC database clock is unchanged", () => {
    expect(dbClockToIso(new Date("2026-12-16T12:32:00Z"), 0)).toBe("2026-12-16T12:32:00.000Z");
  });

  it("an IST (+05:30) database clock is not shown 5.5h ahead", () => {
    // NOW() on an IST server stores 18:02 wall time; the pool reads it as 18:02Z.
    const iso = dbClockToIso(new Date("2026-12-16T18:02:00Z"), 330 * 60_000);
    expect(iso).toBe("2026-12-16T12:32:00.000Z");
    const shown = fmtDateTimeIST(iso);
    expect(shown?.date).toBe("16 Dec 2026");
    expect(shown?.time.toLowerCase()).toMatch(/^6:02\s?pm ist$/);
  });

  it("handles empty/invalid values", () => {
    expect(dbClockToIso(null, 0)).toBeNull();
    expect(dbClockToIso("bad", 0)).toBeNull();
  });
});
