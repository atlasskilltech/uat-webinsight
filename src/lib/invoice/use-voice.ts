"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SVAP, SVAP_DEFAULT_LOCALE } from "@/lib/web-agent/svap-config";
import { speakable } from "@/lib/web-agent/speakable";

/**
 * Voice helpers for IRIS (ATLAS Agent Standard §2 / SVAP v1.0). Every timing
 * comes from `SVAP` (svap-config.ts) — nothing here hard-codes a number.
 *
 * `useDictation` — continuous capture with OUR end-of-speech silence timer
 *   (SVAP.endOfSpeechMs, reset by every new word), no-speech and max-utterance
 *   timeouts, and a confidence gate: a result below SVAP.confidenceThreshold is
 *   handed to `onLowConfidence` (the caller puts it in the text box) instead of
 *   being sent. Engine: the browser's SpeechRecognition when present, else the
 *   microphone is RECORDED and sent to /api/iris/transcribe (server STT).
 * `useSpeech` — server TTS (/api/iris/tts, an Indian-English female voice) with
 *   the device voice as fallback; URLs / emails / phone numbers / long ids are
 *   never spoken (speakable). Barge-in: `stop()` silences at once.
 */

// --- Minimal typings for the (not-in-lib.dom) SpeechRecognition API ---------
interface SRAlternative {
  transcript: string;
  confidence?: number;
}
interface SRResult {
  0: SRAlternative;
  isFinal: boolean;
}
interface SRResultList {
  length: number;
  [index: number]: SRResult;
}
interface SREvent {
  resultIndex: number;
  results: SRResultList;
}
interface SRInstance {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: SREvent) => void) | null;
  onend: (() => void) | null;
  onerror: ((e?: { error?: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SRConstructor = new () => SRInstance;

function getRecognitionCtor(): SRConstructor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: SRConstructor; webkitSpeechRecognition?: SRConstructor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function canRecord(): boolean {
  return typeof window !== "undefined" && typeof window.MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
}

/**
 * PURE: decide what a finished utterance does. Below the confidence threshold
 * (when the engine reports one) it goes to the text box, never straight out.
 */
export function routeUtterance(text: string, confidences: number[], threshold = SVAP.confidenceThreshold): "send" | "box" | "drop" {
  if (!text.trim()) return "drop";
  const reported = confidences.filter((c) => typeof c === "number" && c > 0);
  if (reported.length && Math.min(...reported) < threshold) return "box";
  return "send";
}

export type DictationEngine = "browser" | "recorder" | null;

export function useDictation(opts: {
  onFinal: (text: string) => void;
  onLowConfidence?: (text: string) => void;
  onInterim?: (text: string) => void;
  onSpeechStart?: () => void;
  onNoSpeech?: () => void;
  onUnavailable?: (reason: string) => void;
  locale?: string;
}): {
  supported: boolean;
  engine: DictationEngine;
  listening: boolean;
  interim: string;
  toggle: () => void;
  start: () => void;
  stop: () => void;
  sendNow: () => void;
  /** Re-arm the idle timer (default SVAP.sessionIdleMs): silence → onNoSpeech + stop. */
  rearm: (ms?: number) => void;
} {
  const [engine, setEngine] = useState<DictationEngine>(() => (getRecognitionCtor() ? "browser" : canRecord() ? "recorder" : null));
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const recRef = useRef<SRInstance | null>(null);
  const wantRef = useRef(false);
  const finalRef = useRef(""); // finalised words of the current utterance
  const partialRef = useRef(""); // live interim words
  const confRef = useRef<number[]>([]);
  const consumedRef = useRef(0); // results already emitted in this recognition session
  const seenRef = useRef(0); // results seen so far in this recognition session
  const spokeRef = useRef(false);
  const timers = useRef<{ noSpeech?: ReturnType<typeof setTimeout>; maxUtt?: ReturnType<typeof setTimeout>; eos?: ReturnType<typeof setTimeout> }>({});
  const mediaRef = useRef<{ stream: MediaStream; rec: MediaRecorder; ctx: AudioContext; poll: ReturnType<typeof setInterval> } | null>(null);
  const cbRef = useRef(opts);
  cbRef.current = opts;

  const clearTimers = useCallback(() => {
    for (const k of ["noSpeech", "maxUtt", "eos"] as const) {
      if (timers.current[k]) clearTimeout(timers.current[k]);
      timers.current[k] = undefined;
    }
  }, []);

  const resetUtterance = () => {
    finalRef.current = "";
    partialRef.current = "";
    confRef.current = [];
    spokeRef.current = false;
    setInterim("");
  };

  /** Emit the current utterance (end-of-speech, Space, or the max-utterance cap). */
  const flush = useCallback(() => {
    // Recorder engine: stopping the recording transcribes + emits (rec.onstop).
    const m = mediaRef.current;
    if (m) {
      if (timers.current.eos) clearTimeout(timers.current.eos);
      if (timers.current.maxUtt) clearTimeout(timers.current.maxUtt);
      timers.current.eos = timers.current.maxUtt = undefined;
      if (m.rec.state !== "inactive") m.rec.stop();
      return;
    }
    // Browser engine: never re-read results already emitted (continuous lists accumulate).
    consumedRef.current = seenRef.current;
    const text = `${finalRef.current} ${partialRef.current}`.replace(/\s+/g, " ").trim();
    const conf = confRef.current.slice();
    if (timers.current.eos) clearTimeout(timers.current.eos);
    if (timers.current.maxUtt) clearTimeout(timers.current.maxUtt);
    timers.current.eos = timers.current.maxUtt = undefined;
    resetUtterance();
    const route = routeUtterance(text, conf);
    if (route === "send") cbRef.current.onFinal(text);
    else if (route === "box") (cbRef.current.onLowConfidence ?? cbRef.current.onFinal)(text);
  }, []);

  const stopMedia = () => {
    const m = mediaRef.current;
    mediaRef.current = null;
    if (!m) return;
    clearInterval(m.poll);
    try { if (m.rec.state !== "inactive") m.rec.stop(); } catch { /* ignore */ }
    m.stream.getTracks().forEach((t) => t.stop());
    void m.ctx.close().catch(() => {});
  };

  const stop = useCallback(() => {
    wantRef.current = false;
    clearTimers();
    resetUtterance();
    setListening(false);
    try { recRef.current?.abort(); } catch { /* ignore */ }
    recRef.current = null;
    stopMedia();
  }, [clearTimers]);

  const armNoSpeech = useCallback((ms: number = SVAP.noSpeechMs) => {
    if (timers.current.noSpeech) clearTimeout(timers.current.noSpeech);
    timers.current.noSpeech = setTimeout(() => {
      if (wantRef.current && !spokeRef.current) {
        cbRef.current.onNoSpeech?.();
        stop();
      }
    }, ms);
  }, [stop]);

  const rearm = useCallback((ms: number = SVAP.sessionIdleMs) => {
    if (wantRef.current && !spokeRef.current) armNoSpeech(ms);
  }, [armNoSpeech]);

  const heardSpeech = useCallback(() => {
    if (!spokeRef.current) {
      spokeRef.current = true;
      if (timers.current.noSpeech) clearTimeout(timers.current.noSpeech);
      cbRef.current.onSpeechStart?.(); // §7 barge-in signal
      timers.current.maxUtt = setTimeout(() => { if (wantRef.current) flush(); }, SVAP.maxUtteranceMs);
    }
    // end-of-speech: every new word restarts the silence timer
    if (timers.current.eos) clearTimeout(timers.current.eos);
    timers.current.eos = setTimeout(() => { if (wantRef.current) flush(); }, SVAP.endOfSpeechMs);
  }, [flush]);

  // ── Browser SpeechRecognition engine ──
  const beginBrowser = useCallback(() => {
    const Ctor = getRecognitionCtor();
    if (!Ctor || !wantRef.current) return;
    consumedRef.current = 0;
    seenRef.current = 0;
    const rec = new Ctor();
    rec.lang = cbRef.current.locale || SVAP_DEFAULT_LOCALE;
    rec.interimResults = true;
    rec.continuous = true;
    rec.onresult = (e) => {
      let fin = "";
      let live = "";
      const conf: number[] = [];
      seenRef.current = e.results.length;
      for (let i = consumedRef.current; i < e.results.length; i++) {
        const r = e.results[i];
        const t = (r?.[0]?.transcript ?? "").trim();
        if (!t) continue;
        if (r.isFinal) {
          fin += (fin ? " " : "") + t;
          if (typeof r[0].confidence === "number") conf.push(r[0].confidence);
        } else live += (live ? " " : "") + t;
      }
      if (!fin && !live) return;
      finalRef.current = fin;
      partialRef.current = live;
      confRef.current = conf;
      const shown = `${fin} ${live}`.trim();
      setInterim(shown);
      cbRef.current.onInterim?.(shown);
      heardSpeech();
    };
    rec.onerror = (ev) => {
      if (ev?.error === "not-allowed" || ev?.error === "service-not-allowed") {
        cbRef.current.onUnavailable?.("Microphone permission was denied.");
        stop();
      }
    };
    rec.onend = () => {
      recRef.current = null;
      if (wantRef.current) beginBrowser(); // continuous sessions end on their own: restart
    };
    recRef.current = rec;
    try {
      rec.start();
    } catch {
      stop();
    }
  }, [heardSpeech, stop]);

  // ── Recorder engine (no SpeechRecognition): record → /api/iris/transcribe ──
  const beginRecorder = useCallback(async () => {
    if (!wantRef.current) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      cbRef.current.onUnavailable?.("Microphone permission was denied.");
      stop();
      return;
    }
    if (!wantRef.current) { stream.getTracks().forEach((t) => t.stop()); return; }
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream);
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      const spoke = spokeRef.current;
      stopMedia();
      resetUtterance();
      if (spoke && chunks.length) {
        setInterim("Transcribing…");
        try {
          const fd = new FormData();
          fd.append("audio", new Blob(chunks, { type: rec.mimeType || "audio/webm" }), "speech.webm");
          fd.append("locale", cbRef.current.locale || SVAP_DEFAULT_LOCALE);
          const res = await fetch("/api/iris/transcribe", { method: "POST", body: fd });
          if (res.status === 503) {
            setEngine(null);
            cbRef.current.onUnavailable?.("Voice input isn't available in this browser.");
            stop();
            return;
          }
          const j = (await res.json().catch(() => ({}))) as { text?: string };
          setInterim("");
          const text = String(j.text ?? "").trim();
          if (text) cbRef.current.onFinal(text); // server STT reports no confidence
        } catch {
          setInterim("");
        }
      }
      if (wantRef.current) void beginRecorder();
    };
    const poll = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      if (Math.sqrt(sum / buf.length) > 0.02) heardSpeech();
    }, 100);
    mediaRef.current = { stream, rec, ctx, poll };
    rec.start();
  }, [heardSpeech, stop]);

  const start = useCallback(() => {
    if (!engine || wantRef.current) return;
    wantRef.current = true;
    resetUtterance();
    setListening(true);
    armNoSpeech(SVAP.noSpeechMs);
    if (engine === "browser") beginBrowser();
    else void beginRecorder();
  }, [engine, armNoSpeech, beginBrowser, beginRecorder]);

  const toggle = useCallback(() => {
    if (wantRef.current) stop();
    else start();
  }, [start, stop]);

  /** Send what has been said so far, now (Space while listening). */
  const sendNow = useCallback(() => {
    flush();
  }, [flush]);

  useEffect(() => () => {
    wantRef.current = false;
    clearTimers();
    try { recRef.current?.abort(); } catch { /* ignore */ }
    stopMedia();
  }, [clearTimers]);

  return { supported: engine !== null, engine, listening, interim, toggle, start, stop, sendNow, rearm };
}

