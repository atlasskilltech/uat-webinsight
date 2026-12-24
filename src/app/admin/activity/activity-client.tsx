"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import { Activity, CalendarRange, Download, Eye, MousePointerClick, Search, Users, X } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input, Select, Options } from "@/components/ui/form";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { StatCard } from "@/components/ui/stat-card";
import { fmtDateTime, fmtRelative } from "@/lib/dates";
import { ACTIVITY_KINDS, KIND_LABEL, describeActivity, deviceLabel, type ActivityKind } from "@/lib/activity/core";
import {
  ACTIVITY_RANGES,
  DEFAULT_RANGE,
  activityQuery,
  dayWindow,
  isExplicitRange,
  localInputToIso,
  toDateInput,
  toDateTimeInput,
  type ActivityParams,
  type ActivityRange,
} from "@/lib/activity/filters";

interface Row {
  id: string;
  userId: string;
  userEmail: string;
  userName: string | null;
  kind: string;
  path: string;
  pageTitle: string | null;
  label: string | null;
  context: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date | string;
}
interface UserSummary {
  userId: string;
  userEmail: string;
  userName: string | null;
  pageViews: number;
  actions: number;
  lastSeen: Date | string;
}

/** True after the first client render (before it, output must match the server). */
function useMounted(): boolean {
  const [m, setM] = useState(false);
  useEffect(() => setM(true), []);
  return m;
}

/**
 * A timestamp in the VIEWER's local time. The server renders in UTC, so the
 * first render shows a fixed UTC string (identical on server and client: no
 * hydration mismatch), then switches to local time once mounted.
 */
function LocalTime({ value, relative = false }: { value: Date | string; relative?: boolean }) {
  const mounted = useMounted();
  const d = new Date(value);
  const iso = d.toISOString();
  if (!mounted) return <time dateTime={iso}>{iso.slice(0, 16).replace("T", " ")} UTC</time>;
  const exact = fmtDateTime(d);
  return (
    <time dateTime={iso} title={relative ? exact : fmtRelative(d)}>
      {relative ? fmtRelative(d) : exact}
    </time>
  );
}

const KIND_TONE: Record<string, "info" | "accent" | "warning"> = { page_view: "info", click: "accent", change: "warning" };

