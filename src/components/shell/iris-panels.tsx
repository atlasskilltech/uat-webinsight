"use client";

import { useEffect, useState, useTransition } from "react";
import { Play, Pause, Trash2, Pencil, Plus, X } from "lucide-react";
import {
  irisMissionList,
  irisMissionSave,
  irisMissionToggle,
  irisMissionDelete,
  irisMissionRunNow,
  irisNotificationList,
  irisNotificationsRead,
  irisMemoryList,
  irisMemoryAdd,
  irisMemoryForget,
  type MemoryView,
} from "@/lib/web-agent/action";
import type { MissionView, NotificationView } from "@/lib/web-agent/missions";
import { MISSION_TEMPLATES, type MissionKind } from "@/lib/web-agent/mission-core";
import { SCHEDULE_KINDS, type Schedule, type ScheduleKind } from "@/lib/web-agent/schedule";
import { cn } from "@/lib/utils";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) + " IST" : "—");

interface Draft {
  id?: string;
  name: string;
  prompt: string;
  kind: MissionKind;
  schedule: Schedule;
  emailMe: boolean;
  enabled: boolean;
}
const EMPTY: Draft = { name: "", prompt: "", kind: "mission", schedule: { kind: "daily", hour: 9, minute: 0, weekday: 1, dayOfMonth: 1 }, emailMe: true, enabled: true };

const field = "w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-foreground";

