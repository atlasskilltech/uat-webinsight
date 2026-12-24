"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { X, Send, Mic, MicOff, Volume2, Keyboard, GripVertical, Check, Download, MessageSquare, Bot, Paperclip, CalendarClock, Brain, ArrowLeft, FileText, Globe, Image as ImageIcon } from "lucide-react";
import { IrisAvatar } from "@/components/iris-avatar";
import { IRIS } from "@/lib/iris/persona";
import { cn } from "@/lib/utils";
import { useDictation, useSpeech } from "@/lib/invoice/use-voice";
import { sendWebAgentMessage, confirmWebAgentAction, cancelWebAgentAction, irisNoticed, irisNotificationList } from "@/lib/web-agent/action";
import type { AgentChart } from "@/lib/web-agent/chart-core";
import { readAttachment, type ReadResult } from "@/lib/web-agent/file-reader";
import { FILES_MAX, IMAGES_MAX } from "@/lib/web-agent/files-core";
import { IrisChart } from "./iris-chart";
import { MissionsPanel, MemoryPanel } from "./iris-panels";
import type { AgentTable } from "@/lib/web-agent/database";
import { type AgentMode, normalizeMode } from "@/lib/web-agent/modes";
import { toCsv, downloadCsv } from "@/lib/csv-export";
import {
  SVAP_LOCALES,
  SVAP_DEFAULT_LOCALE,
  SVAP_VERSION,
  isSupportedLocale,
  isAffirmation,
  isNegation,
  type PendingConfirm,
} from "@/lib/web-agent/svap-config";
import { applyTtsLexicon } from "@/lib/web-agent/vocabulary";
import { type Anchored, DEFAULT_POS, anchoredStyle, toAnchored, clampAnchored, isAnchored, snapToSide } from "@/lib/web-agent/anchor";

interface Msg { id: string; role: "user" | "assistant"; content: string; tables?: AgentTable[]; charts?: AgentChart[]; needsAgent?: string; askedAgain?: string; attached?: string[] }

/** Text = replies are read silently, the mic only dictates. Talk = every answer is spoken and the mic re-opens. */
type VoiceMode = "text" | "talk";
const TABLE_ROWS_SHOWN = 200;

function DataTable({ t }: { t: AgentTable }) {
  const shown = t.rows.slice(0, TABLE_ROWS_SHOWN);
  return (
    <div className="mt-2 rounded-lg border border-border bg-surface">
      <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5 text-[11px] text-muted">
        <span className="font-medium text-foreground">{t.title} · {t.rows.length} row{t.rows.length === 1 ? "" : "s"}</span>
        <button
          type="button"
          onClick={() => downloadCsv(`${t.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "iris"}.csv`, toCsv(t.columns, t.rows.map((r) => t.columns.map((c) => (r[c] !== null && typeof r[c] === "object" ? JSON.stringify(r[c]) : r[c])))))}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface-hover"
          aria-label={`Download ${t.title} as CSV`}
        >
          <Download className="h-3 w-3" /> CSV
        </button>
      </div>
      <div className="max-h-64 overflow-auto">
        <table className="w-full text-[11px]">
          <thead className="sticky top-0 bg-surface-2">
            <tr>{t.columns.map((c) => <th key={c} className="px-2 py-1 text-left font-medium text-muted">{c}</th>)}</tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i} className="border-t border-border align-top">
                {t.columns.map((c) => {
                  const v = r[c];
                  return <td key={c} className="whitespace-normal break-words px-2 py-1">{v === null || v === undefined ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v)}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(t.rows.length > TABLE_ROWS_SHOWN || t.note) && (
        <p className="border-t border-border px-2.5 py-1 text-[11px] text-muted">
          {t.rows.length > TABLE_ROWS_SHOWN ? `Showing ${TABLE_ROWS_SHOWN} of ${t.rows.length} rows here — the CSV has all of them. ` : ""}
          {t.note ?? ""}
        </p>
      )}
    </div>
  );
}

const STORAGE_KEY = "web-insight-agent-chat";
const POS_KEY = "web-insight-agent-pos";
const LAUNCHER_KEY = "web-insight-agent-launcher-pos";
const LOCALE_KEY = "web-insight-agent-locale";
const MODE_KEY = "web-insight-agent-mode";
const VOICE_KEY = "web-insight-agent-voice";
/** Other components (e.g. the topbar "Ask Agent" button) open the widget via this event. */
export const OPEN_EVENT = "web-agent:open";

/** SVAP §4 voice states. */
type VoiceState = "idle" | "listening" | "thinking" | "speaking";
const STATE_LABEL: Record<VoiceState, string> = {
  idle: "Idle",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
};

const SUGGESTIONS = [
  "How many open tasks do I have?",
  "Show me overdue invoices",
  "Take me to SEO & Analytics",
  "Create a task: fix homepage meta description",
];

