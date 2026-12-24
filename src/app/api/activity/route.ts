import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { allowEvents, sanitizeBatch } from "@/lib/activity/core";
import { recordActivity } from "@/lib/activity/store";

/**
 * POST /api/activity {events: [...]} — the signed-in user's page visits and
 * actions, batched by the browser tracker (components/activity-tracker.tsx).
 *
 * The user is always taken from the session, never from the body. Tracking is
 * best effort: any failure answers 204/4xx quietly and never affects the page.
 * A route handler (not a server action) so tracking never queues behind the
 * user's real server actions.
 */
export const dynamic = "force-dynamic";

const buckets = new Map<string, { start: number; count: number }>();

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return new NextResponse(null, { status: 401 });

  let body: unknown;
  try {
    // sendBeacon posts text/plain; parse the text either way.
    body = JSON.parse(await req.text());
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  const events = sanitizeBatch(body);
  const take = allowEvents(buckets, user.id, events.length);
  if (!take) return new NextResponse(null, { status: events.length ? 429 : 204 });

  try {
    const fwd = req.headers.get("x-forwarded-for");
    await recordActivity(user, events.slice(0, take), {
      ip: (fwd ? fwd.split(",")[0] : req.headers.get("x-real-ip"))?.trim() || null,
      userAgent: req.headers.get("user-agent"),
    });
  } catch (e) {
    console.error("[activity] could not record:", e instanceof Error ? e.message : e);
  }
  return new NextResponse(null, { status: 204 });
}
