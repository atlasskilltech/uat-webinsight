"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import { Activity, Download, Eye, MousePointerClick, Search, Users, X } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input, Select, Options } from "@/components/ui/form";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { StatCard } from "@/components/ui/stat-card";
import { fmtDateTime, fmtRelative } from "@/lib/dates";
import { ACTIVITY_KINDS, KIND_LABEL, describeActivity, deviceLabel, type ActivityKind } from "@/lib/activity/core";
import { ACTIVITY_RANGES, activityQuery, type ActivityParams } from "@/lib/activity/filters";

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

  const go = (next: Partial<ActivityParams>) => {
    // Any filter change returns to page 1 unless a page is given.
    const qs = activityQuery({ ...params, q, page: 1, ...next });
    router.push(qs ? `${pathname}?${qs}` : pathname);
  };

  const totalPages = Math.max(1, Math.ceil(totals.events / pageSize));
  const exportQs = activityQuery({ ...params, page: 1 });
  const selectedUser = users.find((u) => u.id === params.user);
  const filtered = !!(params.user || params.kind || params.q);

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
        <Select value={params.range} onChange={(e) => go({ range: e.target.value as ActivityParams["range"] })} className="w-auto" aria-label="Time range">
          <Options options={ACTIVITY_RANGES.map((r) => ({ value: r.value, label: r.label }))} />
        </Select>
        {filtered && (
          <Button variant="ghost" onClick={() => { setQ(""); go({ user: "", kind: "", q: "" }); }}>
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
                      <TD className="whitespace-nowrap text-muted" title={fmtDateTime(u.lastSeen)}>{fmtRelative(u.lastSeen)}</TD>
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
                    <TD className="whitespace-nowrap text-muted" title={fmtRelative(r.createdAt)}>{fmtDateTime(r.createdAt)}</TD>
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
