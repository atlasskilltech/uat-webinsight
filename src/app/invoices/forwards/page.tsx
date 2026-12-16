import type { Metadata } from "next";
import Link from "next/link";
import { History, Check, Search, ChevronLeft, ChevronRight, Mail, Database } from "lucide-react";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Select, Label } from "@/components/ui/form";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { getInvoiceContext } from "@/lib/invoice/org";
import { getInvoiceDbStatus } from "@/lib/invoice/status";
import { listGmailAccounts } from "@/lib/invoice/services/gmail";
import { searchForwardHistory, listForwardDestinations } from "@/lib/invoice/services/forwarding";
import { fmtDateTimeIST, istDayToUtc } from "@/lib/invoice/format";
import { getDbClockOffsetMs, dbClockToIso } from "@/lib/invoice/db";
import { NotReady } from "../not-ready";

export const metadata: Metadata = { title: "Forward History" };
export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

const STATUS_OPTIONS = [
  { value: "all", label: "All statuses" },
  { value: "forwarded", label: "Forwarded" },
  { value: "in_progress", label: "In progress (queued / sending)" },
  { value: "failed", label: "Failed" },
  { value: "skipped", label: "Skipped" },
];

const TONE: Record<string, "neutral" | "warning" | "success" | "danger" | "info"> = {
  approved: "info",
  sending: "info",
  forwarded: "success",
  failed: "danger",
  skipped: "neutral",
};

const STATUS_LABEL: Record<string, string> = {
  approved: "queued to send",
  sending: "sending…",
};

