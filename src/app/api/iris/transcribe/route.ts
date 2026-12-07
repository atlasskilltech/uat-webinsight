import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { transcribe, sttConfigured, STT_BYTES_MAX } from "@/lib/web-agent/voice-server";

/** POST /api/iris/transcribe (multipart `audio`, `locale`) → {text}. Nothing is stored. */
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (!sttConfigured()) return NextResponse.json({ error: "Server transcription is not configured." }, { status: 503 });
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }
  const audio = form.get("audio");
  if (!(audio instanceof Blob) || audio.size === 0) return NextResponse.json({ error: "No audio." }, { status: 400 });
  if (audio.size > STT_BYTES_MAX) return NextResponse.json({ error: "Recording too long." }, { status: 413 });
  try {
    const text = await transcribe(audio, String(form.get("locale") ?? ""));
    return NextResponse.json({ text });
  } catch {
    return NextResponse.json({ error: "Transcription failed." }, { status: 502 });
  }
}
