import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { synthesize, ttsConfigured, TTS_TEXT_MAX } from "@/lib/web-agent/voice-server";

/** POST /api/iris/tts {text} → audio/mpeg. 503 when server voice is off (device voice fallback). */
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (!ttsConfigured()) return NextResponse.json({ error: "Server voice is not configured." }, { status: 503 });
  let text = "";
  try {
    text = String(((await req.json()) as { text?: unknown }).text ?? "").slice(0, TTS_TEXT_MAX);
  } catch {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }
  if (!text.trim()) return NextResponse.json({ error: "Nothing to say." }, { status: 400 });
  try {
    const audio = await synthesize(text);
    return new NextResponse(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Server voice failed." }, { status: 502 });
  }
}
