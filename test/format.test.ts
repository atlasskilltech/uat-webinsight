import { describe, it, expect } from "vitest";
import { fmtMoney, currentFinancialYear, toDateInput } from "@/lib/invoice/format";

describe("format: money", () => {
  it("formats with currency symbol and grouping", () => {
    expect(fmtMoney("1234.5", "INR")).toBe("₹1,234.50");
    expect(fmtMoney("1000000.99", "USD")).toBe("$1,000,000.99");
    expect(fmtMoney(null)).toBe("—");
  });
});

describe("format: financial year (Apr–Mar)", () => {
  it("computes FY from a date", () => {
    expect(currentFinancialYear(new Date(Date.UTC(2026, 10, 21)))).toBe("2026-2027"); // Nov
    expect(currentFinancialYear(new Date(Date.UTC(2026, 1, 15)))).toBe("2025-2026"); // Feb
    expect(currentFinancialYear(new Date(Date.UTC(2026, 3, 1)))).toBe("2026-2027"); // Apr 1
  });
});

describe("format: date input", () => {
  it("formats a Date to yyyy-mm-dd (UTC)", () => {
    expect(toDateInput(new Date(Date.UTC(2026, 10, 21)))).toBe("2026-11-21");
    expect(toDateInput(null)).toBe("");
  });
});

import { fmtDateTimeIST, istDayToUtc } from "@/lib/invoice/format";

describe("forward history: IST date helpers", () => {
  it("formats an instant in India time", () => {
    // 2026-12-16T10:15:00Z = 3:45 pm IST
    const out = fmtDateTimeIST("2026-12-16T10:15:00.000Z");
    expect(out?.date).toBe("16 Dec 2026");
    expect(out?.time.toLowerCase()).toMatch(/^3:45\s?pm ist$/);
  });

  it("rolls to the next IST day after 18:30 UTC", () => {
    expect(fmtDateTimeIST("2026-12-16T19:00:00.000Z")?.date).toBe("17 Dec 2026");
  });

  it("returns null for empty/invalid input", () => {
    expect(fmtDateTimeIST(null)).toBeNull();
    expect(fmtDateTimeIST("nope")).toBeNull();
  });

  it("converts an IST calendar day to UTC bounds", () => {
    expect(istDayToUtc("2026-12-16")?.toISOString()).toBe("2026-12-15T18:30:00.000Z");
    expect(istDayToUtc("2026-12-16", true)?.toISOString()).toBe("2026-12-16T18:30:00.000Z");
    expect(istDayToUtc("2026-12-31", true)?.toISOString()).toBe("2026-12-31T18:30:00.000Z");
    expect(istDayToUtc("bad")).toBeUndefined();
    expect(istDayToUtc("")).toBeUndefined();
  });
});
