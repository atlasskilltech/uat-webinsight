import { NextResponse } from "next/server";
import crypto from "node:crypto";
import { loadWatchdogSnapshot } from "@/lib/watchdog";

/**
 * GET /api/watchdog/snapshot — read-only feed for the external watchdog
 * (.github/workflows/watchdog.yml). Returns the monitored-site list, display
 * timezone and the last monitor run time (no email addresses). A 200 here also means the app and
 * its database are healthy.
 *
 * Protected by its own bearer token, WATCHDOG_SECRET (deliberately separate
 * from CRON_SECRET, so the token stored in GitHub can only read this feed).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: Request, secret: string): boolean {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(token);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function GET(req: Request): Promise<NextResponse> {
  const secret = process.env.WATCHDOG_SECRET;
  if (!secret) {
    return NextResponse.json(
      { ok: false, code: "not_configured", error: "WATCHDOG_SECRET is not configured on the server." },
      { status: 503 },
    );
  }
  if (!authorized(req, secret)) {
    return NextResponse.json({ ok: false, code: "unauthorized", error: "Unauthorized." }, { status: 401 });
  }
  try {
    const snapshot = await loadWatchdogSnapshot();
    return NextResponse.json(snapshot, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[watchdog] snapshot failed:", e instanceof Error ? e.message : e);
    return NextResponse.json(
      { ok: false, code: "database_unreachable", error: "Database unreachable." },
      { status: 503 },
    );
  }
}