// ─── Speech output ────────────────────────────────────────────────

const FEMALE_HINTS = /(female|woman|neerja|heera|veena|kalpana|swara|aditi|raveena|priya|samantha|zira|susan|karen|moira|tessa|google (uk english female|हिन्दी))/i;
const MALE_HINTS = /(male|man\b|ravi|hemant|prabhat|david|mark|george|daniel|fred|alex)/i;

/** PURE: rank device voices — locale first (Indian first), female-named first, male last. */
export function pickVoice<V extends { name: string; lang: string }>(voices: V[], locale: string): V | null {
  if (!voices.length) return null;
  const lang = locale.toLowerCase();
  const score = (v: V) => {
    const l = v.lang.toLowerCase().replace("_", "-");
    let s = 0;
    if (l === lang) s += 100;
    else if (l.slice(0, 2) === lang.slice(0, 2)) s += 40;
    if (/-in$/.test(l)) s += 20;
    if (FEMALE_HINTS.test(v.name)) s += 15;
    if (MALE_HINTS.test(v.name) && !/female/i.test(v.name)) s -= 30;
    return s;
  };
  return [...voices].sort((a, b) => score(b) - score(a))[0];
}

export function useSpeech(opts?: { locale?: string; rate?: number; transform?: (text: string) => string; onEnd?: () => void; server?: boolean }): {
  supported: boolean;
  enabled: boolean;
  speaking: boolean;
  setEnabled: (v: boolean) => void;
  speak: (text: string, o?: { force?: boolean }) => void;
  stop: () => void;
} {
  const [supported] = useState(() => typeof window !== "undefined" && ("speechSynthesis" in window || typeof Audio !== "undefined"));
  const [enabled, setEnabled] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const serverOff = useRef(opts?.server === false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const seqRef = useRef(0); // bumps on stop() so late audio never plays after a barge-in

  const finish = useCallback((seq: number) => {
    if (seq !== seqRef.current) return;
    setSpeaking(false);
    optsRef.current?.onEnd?.();
  }, []);

  const stop = useCallback(() => {
    seqRef.current += 1;
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    const a = audioRef.current;
    audioRef.current = null;
    if (a) { try { a.pause(); URL.revokeObjectURL(a.src); } catch { /* ignore */ } }
    setSpeaking(false);
  }, []);

  const deviceSpeak = useCallback((spoken: string, seq: number) => {
    try {
      const synth = window.speechSynthesis;
      if (!synth) return finish(seq);
      synth.cancel();
      const u = new SpeechSynthesisUtterance(spoken);
      const locale = optsRef.current?.locale || SVAP_DEFAULT_LOCALE;
      u.lang = locale;
      const v = pickVoice(synth.getVoices(), locale);
      if (v) u.voice = v;
      u.rate = Math.min(2, Math.max(0.5, optsRef.current?.rate ?? SVAP.ttsRate));
      u.onend = () => finish(seq);
      u.onerror = () => finish(seq);
      synth.speak(u);
    } catch {
      finish(seq);
    }
  }, [finish]);

  const speak = useCallback((text: string, o?: { force?: boolean }) => {
    if (!supported || (!enabled && !o?.force)) return;
    const clean = String(text ?? "").trim();
    if (!clean) return;
    stop();
    const seq = seqRef.current;
    const t = optsRef.current?.transform;
    const spoken = speakable(t ? t(clean) : clean).slice(0, 1500);
    if (!spoken) return;
    setSpeaking(true);
    if (serverOff.current) return deviceSpeak(spoken, seq);
    fetch("/api/iris/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: spoken }) })
      .then(async (res) => {
        if (seq !== seqRef.current) return;
        if (!res.ok) {
          if (res.status === 503) serverOff.current = true; // not configured: device voice from now on
          return deviceSpeak(spoken, seq);
        }
        const url = URL.createObjectURL(await res.blob());
        if (seq !== seqRef.current) return URL.revokeObjectURL(url);
        const a = new Audio(url);
        a.playbackRate = Math.min(2, Math.max(0.5, optsRef.current?.rate ?? SVAP.ttsRate));
        audioRef.current = a;
        a.onended = () => { URL.revokeObjectURL(url); finish(seq); };
        a.onerror = () => deviceSpeak(spoken, seq);
        await a.play().catch(() => deviceSpeak(spoken, seq));
      })
      .catch(() => deviceSpeak(spoken, seq));
  }, [supported, enabled, stop, deviceSpeak, finish]);

  useEffect(() => {
    // Warm the device voice list (some browsers load it lazily).
    try { window.speechSynthesis?.getVoices(); } catch { /* ignore */ }
    return () => {
      try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
      audioRef.current?.pause();
    };
  }, []);

  return { supported, enabled, speaking, setEnabled, speak, stop };
}
