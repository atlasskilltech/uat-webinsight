import "server-only";
import { speakable } from "./speakable";
import { applyTtsLexicon } from "./vocabulary";

/**
 * Server voice for IRIS (Standard §2): text-to-speech and speech-to-text through
 * an OpenAI-compatible audio API. Entirely env-driven and OPTIONAL — when it is
 * not configured the routes answer 503 and the widget falls back to the
 * device's own voice (speechSynthesis) and the browser's SpeechRecognition.
 *
 *   IRIS_VOICE_API_KEY   key (falls back to AI_API_KEY when AI_PROVIDER=openai)
 *   IRIS_VOICE_BASE_URL  default https://api.openai.com/v1
 *   IRIS_TTS_MODEL       enables server TTS
 *   IRIS_TTS_VOICE       default "nova" (a female voice)
 *   IRIS_STT_MODEL       enables server transcription (the recorder fallback)
 * Nothing is stored: audio in, text out (and the reverse).
 */
function key(): string | null {
  const k = process.env.IRIS_VOICE_API_KEY?.trim();
  if (k) return k;
  if (process.env.AI_PROVIDER?.trim().toLowerCase() === "openai") return process.env.AI_API_KEY?.trim() || null;
  return null;
}
const base = () => (process.env.IRIS_VOICE_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");

export function ttsConfigured(): boolean {
  return !!key() && !!process.env.IRIS_TTS_MODEL?.trim();
}
export function sttConfigured(): boolean {
  return !!key() && !!process.env.IRIS_STT_MODEL?.trim();
}

export const TTS_TEXT_MAX = 1500;
export const STT_BYTES_MAX = 10 * 1024 * 1024;

const INSTRUCTIONS =
  process.env.IRIS_TTS_INSTRUCTIONS?.trim() ||
  "Speak as a warm, clear, professional woman with a natural Indian-English accent. Calm pace. Hindi text in a natural Hindi accent.";

export async function synthesize(text: string): Promise<ArrayBuffer> {
  const k = key();
  if (!k || !ttsConfigured()) throw new Error("Server voice is not configured.");
  const input = applyTtsLexicon(speakable(text)).slice(0, TTS_TEXT_MAX);
  if (!input.trim()) throw new Error("Nothing to say.");
  const res = await fetch(`${base()}/audio/speech`, {
    method: "POST",
    headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: process.env.IRIS_TTS_MODEL!.trim(), voice: process.env.IRIS_TTS_VOICE?.trim() || "nova", input, instructions: INSTRUCTIONS, response_format: "mp3" }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`TTS failed: ${res.status}`);
  return res.arrayBuffer();
}

export async function transcribe(audio: Blob, locale?: string | null): Promise<string> {
  const k = key();
  if (!k || !sttConfigured()) throw new Error("Server transcription is not configured.");
  const fd = new FormData();
  fd.append("file", audio, "speech.webm");
  fd.append("model", process.env.IRIS_STT_MODEL!.trim());
  const lang = String(locale ?? "").slice(0, 2).toLowerCase();
  if (/^[a-z]{2}$/.test(lang)) fd.append("language", lang);
  const res = await fetch(`${base()}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${k}` }, body: fd, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Transcription failed: ${res.status}`);
  const j = (await res.json()) as { text?: string };
  return String(j.text ?? "").trim();
}