export function ActivityClient({
  params,
  rows,
  totals,
  byUser,
  pages,
  users,
  pageSize,
  loadError,
}: {
  params: ActivityParams;
  rows: Row[];
  totals: { events: number; pageViews: number; actions: number; users: number };
  byUser: UserSummary[];
  pages: Array<{ path: string; pageTitle: string | null; views: number }>;
  users: Array<{ id: string; name: string; email: string }>;
  pageSize: number;
  loadError: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [q, setQ] = useState(params.q);

  // ── Time range: presets, one particular date, or a custom from–to with time ──
  // Shown range (may be "custom" before Apply is pressed, without navigating).
  const [rangeSel, setRangeSel] = useState<ActivityRange>(params.range);
  // <input type="date|datetime-local"> values are LOCAL time, so they are filled
  // in after mount (the server renders in UTC and would mismatch).
  const [day, setDay] = useState("");
  const [fromIn, setFromIn] = useState("");
  const [toIn, setToIn] = useState("");
  const [windowLabel, setWindowLabel] = useState("");
  useEffect(() => {
    setRangeSel(params.range);
    const now = new Date();
    const from = params.from ? new Date(params.from) : null;
    const to = params.to ? new Date(params.to) : null;
    setDay(toDateInput(from ?? now));
    const weekAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7);
    setFromIn(toDateTimeInput(from ?? weekAgo));
    setToIn(to ? toDateTimeInput(to) : "");
    const fmt = (d: Date) => d.toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
    if (params.range === "date" && from) {
      setWindowLabel(`Showing ${from.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}`);
    } else if (params.range === "custom" && (from || to)) {
      setWindowLabel(`Showing ${from ? fmt(from) : "the beginning"} → ${to ? fmt(to) : "now"}`);
    } else {
      setWindowLabel("");
    }
  }, [params.range, params.from, params.to]);
  const [rangeError, setRangeError] = useState("");

  const onRangeSelect = (r: ActivityRange) => {
    setRangeError("");
    if (r === "date") {
      // Open on today straight away; the date picker changes it.
      const w = dayWindow(toDateInput(new Date()))!;
      go({ range: "date", from: w.from, to: w.to });
    } else if (r === "custom") {
      setRangeSel("custom"); // show the From/To fields; nothing loads until Apply
    } else {
      go({ range: r, from: "", to: "" });
    }
  };
  const onDayChange = (v: string) => {
    setDay(v);
    const w = dayWindow(v);
    if (w) go({ range: "date", from: w.from, to: w.to });
  };
  const applyCustom = () => {
    const from = localInputToIso(fromIn);
    const to = localInputToIso(toIn);
    if (!from && !to) return setRangeError("Pick a start, an end, or both.");
    if (from && to && from >= to) return setRangeError("The end must be after the start.");
    setRangeError("");
    go({ range: "custom", from, to });
  };

  const go = (next: Partial<ActivityParams>) => {
    // Any filter change returns to page 1 unless a page is given.
    const qs = activityQuery({ ...params, q, page: 1, ...next });
    router.push(qs ? `${pathname}?${qs}` : pathname);
  };

  const totalPages = Math.max(1, Math.ceil(totals.events / pageSize));
  const exportQs = activityQuery({ ...params, page: 1 });
  const selectedUser = users.find((u) => u.id === params.user);
  const filtered = !!(params.user || params.kind || params.q || isExplicitRange(params.range));

  return (
    <div className="space-y-5">
      {loadError && (
        <Card>
          <CardContent className="py-4 text-sm text-danger">{loadError}</CardContent>
        </Card>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            go({ q });
          }}
          className="relative min-w-[200px] flex-1"
        >
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-2" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search page, action or user…" className="pl-9" aria-label="Search activity" />
        </form>
        <Select value={params.user} onChange={(e) => go({ user: e.target.value })} className="w-auto max-w-[16rem]" aria-label="Filter by user">
          <Options options={[{ value: "", label: "All users" }, ...users.map((u) => ({ value: u.id, label: `${u.name} (${u.email})` }))]} />
        </Select>
        <Select value={params.kind} onChange={(e) => go({ kind: e.target.value as ActivityKind | "" })} className="w-auto" aria-label="Filter by activity type">
          <Options options={[{ value: "", label: "All activity" }, ...ACTIVITY_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))]} />
        </Select>
        <Select value={rangeSel} onChange={(e) => onRangeSelect(e.target.value as ActivityRange)} className="w-auto" aria-label="Time range">
          <Options options={ACTIVITY_RANGES.map((r) => ({ value: r.value, label: r.label }))} />
        </Select>
        {filtered && (
          <Button variant="ghost" onClick={() => { setQ(""); setRangeError(""); go({ user: "", kind: "", q: "", range: DEFAULT_RANGE, from: "", to: "" }); }}>
            <X className="h-4 w-4" /> Clear
          </Button>
        )}
        <a
          href={`/api/admin/activity/export${exportQs ? `?${exportQs}` : ""}`}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-sm font-medium text-foreground hover:bg-surface-hover focus-ring"
          download
        >
          <Download className="h-4 w-4" /> Export CSV
        </a>
      </div>

      {/* One particular date, or a custom from–to window with times */}
      {rangeSel === "date" && (
        <div className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-surface p-3">
          <label className="text-sm">
            <span className="mb-1 block text-xs font-medium text-muted">Date</span>
            <Input type="date" value={day} max={toDateInput(new Date())} onChange={(e) => onDayChange(e.target.value)} className="w-auto" aria-label="Activity date" />
          </label>
          <p className="pb-2 text-xs text-muted">The whole day, midnight to midnight, in your local time.</p>
        </div>
      )}
      {rangeSel === "custom" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            applyCustom();
          }}
          className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-surface p-3"
        >
          <label className="text-sm">
            <span className="mb-1 block text-xs font-medium text-muted">From</span>
            <Input type="datetime-local" value={fromIn} onChange={(e) => setFromIn(e.target.value)} max={toIn || undefined} className="w-auto" aria-label="From date and time" />
          </label>
          <label className="text-sm">
            <span className="mb-1 block text-xs font-medium text-muted">To</span>
            <Input type="datetime-local" value={toIn} onChange={(e) => setToIn(e.target.value)} min={fromIn || undefined} className="w-auto" aria-label="To date and time" />
          </label>
          <Button type="submit">
            <CalendarRange className="h-4 w-4" /> Apply
          </Button>
          <p className="basis-full text-xs text-muted">Your local time. Leave “To” empty to include everything up to now.</p>
          {rangeError && <p className="basis-full text-sm text-danger" role="alert">{rangeError}</p>}
        </form>
      )}
      {windowLabel && <p className="text-sm text-muted">{windowLabel}.</p>}

      {selectedUser && (
        <p className="text-sm text-muted">
          Showing activity for <strong className="text-foreground">{selectedUser.name}</strong> ({selectedUser.email}).
        </p>
      )}

      {/* Totals */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Active users" value={totals.users.toLocaleString()} icon={Users} />
        <StatCard label="Page visits" value={totals.pageViews.toLocaleString()} icon={Eye} />
        <StatCard label="Actions" value={totals.actions.toLocaleString()} icon={MousePointerClick} hint="Buttons pressed and settings changed." />
        <StatCard label="Total events" value={totals.events.toLocaleString()} icon={Activity} />
      </div>

      {/* Per-user summary + most visited pages */}
      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Users</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {byUser.length === 0 ? (
              <p className="px-5 pb-5 text-sm text-muted">No user activity in this range.</p>
            ) : (
              <Table>
                <THead>
                  <TR>
                    <TH>User</TH>
                    <TH className="text-right">Page visits</TH>
                    <TH className="text-right">Actions</TH>
                    <TH>Last active</TH>
                  </TR>
                </THead>
                <TBody>
                  {byUser.map((u) => (
                    <TR key={u.userId}>
                      <TD>
                        <button
                          type="button"
                          onClick={() => go({ user: params.user === u.userId ? "" : u.userId })}
                          className="text-left hover:underline focus-ring"
                          data-activity-label="Filter activity by user"
                        >
                          <span className="block font-medium text-foreground">{u.userName || u.userEmail}</span>
                          <span className="block text-xs text-muted">{u.userEmail}</span>
                        </button>
                      </TD>
                      <TD className="text-right tabular-nums">{u.pageViews.toLocaleString()}</TD>
                      <TD className="text-right tabular-nums">{u.actions.toLocaleString()}</TD>
                      <TD className="whitespace-nowrap text-muted"><LocalTime value={u.lastSeen} relative /></TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Most visited pages</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {pages.length === 0 ? (
              <p className="px-5 pb-5 text-sm text-muted">No page visits in this range.</p>
            ) : (
              <ul className="divide-y divide-border text-sm">
                {pages.map((p) => (
                  <li key={p.path} className="flex items-center justify-between gap-3 px-5 py-2.5">
                    <span className="min-w-0">
                      <span className="block truncate text-foreground">{p.pageTitle || p.path}</span>
                      <span className="block truncate font-mono text-xs text-muted-2">{p.path}</span>
                    </span>
                    <span className="shrink-0 tabular-nums text-muted">{p.views.toLocaleString()}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Activity log */}
      <Card>
        <CardHeader>
          <CardTitle>Activity log</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {rows.length === 0 ? (
            <div className="p-5">
              <EmptyState
                icon={Activity}
                title="No activity found"
                description={filtered ? "Nothing matches these filters. Try a wider time range or clear the filters." : "Page visits and actions appear here as people use the portal."}
              />
            </div>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>When</TH>
                  <TH>User</TH>
                  <TH>Type</TH>
                  <TH>Activity</TH>
                  <TH>Page</TH>
                  <TH>Device</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="whitespace-nowrap text-muted"><LocalTime value={r.createdAt} /></TD>
                    <TD>
                      <span className="block font-medium text-foreground">{r.userName || r.userEmail}</span>
                      {r.userName && <span className="block text-xs text-muted">{r.userEmail}</span>}
                    </TD>
                    <TD>
                      <Badge tone={KIND_TONE[r.kind] ?? "neutral"}>{KIND_LABEL[r.kind as ActivityKind] ?? r.kind}</Badge>
                    </TD>
                    <TD className="min-w-[14rem] text-foreground">{describeActivity(r)}</TD>
                    <TD className="max-w-[18rem]">
                      <Link href={r.path} className="block truncate text-accent hover:underline" title={r.path} data-activity-ignore>
                        {r.pageTitle || r.path}
                      </Link>
                      {r.pageTitle && <span className="block truncate font-mono text-xs text-muted-2">{r.path}</span>}
                    </TD>
                    <TD className="whitespace-nowrap text-xs text-muted" title={[r.userAgent, r.ip].filter(Boolean).join(" · ")}>
                      {deviceLabel(r.userAgent) || "—"}
                      {r.ip && <span className="block font-mono text-muted-2">{r.ip}</span>}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {totals.events > pageSize && (
        <div className="flex items-center justify-between text-sm text-muted">
          <span>
            Page {params.page} of {totalPages} · {totals.events.toLocaleString()} events
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" disabled={params.page <= 1} onClick={() => go({ page: params.page - 1 })}>
              Previous
            </Button>
            <Button size="sm" variant="secondary" disabled={params.page >= totalPages} onClick={() => go({ page: params.page + 1 })}>
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