type SP = {
  q?: string;
  status?: string;
  account?: string;
  destination?: string;
  from?: string;
  to?: string;
  page?: string;
};

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar day in India time, as YYYY-MM-DD. */
function istToday(offsetDays = 0): string {
  const ms = Date.now() + 330 * 60 * 1000 - offsetDays * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export default async function ForwardHistoryPage({ searchParams }: { searchParams: Promise<SP> }) {
  const dbStatus = await getInvoiceDbStatus();
  if (!dbStatus.migrated) {
    return (
      <div>
        <PageHeader title="Forward History" />
        <EmptyState icon={Database} title="Invoice database not initialized" description="A server admin needs to run the invoice migrations first." />
      </div>
    );
  }

  const ctx = await getInvoiceContext();
  if (!ctx?.organizationId) return <NotReady title="Forward History" canSetup={ctx?.canSetup} />;
  const org = ctx.organizationId;

  const sp = await searchParams;
  const filters = {
    q: str(sp.q).slice(0, 200),
    status: STATUS_OPTIONS.some((o) => o.value === str(sp.status)) ? str(sp.status) : "all",
    account: str(sp.account),
    destination: str(sp.destination),
    from: DAY_RE.test(str(sp.from)) ? str(sp.from) : "",
    to: DAY_RE.test(str(sp.to)) ? str(sp.to) : "",
  };
  const requestedPage = Math.max(parseInt(str(sp.page) || "1", 10) || 1, 1);

  const [accounts, destinations, result, clockOffset] = await Promise.all([
    listGmailAccounts(org),
    listForwardDestinations(org),
    searchForwardHistory(org, {
      q: filters.q || undefined,
      status: filters.status,
      accountId: filters.account || undefined,
      destination: filters.destination || undefined,
      from: istDayToUtc(filters.from),
      to: istDayToUtc(filters.to, true),
      page: requestedPage,
      pageSize: PAGE_SIZE,
    }),
    getDbClockOffsetMs(),
  ]);

  const { rows, total, page } = result;
  const totalPages = Math.max(Math.ceil(total / PAGE_SIZE), 1);
  const firstShown = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const lastShown = Math.min(page * PAGE_SIZE, total);
  const hasFilters = Boolean(
    filters.q || filters.status !== "all" || filters.account || filters.destination || filters.from || filters.to,
  );

  /** Build a URL for this page keeping the current filters, with overrides. */
  const href = (over: Partial<Record<keyof SP, string>>) => {
    const p = new URLSearchParams();
    const merged: Record<string, string> = { ...filters, page: String(page), ...over };
    for (const [k, v] of Object.entries(merged)) {
      if (!v || (k === "status" && v === "all") || (k === "page" && v === "1")) continue;
      p.set(k, v);
    }
    const qs = p.toString();
    return `/invoices/forwards${qs ? `?${qs}` : ""}`;
  };

  const presets = [
    { label: "Today", from: istToday(), to: istToday() },
    { label: "Last 7 days", from: istToday(6), to: istToday() },
    { label: "Last 30 days", from: istToday(29), to: istToday() },
  ];

  return (
    <div>
      <PageHeader
        title="Forward History"
        description={`Every email the Invoice Agent has forwarded for ${ctx.organization?.name ?? "your organization"}: which mailbox it was forwarded from, who originally sent it, where it went, and exactly when. Times are shown in India Standard Time (IST, Asia/Kolkata, UTC+05:30).`}
        icon={<History className="mt-1 h-5 w-5 text-muted" />}
        actions={
          <Link href="/invoices">
            <Button variant="secondary" size="sm">Back to Invoice Agent</Button>
          </Link>
        }
      />

      <Card className="mb-4">
        <CardContent>
          <form method="get" action="/invoices/forwards" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
            <div className="sm:col-span-2">
              <Label htmlFor="fh-q">Search</Label>
              <Input id="fh-q" name="q" defaultValue={filters.q} placeholder="Subject, sender or destination email" />
            </div>
            <div>
              <Label htmlFor="fh-account">Forwarded from (mailbox)</Label>
              <Select id="fh-account" name="account" defaultValue={filters.account}>
                <option value="">All mailboxes</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.email}</option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="fh-destination">Forwarded to</Label>
              <Select id="fh-destination" name="destination" defaultValue={filters.destination}>
                <option value="">All destinations</option>
                {destinations.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </Select>
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="fh-status">Status</Label>
              <Select id="fh-status" name="status" defaultValue={filters.status}>
                {STATUS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="fh-from">From date</Label>
              <Input id="fh-from" type="date" name="from" defaultValue={filters.from} max={istToday()} />
            </div>
            <div>
              <Label htmlFor="fh-to">To date</Label>
              <Input id="fh-to" type="date" name="to" defaultValue={filters.to} max={istToday()} />
            </div>
            <div className="flex flex-wrap items-end gap-2 sm:col-span-2 lg:col-span-4">
              <Button type="submit" size="md"><Search className="h-4 w-4" /> Apply filters</Button>
              {hasFilters && (
                <Link href="/invoices/forwards"><Button type="button" variant="ghost">Clear</Button></Link>
              )}
              <span className="ml-auto flex flex-wrap items-center gap-1.5 text-xs text-muted">
                Quick range:
                {presets.map((p) => {
                  const active = filters.from === p.from && filters.to === p.to;
                  return (
                    <Link
                      key={p.label}
                      href={href({ from: p.from, to: p.to, page: "1" })}
                      className={`rounded-full border px-2.5 py-1 transition-colors ${active ? "border-accent bg-accent-soft text-accent-soft-foreground" : "border-border hover:bg-surface-hover"}`}
                    >
                      {p.label}
                    </Link>
                  );
                })}
              </span>
            </div>
          </form>
        </CardContent>
      </Card>

      <p className="mb-2 text-sm text-muted">
        {total === 0
          ? "No forwards match."
          : `Showing ${firstShown}–${lastShown} of ${total} forward${total === 1 ? "" : "s"}${hasFilters ? " (filtered)" : ""}.`}
      </p>

      {rows.length === 0 ? (
        <EmptyState
          icon={Mail}
          title={hasFilters ? "No forwards match these filters" : "No forwards yet"}
          description={
            hasFilters
              ? "Try widening the date range or clearing a filter."
              : "When the agent forwards an email, it will be listed here with the mailbox, sender, destination and time."
          }
        />
      ) : (
        <Card>
          <Table>
            <THead>
              <TR className="hover:bg-transparent">
                <TH>Date &amp; time</TH>
                <TH>Subject</TH>
                <TH>Forwarded from</TH>
                <TH>Original sender</TH>
                <TH>Forwarded to</TH>
                <TH>Status</TH>
              </TR>
            </THead>
            <TBody>
              {rows.map((f) => {
                const sent = f.status === "forwarded" && f.forwarded_at;
                const when = fmtDateTimeIST(dbClockToIso(sent ? f.forwarded_at : f.created_at, clockOffset));
                return (
                  <TR key={f.id}>
                    <TD className="whitespace-nowrap align-top">
                      {when ? (
                        <>
                          <p className="text-sm font-medium">{when.date}</p>
                          <p className="text-xs text-muted">{when.time}</p>
                          {!sent && <p className="text-xs text-muted-2">time queued (not sent)</p>}
                        </>
                      ) : (
                        "—"
                      )}
                    </TD>
                    <TD className="max-w-xs align-top">
                      <p className="truncate text-sm" title={f.subject ?? ""}>{f.subject || "(no subject)"}</p>
                      <p className="text-xs text-muted-2">{f.approved_by ? "Approved manually" : "Auto-forwarded"}</p>
                    </TD>
                    <TD className="max-w-[14rem] align-top">
                      {f.account_display_name && <p className="truncate text-sm">{f.account_display_name}</p>}
                      <p className="truncate text-xs text-muted" title={f.account_email ?? ""}>{f.account_email ?? "(mailbox removed)"}</p>
                    </TD>
                    <TD className="max-w-[14rem] align-top">
                      <p className="truncate text-xs text-muted" title={f.from_address ?? ""}>{f.from_address || "—"}</p>
                    </TD>
                    <TD className="max-w-[14rem] align-top">
                      <p className="truncate text-xs text-muted" title={f.destination}>{f.destination}</p>
                    </TD>
                    <TD className="align-top">
                      <Badge tone={TONE[f.status] ?? "neutral"}>
                        {f.status === "forwarded" ? <Check className="h-3 w-3" /> : null}
                        {STATUS_LABEL[f.status] ?? f.status}
                      </Badge>
                      {f.last_error && (
                        <p className="mt-1 max-w-[16rem] text-xs text-danger" title={f.last_error}>
                          {f.last_error.length > 140 ? `${f.last_error.slice(0, 140)}…` : f.last_error}
                        </p>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </Card>
      )}

      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between gap-2 text-sm">
          {page > 1 ? (
            <Link href={href({ page: String(page - 1) })}>
              <Button variant="secondary" size="sm"><ChevronLeft className="h-4 w-4" /> Newer</Button>
            </Link>
          ) : (
            <span />
          )}
          <span className="text-muted">Page {page} of {totalPages}</span>
          {page < totalPages ? (
            <Link href={href({ page: String(page + 1) })}>
              <Button variant="secondary" size="sm">Older <ChevronRight className="h-4 w-4" /></Button>
            </Link>
          ) : (
            <span />
          )}
        </div>
      )}
    </div>
  );
}
