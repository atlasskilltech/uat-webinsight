import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { toCsv } from "@/lib/csv-export";
import { KIND_LABEL, describeActivity, deviceLabel, type ActivityKind } from "@/lib/activity/core";
import { parseActivityParams, rangeStart } from "@/lib/activity/filters";
import { listActivity } from "@/lib/activity/store";

/** GET /api/admin/activity/export?<same filters as the page> → CSV. Admins only. */
export const dynamic = "force-dynamic";

const MAX_ROWS = 20_000;

/** Neutralise spreadsheet formulas (CSV injection): =, +, -, @ at the start. */
const safe = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

export async function GET(req: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (user.role !== "admin" || user.accessScope !== "full") return NextResponse.json({ error: "Admin access is required." }, { status: 403 });

  const p = parseActivityParams(new URL(req.url).searchParams);
  const rows = await listActivity(
    { userId: p.user || undefined, kind: p.kind, q: p.q || undefined, from: rangeStart(p.range) },
    MAX_ROWS,
  );
  const csv = toCsv(
    ["Time (UTC)", "User", "Email", "Type", "Activity", "Page title", "Path", "Device", "IP"],
    rows.map((r) => ([
      new Date(r.createdAt).toISOString(),
      r.userName ?? "",
      r.userEmail,
      KIND_LABEL[r.kind as ActivityKind] ?? r.kind,
      describeActivity(r),
      r.pageTitle ?? "",
      r.path,
      deviceLabel(r.userAgent),
      r.ip ?? "",
    ]).map(safe)),
  );
  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse("\uFEFF" + csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="user-activity-${stamp}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