/** Standard §8: missions and watchers — create / edit / pause / run / delete, plus their results. */
export function MissionsPanel({ onUnreadChange }: { onUnreadChange?: (n: number) => void }) {
  const [missions, setMissions] = useState<MissionView[] | null>(null);
  const [notes, setNotes] = useState<NotificationView[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const load = () =>
    start(async () => {
      const r = await irisMissionList();
      setMissions(r.missions);
      if (!r.ok && r.error) setMsg(r.error);
      const n = await irisNotificationList();
      setNotes(n.items);
      if (n.unread) {
        await irisNotificationsRead();
        onUnreadChange?.(0);
      }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, []);

  const setSched = (p: Partial<Schedule>) => setDraft((d) => (d ? { ...d, schedule: { ...d.schedule, ...p } } : d));

  return (
    <div className="space-y-3 text-xs">
      <p className="text-muted">Missions run on a schedule (IST) and deliver their answer to you here{" "}and by email. Watchers only notify you when something needs attention. Both are read-only: they never change anything.</p>
      {msg && <p className="rounded-md bg-amber-50 px-2 py-1 text-amber-800 dark:bg-amber-500/10 dark:text-amber-200">{msg}</p>}

      {draft ? (
        <form
          className="space-y-2 rounded-lg border border-border bg-surface p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await irisMissionSave({ id: draft.id, mission: draft });
              if (!r.ok) {
                setMsg(r.error ?? "Could not save.");
                return;
              }
              setDraft(null);
              setMsg(null);
              load();
            });
          }}
        >
          <div className="flex gap-2">
            <label className="flex-1">
              <span className="text-muted">Name</span>
              <input className={field} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Morning briefing" />
            </label>
            <label>
              <span className="text-muted">Type</span>
              <select className={field} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as MissionKind })}>
                <option value="mission">Mission</option>
                <option value="watcher">Watcher (alerts only)</option>
              </select>
            </label>
          </div>
          <label className="block">
            <span className="text-muted">What should IRIS do each run?</span>
            <textarea className={cn(field, "h-20")} value={draft.prompt} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} required maxLength={2000} />
          </label>
          <div className="flex flex-wrap items-end gap-2">
            <label>
              <span className="text-muted">Repeats</span>
              <select className={field} value={draft.schedule.kind} onChange={(e) => setSched({ kind: e.target.value as ScheduleKind })}>
                {SCHEDULE_KINDS.map((k) => <option key={k} value={k}>{k === "weekdays" ? "Weekdays (Mon–Fri)" : k[0].toUpperCase() + k.slice(1)}</option>)}
              </select>
            </label>
            {draft.schedule.kind === "weekly" && (
              <label>
                <span className="text-muted">Day</span>
                <select className={field} value={draft.schedule.weekday} onChange={(e) => setSched({ weekday: Number(e.target.value) })}>
                  {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                </select>
              </label>
            )}
            {draft.schedule.kind === "monthly" && (
              <label>
                <span className="text-muted">Day of month</span>
                <input type="number" min={1} max={28} className={cn(field, "w-16")} value={draft.schedule.dayOfMonth} onChange={(e) => setSched({ dayOfMonth: Number(e.target.value) })} />
              </label>
            )}
            {draft.schedule.kind !== "hourly" && (
              <label>
                <span className="text-muted">Hour (IST)</span>
                <input type="number" min={0} max={23} className={cn(field, "w-16")} value={draft.schedule.hour} onChange={(e) => setSched({ hour: Number(e.target.value) })} />
              </label>
            )}
            <label>
              <span className="text-muted">Minute</span>
              <input type="number" min={0} max={59} className={cn(field, "w-16")} value={draft.schedule.minute} onChange={(e) => setSched({ minute: Number(e.target.value) })} />
            </label>
          </div>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={draft.emailMe} onChange={(e) => setDraft({ ...draft, emailMe: e.target.checked })} /> Also email me (when email is set up)
          </label>
          <div className="flex gap-2">
            <button type="submit" disabled={pending} className="rounded-md bg-accent px-3 py-1 font-medium text-accent-foreground disabled:opacity-50">Save</button>
            <button type="button" onClick={() => setDraft(null)} className="rounded-md border border-border px-3 py-1">Cancel</button>
          </div>
        </form>
      ) : (
        <div className="space-y-1.5">
          <button type="button" onClick={() => setDraft({ ...EMPTY })} className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 font-medium text-accent-foreground">
            <Plus className="h-3 w-3" /> New mission
          </button>
          <div className="flex flex-wrap gap-1">
            {MISSION_TEMPLATES.map((t) => (
              <button key={t.name} type="button" onClick={() => setDraft({ ...EMPTY, name: t.name, prompt: t.prompt, kind: t.kind, schedule: { ...EMPTY.schedule, ...t.schedule } })} className="rounded-full border border-border px-2 py-0.5 text-[11px] hover:border-accent">
                {t.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {missions === null ? (
        <p className="text-muted">Loading…</p>
      ) : missions.length === 0 ? (
        <p className="text-muted">No missions yet.</p>
      ) : (
        <ul className="space-y-1.5">
          {missions.map((m) => (
            <li key={m.id} className="rounded-lg border border-border bg-surface p-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-medium text-foreground">
                    {m.name} <span className="text-[10px] uppercase text-muted">{m.kind}</span> {!m.enabled && <span className="text-[10px] uppercase text-amber-600">paused</span>}
                  </p>
                  <p className="text-muted">{m.scheduleText} · next {m.enabled ? fmt(m.nextRunAt) : "—"}</p>
                  {m.lastRunAt && <p className="text-muted">Last run {fmt(m.lastRunAt)} · {m.lastStatus}</p>}
                </div>
                <div className="flex shrink-0 gap-0.5">
                  <button type="button" aria-label="Run now" title="Run now" disabled={pending} onClick={() => start(async () => { const r = await irisMissionRunNow({ id: m.id }); setMsg(r.ok ? `Ran: ${r.status}` : r.message ?? "Failed."); load(); })} className="rounded p-1 hover:bg-surface-hover"><Play className="h-3.5 w-3.5" /></button>
                  <button type="button" aria-label={m.enabled ? "Pause" : "Resume"} title={m.enabled ? "Pause" : "Resume"} disabled={pending} onClick={() => start(async () => { await irisMissionToggle({ id: m.id, enabled: !m.enabled }); load(); })} className="rounded p-1 hover:bg-surface-hover">{m.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 text-emerald-600" />}</button>
                  <button type="button" aria-label="Edit" title="Edit" onClick={() => setDraft({ id: m.id, name: m.name, prompt: m.prompt, kind: m.kind, schedule: m.schedule, emailMe: m.emailMe, enabled: m.enabled })} className="rounded p-1 hover:bg-surface-hover"><Pencil className="h-3.5 w-3.5" /></button>
                  <button type="button" aria-label="Delete" title="Delete" disabled={pending} onClick={() => start(async () => { await irisMissionDelete({ id: m.id }); load(); })} className="rounded p-1 text-danger hover:bg-surface-hover"><Trash2 className="h-3.5 w-3.5" /></button>
                </div>
              </div>
              {m.lastResult && <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-foreground/80">{m.lastResult}</p>}
            </li>
          ))}
        </ul>
      )}

      {notes.length > 0 && (
        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Recent results</p>
          <ul className="space-y-1">
            {notes.map((n) => (
              <li key={n.id} className="rounded-md border border-border bg-surface p-2">
                <p className="font-medium text-foreground">{n.title} {!n.read && <span className="ml-1 rounded bg-accent px-1 text-[9px] text-accent-foreground">new</span>}</p>
                <p className="text-[10px] text-muted">{fmt(n.createdAt)}</p>
                <p className="mt-0.5 line-clamp-4 whitespace-pre-wrap">{n.body}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Standard §6: what IRIS remembers — taught org rules and the person's own memory. */
export function MemoryPanel() {
  const [view, setView] = useState<MemoryView | null>(null);
  const [text, setText] = useState("");
  const [scope, setScope] = useState<"me" | "org">("me");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const load = () => start(async () => setView(await irisMemoryList()));
  useEffect(load, []);

  const item = (id: string, t: string, canForget: boolean) => (
    <li key={id} className="flex items-start justify-between gap-2 rounded-md border border-border bg-surface px-2 py-1">
      <span className="whitespace-pre-wrap">{t}</span>
      {canForget && (
        <button type="button" aria-label="Forget" title="Forget" disabled={pending} onClick={() => start(async () => { const r = await irisMemoryForget({ id }); setMsg(r.message); setView(await irisMemoryList()); })} className="shrink-0 rounded p-0.5 hover:bg-surface-hover">
          <X className="h-3 w-3" />
        </button>
      )}
    </li>
  );

  return (
    <div className="space-y-3 text-xs">
      <p className="text-muted">Tell IRIS &ldquo;remember …&rdquo; in the chat, or add it here. Personal memory is only yours; taught rules (admins) apply to everyone. IRIS never stores passwords, keys or contact details.</p>
      {msg && <p className="rounded-md bg-surface-2 px-2 py-1">{msg}</p>}
      <form
        className="flex gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            const r = await irisMemoryAdd({ text, scope });
            setMsg(r.message);
            if (r.ok) setText("");
            setView(await irisMemoryList());
          });
        }}
      >
        <input className={field} value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Show numbers in lakhs" maxLength={400} />
        {view?.isAdmin && (
          <select className={cn(field, "w-24")} value={scope} onChange={(e) => setScope(e.target.value === "org" ? "org" : "me")} aria-label="Remember for">
            <option value="me">Me</option>
            <option value="org">Everyone</option>
          </select>
        )}
        <button type="submit" disabled={pending || !text.trim()} className="rounded-md bg-accent px-2.5 font-medium text-accent-foreground disabled:opacity-50">Add</button>
      </form>
      {view === null ? (
        <p className="text-muted">Loading…</p>
      ) : (
        <>
          <div>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Your memory</p>
            {view.personal.length ? <ul className="space-y-1">{view.personal.map((m) => item(m.id, m.text, true))}</ul> : <p className="text-muted">Nothing yet.</p>}
          </div>
          <div>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Taught rules (everyone)</p>
            {view.org.length ? <ul className="space-y-1">{view.org.map((m) => item(m.id, m.text, view.isAdmin))}</ul> : <p className="text-muted">None yet.</p>}
          </div>
        </>
      )}
    </div>
  );
}