/** Re-clamp against the live viewport using an element's measured size. */
function clampToView(a: Anchored, el: HTMLElement | null): Anchored {
  if (!el) return a;
  return clampAnchored(a, el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight);
}

/** Phones (< 640px): IRIS opens full-screen instead of as a floating, draggable card. */
function usePhone(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return phone;
}

export function WebAgent({ userKey = "", canAgent = true, isAdmin = false }: { userKey?: string; canAgent?: boolean; isAdmin?: boolean } = {}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const phone = usePhone();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [pending, startTransition] = useTransition();
  const [pos, setPos] = useState<Anchored>(DEFAULT_POS); // panel, edge-anchored
  const [launcherPos, setLauncherPos] = useState<Anchored>(DEFAULT_POS); // launcher, edge-anchored
  const [locale, setLocale] = useState<string>(SVAP_DEFAULT_LOCALE);
  const [confirmReq, setConfirmReq] = useState<PendingConfirm | null>(null);
  // Standard §1: Chat (read-only) | Agent, remembered per user on this device.
  const [mode, setMode] = useState<AgentMode>(canAgent ? "agent" : "chat");
  // Standard §2: Text | Talk, remembered per user on this device.
  const [voiceMode, setVoiceMode] = useState<VoiceMode>("text");
  const [hint, setHint] = useState<string | null>(null);
  const [noticed, setNoticed] = useState<Array<{ title: string; severity: string; question: string }> | null>(null);
  // Standard §8/§6: the Missions and Memory panels; unread mission results.
  const [panel, setPanel] = useState<null | "missions" | "memory">(null);
  const [unread, setUnread] = useState(0);
  // Standard §9: attachments read in the browser (text only + small images).
  const [attached, setAttached] = useState<ReadResult[]>([]);
  const [reading, setReading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const ldrag = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [launcherDragging, setLauncherDragging] = useState(false);
  const [launcherSnapping, setLauncherSnapping] = useState(false); // slide animation to the side

  const tts = useSpeech({ locale, rate: 1, transform: applyTtsLexicon, onEnd: () => afterSpeakingRef.current() });
  // Talk mode: when IRIS finishes speaking, listen again (and end the voice
  // conversation after SVAP.sessionIdleMs of silence).
  const afterSpeakingRef = useRef<() => void>(() => {});
  afterSpeakingRef.current = () => {
    if (voiceModeRef.current !== "talk" || !openRef.current) return;
    if (!micRef.current.listening) micRef.current.start();
    else micRef.current.rearm();
  };
  const voiceModeRef = useRef<VoiceMode>(voiceMode);
  voiceModeRef.current = voiceMode;
  const openRef = useRef(open);
  openRef.current = open;
  // Refs so the voice callbacks (registered once) always see current state.
  const speakingRef = useRef(false);
  speakingRef.current = tts.speaking;
  const confirmRef = useRef<PendingConfirm | null>(null);
  confirmRef.current = confirmReq;

  // SVAP §4/§7: route a spoken final utterance by the current mode. A plain
  // function (recreated each render) so it always closes over current state —
  // the voice hook reads the latest callback from its own ref at event time.
  function handleVoiceFinal(text: string) {
    // §7 barge-in: if TTS was talking when the user spoke, that utterance only
    // interrupts speech — don't also treat it as a command (avoids echo sends).
    if (speakingRef.current) { tts.stop(); return; }
    const t = text.trim();
    if (!t) return;
    // §8 confirm gate: while an action awaits confirmation, yes/no only.
    const pc = confirmRef.current;
    if (pc) {
      if (isAffirmation(t)) runConfirm(pc);
      else if (isNegation(t)) cancelConfirm();
      else speakAndLog(`Please say "yes" to ${pc.summary.replace(/\.$/, "")} or "no" to cancel.`, false);
      return;
    }
    send(t, { voice: true });
  }

  const mic = useDictation({
    onFinal: (t) => handleVoiceFinal(t),
    // Low confidence: put it in the box for the person to check — never sent as heard.
    onLowConfidence: (t) => { if (speakingRef.current) { tts.stop(); return; } setInput(t); setHint("I wasn't sure I heard that right — check the text and press Enter."); },
    onUnavailable: (reason) => setHint(reason),
    onSpeechStart: () => { if (speakingRef.current) tts.stop(); }, // §7 barge-in
    // §16: no speech after activation — the hook stops; show a short hint.
    onNoSpeech: () => setHint("Voice paused — press Space or tap the mic to talk again."),
    locale,
  });
  const micRef = useRef(mic);
  micRef.current = mic;

  // Open from a global event (topbar button).
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, []);

  // Standard §6 "What I noticed": fetched once, when the panel first opens.
  useEffect(() => {
    if (!open || noticed !== null) return;
    setNoticed([]);
    irisNoticed().then(setNoticed).catch(() => {});
  }, [open, noticed]);

  // Unread mission / watcher results (badge on the launcher and Missions button).
  useEffect(() => {
    let alive = true;
    const poll = () => irisNotificationList().then((n) => { if (alive) setUnread(n.unread); }).catch(() => {});
    poll();
    const t = setInterval(poll, 5 * 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  async function onPickFiles(list: FileList | null) {
    if (!list || !list.length) return;
    setReading(true);
    setHint(null);
    const next: ReadResult[] = [...attached];
    for (const f of Array.from(list)) {
      const files = next.filter((a) => a.type === "file").length;
      const imgs = next.filter((a) => a.type === "image").length;
      try {
        const r = await readAttachment(f);
        if (r.type === "file" && files >= FILES_MAX) { setHint(`Up to ${FILES_MAX} files per question.`); continue; }
        if (r.type === "image" && imgs >= IMAGES_MAX) { setHint(`Up to ${IMAGES_MAX} images per question.`); continue; }
        next.push(r);
      } catch (e) {
        setHint(e instanceof Error ? e.message : "Couldn't read that file.");
      }
    }
    setAttached(next);
    setReading(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  // Each page load starts a FRESH chat — the conversation is never restored, so
  // a refresh clears it. (Only the widget position and chosen language persist.)
  // Also clear any chat an older build saved to localStorage.
  useEffect(() => {
    try {
      localStorage.removeItem(STORAGE_KEY);
      const p = localStorage.getItem(POS_KEY);
      if (p) { const v = JSON.parse(p); if (isAnchored(v)) setPos(v); } // ignore old {x,y} format
      const lp = localStorage.getItem(LAUNCHER_KEY);
      if (lp) { const v = JSON.parse(lp); if (isAnchored(v)) setLauncherPos(snapToSide(v)); } // older saves could be mid-screen
      const loc = localStorage.getItem(LOCALE_KEY);
      if (isSupportedLocale(loc)) setLocale(loc);
      const m = localStorage.getItem(`${MODE_KEY}:${userKey}`);
      if (m) setMode(canAgent ? normalizeMode(m) : "chat");
      const v = localStorage.getItem(`${VOICE_KEY}:${userKey}`);
      if (v === "talk" || v === "text") setVoiceMode(v);
    } catch {
      /* ignore */
    }
  }, [userKey, canAgent]);
  useEffect(() => {
    try { localStorage.setItem(LOCALE_KEY, locale); } catch { /* ignore */ }
  }, [locale]);
  useEffect(() => {
    try { localStorage.setItem(`${MODE_KEY}:${userKey}`, mode); } catch { /* ignore */ }
  }, [mode, userKey]);
  useEffect(() => {
    try { localStorage.setItem(`${VOICE_KEY}:${userKey}`, voiceMode); } catch { /* ignore */ }
    tts.setEnabled(voiceMode === "talk");
    if (voiceMode === "text") tts.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceMode, userKey]);

  // Keep the widget on-screen through window resize / minimise / maximise /
  // rotate: re-clamp whichever element is mounted (panel when open, else launcher).
  useEffect(() => {
    const onResize = () => {
      setPos((p) => clampToView(p, panelRef.current));
      setLauncherPos((p) => clampToView(p, launcherRef.current));
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, []);
  // When the panel opens, make sure a position saved on a larger screen still fits.
  useEffect(() => {
    if (open) setPos((p) => clampToView(p, panelRef.current));
    else setLauncherPos((p) => clampToView(p, launcherRef.current));
  }, [open]);
  useEffect(() => {
    if (open) endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, pending, open, confirmReq]);

  // ── SVAP §5 keyboard: Space toggles mic, Esc cancels/stops ──
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      // Space types a space while there is text in the box; in an EMPTY box it talks.
      const field = el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA") ? (el as HTMLInputElement) : null;
      const typing = !!el && ((field !== null && field.value.length > 0) || el.tagName === "SELECT" || el.isContentEditable || (field !== null && field.type !== "text" && field.type !== "search" && field.type !== ""));
      if (e.code === "Space" && !typing && micRef.current.supported) {
        // §5.3/§11 Space is state-aware: speaking → barge-in; listening → send
        // now; idle → start listening.
        e.preventDefault();
        if (speakingRef.current) {
          tts.stop();
          if (!micRef.current.listening) toggleVoice();
        } else if (micRef.current.listening) {
          micRef.current.sendNow();
        } else {
          toggleVoice();
        }
      } else if (e.key === "Escape") {
        // most-urgent-first: dismiss confirm → stop speech → stop listening
        if (confirmRef.current) { e.preventDefault(); cancelConfirm(); }
        else if (speakingRef.current) { e.preventDefault(); tts.stop(); }
        else if (micRef.current.listening) { e.preventDefault(); micRef.current.stop(); setHint(null); }
        else if (voiceModeRef.current === "talk") { e.preventDefault(); setVoiceMode("text"); } // Esc again ends the voice conversation
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // ── Dragging (by the header) ──
  // Pointer capture keeps every move/up on the handle even when the pointer
  // races ahead of it, and pointercancel (browser took over the gesture)
  // ends the drag cleanly instead of leaving it stuck.
  const onDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panelRef.current || (e.pointerType === "mouse" && e.button !== 0)) return;
    if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) return;
    e.preventDefault(); // no text selection / native image drag
    const r = panelRef.current.getBoundingClientRect();
    drag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current || !panelRef.current) return;
    setPos(toAnchored(e.clientX - drag.current.dx, e.clientY - drag.current.dy, panelRef.current.offsetWidth, panelRef.current.offsetHeight, window.innerWidth, window.innerHeight));
  };
  const onDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setPos((p) => { try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch { /* ignore */ } return p; });
  };

  // ── Dragging the floating launcher (press + move to drag; tap/click to open) ──
  const DRAG_THRESHOLD = 5; // px of travel before a press counts as a drag
  const saveLauncher = (p: Anchored) => { try { localStorage.setItem(LAUNCHER_KEY, JSON.stringify(p)); } catch { /* ignore */ } };
  /** Dock the launcher to its nearest side with a short slide, then save it. */
  const dockLauncher = (p: Anchored) => {
    const next = snapToSide(p);
    setLauncherSnapping(true);
    window.setTimeout(() => setLauncherSnapping(false), 320);
    saveLauncher(next);
    return next;
  };
  const onLauncherDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!launcherRef.current || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault(); // stop native image drag + text selection (focus kept below)
    launcherRef.current.focus({ preventScroll: true });
    const el = launcherRef.current;
    // offsetLeft/Top ignore the hover scale transform, so the grab point never jumps.
    ldrag.current = { sx: e.clientX, sy: e.clientY, ox: el.offsetLeft, oy: el.offsetTop, moved: false };
    el.setPointerCapture(e.pointerId);
  };
  const onLauncherMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = ldrag.current;
    if (!d || !launcherRef.current) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return; // still a tap
    if (!d.moved) { d.moved = true; setLauncherDragging(true); }
    setLauncherPos(toAnchored(d.ox + dx, d.oy + dy, launcherRef.current.offsetWidth, launcherRef.current.offsetHeight, window.innerWidth, window.innerHeight));
  };
  const onLauncherUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = ldrag.current;
    if (!d) return;
    ldrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d.moved) {
      setLauncherDragging(false);
      suppressClick.current = true; // the click that follows a drag must not open the panel
      // Never rest mid-screen: slide to the nearest side from where it was released.
      const el = launcherRef.current;
      if (el) setLauncherPos(dockLauncher(toAnchored(d.ox + e.clientX - d.sx, d.oy + e.clientY - d.sy, el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight)));
    } else if (e.type === "pointerup") {
      setOpen(true); // it was a tap, not a drag
      suppressClick.current = true; // ...and don't let the trailing click toggle it again
    }
  };
  const onLauncherClick = () => {
    // Pointer taps are handled in onLauncherUp; this path is the keyboard (Enter/Space).
    if (suppressClick.current) { suppressClick.current = false; return; }
    setOpen(true);
  };
  // Keyboard: ←/→ dock the launcher to that side; ↑/↓ move it up/down (Shift = bigger steps).
  const onLauncherKey = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const el = launcherRef.current;
    if (!el || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      setLauncherPos(dockLauncher({ ...launcherPos, hx: e.key === "ArrowLeft" ? "left" : "right" }));
      return;
    }
    const step = (e.shiftKey ? 40 : 10) * (e.key === "ArrowUp" ? -1 : 1);
    const v = toAnchored(el.offsetLeft, el.offsetTop + step, el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight);
    const next = { ...launcherPos, vy: v.vy, y: v.y };
    setLauncherPos(next);
    saveLauncher(next);
  };

  function toggleVoice() {
    setHint(null);
    micRef.current.toggle();
  }

  /** Append an assistant line and (if TTS on) read it aloud. */
  function speakAndLog(text: string, pushMsg = true) {
    if (pushMsg) setMessages((m) => [...m, { id: `a-${Date.now()}`, role: "assistant", content: text }]);
    tts.speak(text);
  }

  function send(text?: string, o: { voice?: boolean; mode?: AgentMode } = {}) {
    const typed = (text ?? input).trim();
    const att = text === undefined ? attached : [];
    if ((!typed && !att.length) || pending || reading) return;
    // Standard §4: a short typed "yes / go ahead" confirms the waiting proposal
    // (the server still claims it; the model never confirms its own proposal).
    if (confirmReq && !att.length && text === undefined && typed.split(/\s+/).length <= 4) {
      if (isAffirmation(typed)) { setInput(""); setMessages((m) => [...m, { id: `u-${Date.now()}`, role: "user", content: typed }]); runConfirm(confirmReq); return; }
      if (isNegation(typed)) { setInput(""); setMessages((m) => [...m, { id: `u-${Date.now()}`, role: "user", content: typed }]); cancelConfirm(); return; }
    }
    const msg = typed || "Please read the attached file(s) and summarise what matters.";
    setInput("");
    if (att.length) setAttached([]);
    setHint(null);
    if (confirmReq) void cancelWebAgentAction({ id: confirmReq.id });
    setConfirmReq(null);
    const history = messages.map((m) => ({ role: m.role, content: m.content }));
    const useMode = o.mode ?? mode;
    setMessages((m) => [...m, { id: `u-${Date.now()}`, role: "user", content: msg, attached: att.length ? att.map((a) => a.name) : undefined }]);
    let tz: string | undefined;
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* ignore */ }
    startTransition(async () => {
      const res = await sendWebAgentMessage({
        history,
        message: msg,
        mode: useMode,
        tz,
        voice: !!o.voice,
        files: att.flatMap((a) => (a.type === "file" ? [{ name: a.name, kind: a.kind, text: a.text }] : [])),
        images: att.flatMap((a) => (a.type === "image" ? [{ name: a.name, dataUrl: a.dataUrl }] : [])),
      });
      const replyText = res.assistantText || res.error || "(no response)";
      setMessages((m) => [...m, { id: `a-${Date.now()}`, role: "assistant", content: replyText, tables: res.tables, charts: res.charts, needsAgent: res.needsAgent ? msg : undefined }]);
      // §8: a change needs an explicit confirm before it runs. A VOICE turn is
      // always read back aloud (even in Text mode) before a "yes" can confirm it.
      if (res.confirm) {
        setConfirmReq(res.confirm);
        tts.speak(`${res.confirm.summary} Shall I go ahead? Say yes or no.`, { force: !!o.voice });
        return;
      }
      tts.speak(replyText);
      if (voiceModeRef.current !== "talk") micRef.current.rearm();
      if (res.navigate?.path) router.push(res.navigate.path);
    });
  }

  /** Chat-mode hand-off: switch to Agent mode and ask the same thing again. */
  function switchToAgentAndAsk(question: string, msgId: string) {
    setMode("agent");
    setMessages((m) => m.map((x) => (x.id === msgId ? { ...x, needsAgent: undefined } : x)));
    send(question, { mode: "agent" });
  }

  /** §8: user confirmed — actually run the held-back action. */
  function runConfirm(pc: PendingConfirm) {
    if (pending) return;
    setConfirmReq(null);
    startTransition(async () => {
      const res = await confirmWebAgentAction({ id: pc.id });
      const replyText = res.assistantText || res.error || "Done.";
      setMessages((m) => [...m, { id: `a-${Date.now()}`, role: "assistant", content: replyText }]);
      tts.speak(replyText);
      if (res.navigate?.path) router.push(res.navigate.path);
    });
  }

  function cancelConfirm() {
    const pc = confirmRef.current;
    if (pc) void cancelWebAgentAction({ id: pc.id });
    setConfirmReq(null);
    speakAndLog("Okay, cancelled — nothing was changed.");
  }

  const voiceState: VoiceState = pending ? "thinking" : tts.speaking ? "speaking" : mic.listening ? "listening" : "idle";
  const panelStyle = anchoredStyle(pos);
  const dotColor: Record<VoiceState, string> = {
    idle: "bg-white/50",
    listening: "bg-red-300",
    thinking: "bg-amber-300",
    speaking: "bg-emerald-300",
  };

  return (
    <>
      {!open && (
        <button
          ref={launcherRef}
          data-activity-ignore // IRIS chat is not part of User Activity
          type="button"
          onPointerDown={onLauncherDown}
          onPointerMove={onLauncherMove}
          onPointerUp={onLauncherUp}
          onPointerCancel={onLauncherUp}
          onClick={onLauncherClick}
          onKeyDown={onLauncherKey}
          onDragStart={(e) => e.preventDefault()}
          style={anchoredStyle(launcherPos)}
          className={cn(
            "fixed z-[95] flex h-14 w-14 touch-none select-none items-center justify-center rounded-full bg-gradient-to-br from-accent to-accent-hover text-accent-foreground shadow-xl focus-ring [-webkit-touch-callout:none] [-webkit-user-select:none]",
            launcherDragging
              ? "cursor-grabbing scale-110 shadow-2xl"
              : launcherSnapping
                ? "cursor-grab transition-[left,right,transform] duration-300 ease-out motion-reduce:transition-none"
                : "cursor-grab transition-transform hover:scale-105",
          )}
          aria-label={`${IRIS.name}, Web Insight's agent — tap to open, drag to move, it docks to the nearest side`}
          title={`Ask ${IRIS.name} · drag to move`}
        >
          <IrisAvatar size={48} className="pointer-events-none" />
          {unread > 0 && <span className="absolute -right-0.5 -top-0.5 min-w-[18px] rounded-full bg-red-500 px-1 text-[10px] leading-[18px] text-white" aria-label={`${unread} new mission result${unread === 1 ? "" : "s"}`}>{unread > 9 ? "9+" : unread}</span>}
        </button>
      )}

      {open && (
        <div
          ref={panelRef}
          data-activity-ignore // IRIS chat is not part of User Activity
          style={phone ? undefined : panelStyle}
          role="dialog"
          aria-label={`${IRIS.name}, Web Insight's agent`}
          className={cn(
            "fixed z-[95] flex flex-col overflow-hidden bg-surface",
            phone
              ? "inset-0 h-[100dvh] w-full pb-[env(safe-area-inset-bottom)]"
              : "h-[min(42rem,calc(100dvh-2.5rem))] max-h-[calc(100dvh-2.5rem)] w-[28rem] max-w-[calc(100vw-2rem)] rounded-2xl border border-border shadow-2xl lg:w-[30rem]",
          )}
        >
          {/* Header — row 1: identity + window controls (drag handle on desktop) */}
          <div className="shrink-0 bg-gradient-to-r from-accent to-accent-hover text-accent-foreground">
            <div
              onPointerDown={phone ? undefined : onDragStart}
              onPointerMove={phone ? undefined : onDragMove}
              onPointerUp={phone ? undefined : onDragEnd}
              onPointerCancel={phone ? undefined : onDragEnd}
              className={cn(
                "flex select-none items-center gap-3 px-4 pb-2 pt-3",
                !phone && "cursor-grab touch-none active:cursor-grabbing",
              )}
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/20">
                <IrisAvatar size={32} />
              </span>
              <span className="min-w-0 flex-1 leading-tight">
                <span className="flex items-baseline gap-1.5">
                  <span className="text-base font-semibold" title={IRIS.meaning}>{IRIS.name}</span>
                  <span className="truncate text-xs text-white/80" title={IRIS.role}>{IRIS.role}</span>
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-white/85" aria-live="polite">
                  <span className={cn("inline-block h-1.5 w-1.5 shrink-0 rounded-full", dotColor[voiceState], voiceState === "listening" && "animate-pulse motion-reduce:animate-none")} aria-hidden="true" />
                  {STATE_LABEL[voiceState]}
                </span>
              </span>
              {!phone && <GripVertical className="h-4 w-4 shrink-0 text-white/60" aria-hidden="true" />}
              <button
                type="button"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => setOpen(false)}
                className="shrink-0 rounded-lg p-1.5 hover:bg-white/20 focus-ring"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Row 2: mode · missions · memory · voice language */}
            <div className="flex items-center gap-2 px-4 pb-3" onPointerDown={(e) => e.stopPropagation()}>
              {/* Standard §1: Chat | Agent */}
              <span role="radiogroup" aria-label="Agent mode" className="flex shrink-0 rounded-lg bg-white/15 p-0.5 text-xs">
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "chat"}
                  onClick={() => setMode("chat")}
                  title="Chat — read-only: answers, reports, explanations"
                  className={cn("flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors", mode === "chat" ? "bg-white text-accent shadow-sm" : "text-white/90 hover:bg-white/10")}
                >
                  <MessageSquare className="h-3.5 w-3.5" /> Chat
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "agent"}
                  disabled={!canAgent}
                  onClick={() => setMode("agent")}
                  title={canAgent ? "Agent — may make changes for you" : "Changes are switched off for your role (read-only)"}
                  className={cn("flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors disabled:opacity-50", mode === "agent" ? "bg-white text-accent shadow-sm" : "text-white/90 hover:bg-white/10")}
                >
                  <Bot className="h-3.5 w-3.5" /> Agent
                </button>
              </span>
              <span className="flex-1" />
              {/* §8 Missions · §6 Memory */}
              <button
                type="button"
                onClick={() => setPanel((p) => (p === "missions" ? null : "missions"))}
                aria-label={`Missions and watchers${unread ? ` (${unread} new result${unread === 1 ? "" : "s"})` : ""}`}
                aria-pressed={panel === "missions"}
                title="Missions & watchers"
                className={cn("relative shrink-0 rounded-lg p-1.5 hover:bg-white/20 focus-ring", panel === "missions" && "bg-white/25")}
              >
                <CalendarClock className="h-4 w-4" />
                {unread > 0 && <span className="absolute -right-0.5 -top-0.5 min-w-[14px] rounded-full bg-red-500 px-1 text-[9px] leading-[14px] text-white">{unread > 9 ? "9+" : unread}</span>}
              </button>
              <button
                type="button"
                onClick={() => setPanel((p) => (p === "memory" ? null : "memory"))}
                aria-label="What IRIS remembers"
                aria-pressed={panel === "memory"}
                title="Memory"
                className={cn("shrink-0 rounded-lg p-1.5 hover:bg-white/20 focus-ring", panel === "memory" && "bg-white/25")}
              >
                <Brain className="h-4 w-4" />
              </button>
              {/* §14 locale picker */}
              <label className="flex min-w-0 shrink items-center gap-1 rounded-lg bg-white/15 pl-2 text-xs" title="Voice language">
                <Globe className="h-3.5 w-3.5 shrink-0 text-white/80" aria-hidden="true" />
                <select
                  value={locale}
                  onChange={(e) => setLocale(e.target.value)}
                  aria-label="Voice language"
                  className="min-w-0 max-w-[8.5rem] cursor-pointer truncate bg-transparent py-1 pr-1 text-xs text-white outline-none focus-ring [&>option]:text-foreground"
                >
                  {SVAP_LOCALES.map((l) => (
                    <option key={l.value} value={l.value}>{l.label}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {/* Messages */}
          {panel && (
            <div className="flex-1 overflow-y-auto bg-surface-2/40 p-4">
              <button type="button" onClick={() => setPanel(null)} className="mb-2 inline-flex items-center gap-1 text-xs text-muted hover:text-foreground">
                <ArrowLeft className="h-3 w-3" /> Back to chat
              </button>
              <p className="mb-2 text-sm font-semibold text-foreground">{panel === "missions" ? "Missions & watchers" : `What ${IRIS.name} remembers`}{panel === "memory" && isAdmin ? " · admin" : ""}</p>
              {panel === "missions" ? <MissionsPanel onUnreadChange={setUnread} /> : <MemoryPanel />}
            </div>
          )}
          <div role="log" aria-live="polite" className={cn("flex-1 space-y-3 overflow-y-auto bg-surface-2/40 p-4", panel && "hidden")}>
            {messages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center text-center">
                <IrisAvatar size={56} className="mb-3" />
                <p className="text-sm font-semibold text-foreground">I&apos;m {IRIS.name}. How can I help?</p>
                <p className="text-[11px] text-muted-2">{IRIS.meaning}</p>
                <p className="mt-1 max-w-xs text-xs text-muted">
                  I can answer about SEO, tasks, issues, servers, competitors, reports and invoices — and create tasks, log
                  work, record issues, run audits or take you to any page.
                </p>
                <p className="mt-2 text-[11px] text-muted-2">Press <kbd className="rounded border border-border px-1">Space</kbd> to talk · <kbd className="rounded border border-border px-1">Esc</kbd> to stop · {mode === "chat" ? "Chat mode (read-only)" : "Agent mode (changes wait for your confirm)"}</p>
                {noticed && noticed.length > 0 && (
                  <div className="mt-4 w-full max-w-sm text-left">
                    <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">What I noticed</p>
                    <ul className="space-y-1">
                      {noticed.map((o, i) => (
                        <li key={i}>
                          <button
                            type="button"
                            onClick={() => send(o.question || o.title)}
                            className="w-full rounded-lg border border-border bg-surface px-2.5 py-1.5 text-left text-xs text-foreground hover:border-accent"
                          >
                            <span className={cn("mr-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle", o.severity === "high" ? "bg-red-500" : o.severity === "medium" ? "bg-amber-500" : "bg-sky-500")} aria-hidden="true" />
                            {o.title}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {SUGGESTIONS.map((s) => (
                    <button
                      key={s}
                      onClick={() => send(s)}
                      className="rounded-full border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:border-accent hover:text-accent"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div key={m.id} className={cn("flex items-end gap-2", m.role === "user" ? "justify-end" : "justify-start")}>
                  {m.role === "assistant" && (
                    <IrisAvatar size={24} className="shrink-0" />
                  )}
                  <div
                    className={cn(
                      "min-w-0 max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm shadow-sm [overflow-wrap:anywhere]",
                      m.role === "user" ? "rounded-br-sm bg-accent text-accent-foreground" : "rounded-bl-sm bg-surface text-foreground",
                    )}
                  >
                    <p className="whitespace-pre-wrap leading-relaxed">{m.content}</p>
                    {m.attached?.length ? <p className="mt-1 text-[11px] opacity-80">📎 {m.attached.join(", ")}</p> : null}
                    {m.charts?.map((c, i) => <IrisChart key={`c${i}`} c={c} />)}
                    {m.tables?.map((t, i) => <DataTable key={i} t={t} />)}
                    {m.needsAgent && canAgent && (
                      <button
                        type="button"
                        onClick={() => switchToAgentAndAsk(m.needsAgent!, m.id)}
                        disabled={pending}
                        className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-foreground disabled:opacity-50"
                      >
                        <Bot className="h-3.5 w-3.5" /> Switch to Agent mode and do it
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}

            {/* §8 confirm card (click fallback for the spoken yes/no) */}
            {confirmReq && (
              <div className="rounded-xl border border-amber-400/50 bg-amber-50 p-3 text-sm dark:bg-amber-500/10">
                <p className="font-medium text-foreground">Confirm this action</p>
                <p className="mt-0.5 text-foreground/90">{confirmReq.summary}</p>
                <div className="mt-2.5 flex gap-2">
                  <button
                    onClick={() => runConfirm(confirmReq)}
                    disabled={pending}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-foreground disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" /> Yes, do it
                  </button>
                  <button
                    onClick={cancelConfirm}
                    disabled={pending}
                    className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-medium text-foreground disabled:opacity-50"
                  >
                    No, cancel
                  </button>
                </div>
                <p className="mt-1.5 text-[11px] text-muted">Or say “yes” / “no”.</p>
              </div>
            )}

            {pending && (
              <div className="flex items-center gap-2 text-xs text-muted">
                <IrisAvatar size={24} />
                <span className="inline-flex gap-1">
                  <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-2 [animation-delay:-0.2s] motion-reduce:animate-none" />
                  <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-2 [animation-delay:-0.1s] motion-reduce:animate-none" />
                  <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-2 motion-reduce:animate-none" />
                </span>
              </div>
            )}
            {hint && !mic.listening && <p className="text-center text-[11px] text-muted">{hint}</p>}
            {mic.listening && (
              <p className="flex items-center justify-center gap-2 text-center text-xs text-accent">
                <span className="inline-block h-2 w-2 animate-ping rounded-full bg-red-500 motion-reduce:animate-none" aria-hidden="true" />
                {mic.interim ? `“${mic.interim}”` : "Listening… speak, it sends automatically."}
              </p>
            )}
            <div ref={endRef} />
          </div>

          {/* Composer */}
          {(attached.length > 0 || reading) && (
            <div className="flex flex-wrap gap-1 border-t border-border bg-surface px-3 pt-2 text-[11px]">
              {attached.map((a, i) => (
                <span key={i} className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5">
                  {a.type === "image" ? <ImageIcon className="h-3 w-3" /> : <FileText className="h-3 w-3" />}
                  {a.name}
                  <button type="button" aria-label={`Remove ${a.name}`} onClick={() => setAttached((x) => x.filter((_, j) => j !== i))}><X className="h-3 w-3" /></button>
                </span>
              ))}
              {reading && <span className="text-muted">Reading…</span>}
            </div>
          )}
          <form onSubmit={(e) => { e.preventDefault(); send(); }} className="flex shrink-0 items-center gap-1.5 border-t border-border bg-surface p-2.5 sm:p-3">
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              accept=".xlsx,.xlsm,.xls,.ods,.csv,.tsv,.docx,.pdf,.pptx,.txt,.md,.json,.log,.xml,.html,.png,.jpg,.jpeg,.webp,.gif"
              onChange={(e) => void onPickFiles(e.target.files)}
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={pending || reading}
              title="Attach Excel, CSV, Word, PDF, PowerPoint, text or images — read as data"
              aria-label="Attach files"
              className="flex h-10 w-8 shrink-0 items-center justify-center rounded-xl text-muted hover:text-foreground disabled:opacity-50"
            >
              <Paperclip className="h-4 w-4" />
            </button>
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={mic.listening ? "Listening…" : mode === "chat" ? "Ask anything (Chat mode is read-only)…" : "Ask, say where to go, or what to do…"}
              disabled={pending}
              className="h-10 min-w-0 flex-1 rounded-xl border border-border bg-surface-2 px-3 text-sm focus-ring"
            />
            {mic.supported && (
              <button
                type="button"
                onClick={toggleVoice}
                title={mic.listening ? "Stop voice mode (Esc)" : "Hands-free voice (Space): speak and it sends automatically"}
                aria-label={mic.listening ? "Stop voice mode" : "Start voice mode"}
                aria-pressed={mic.listening}
                className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border", mic.listening ? "bg-accent text-accent-foreground" : "text-muted hover:text-foreground")}
              >
                {mic.listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              </button>
            )}
            {tts.supported && (
              <button
                type="button"
                onClick={() => setVoiceMode((v) => (v === "talk" ? "text" : "talk"))}
                title={voiceMode === "talk" ? "Talk mode: every answer is spoken and the mic re-opens (click for Text)" : "Text mode: answers are not spoken (click for Talk)"}
                aria-label={voiceMode === "talk" ? "Switch to Text mode" : "Switch to Talk mode"}
                aria-pressed={voiceMode === "talk"}
                className={cn("flex h-10 shrink-0 items-center gap-1 rounded-xl border border-border px-2.5 text-[11px]", voiceMode === "talk" ? "bg-accent text-accent-foreground" : "text-muted hover:text-foreground")}
              >
                {voiceMode === "talk" ? <Volume2 className="h-4 w-4" /> : <Keyboard className="h-4 w-4" />}
                <span className="hidden sm:inline">{voiceMode === "talk" ? "Talk" : "Text"}</span>
              </button>
            )}
            <button type="submit" aria-label="Send" disabled={pending || reading || (!input.trim() && !attached.length)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-foreground disabled:opacity-50">
              <Send className="h-4 w-4" />
            </button>
          </form>
          <p className="sr-only">SVAP voice protocol v{SVAP_VERSION}. Current state: {STATE_LABEL[voiceState]}.</p>
        </div>
      )}
    </>
  );
}
