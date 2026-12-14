import "server-only";
import type { FinanceCapability } from "@/lib/invoice/types";
import type { ToolOutput, NavigateDirective } from "./tools";
import type { WriteTool } from "./write-tools";

/**
 * IRIS WRITE tools for the Invoice Agent (finance). They call the SAME invoice
 * services the Invoice Agent pages call, behind the SAME finance-role check
 * (requireCapability / requireCapabilityForOrg — Finance Viewer … Finance
 * Admin), so IRIS can do exactly what the person could do on those pages, in
 * the organisations they belong to, and nothing more.
 *
 * Every tool takes an optional `organization` (id or name). Without it, the
 * person's active organisation is used (in the app: the one picked in the
 * organisation switcher; over the API: their first active membership).
 *
 * `destructive: true` (always asks, even with Full access): anything that
 * SENDS email outside the app, disconnects an inbox or removes a setting.
 *
 * Not offered on purpose (security): adding/removing finance members or
 * changing their roles, creating or (de)activating organisations, and
 * connecting a Gmail inbox (that needs the person's own Google sign-in).
 */

const NAV = {
  invoices: { path: "/invoices", label: "Invoice Agent" },
  accounts: { path: "/invoices/email-accounts", label: "Invoice inboxes" },
  settings: { path: "/invoices/settings", label: "Invoice settings" },
} satisfies Record<string, NavigateDirective>;

type Result = { ok: boolean; message: string };

function str(args: Record<string, unknown>, k: string): string | undefined {
  const v = args[k];
  return v === undefined || v === null || v === "" ? undefined : String(v).trim();
}

function fail(message: string): ToolOutput {
  return { data: { ok: false, message } };
}

function out(res: Result, nav: NavigateDirective, extra: Record<string, unknown> = {}): ToolOutput {
  return { data: { ok: res.ok, message: res.message, ...extra }, navigate: res.ok ? nav : undefined };
}

async function refresh(...paths: string[]): Promise<void> {
  try {
    const { revalidatePath } = await import("next/cache");
    for (const p of paths) revalidatePath(p);
  } catch {
    /* outside a request (tests / scripts) */
  }
}

interface FinanceCtx {
  organizationId: string;
  organizationName: string | null;
  actor: { id: string; email: string };
}

/**
 * The finance context for a change: the named organisation (strict — the
 * person must be an active member with the capability, never a fallback) or
 * the person's active organisation. Throws a plain Error with a clear message.
 */
async function financeCtx(cap: FinanceCapability, organization?: string): Promise<FinanceCtx> {
  const [{ requireCapability, requireCapabilityForOrg }, { listUserOrganizations }, { getCurrentUser }] = await Promise.all([
    import("@/lib/invoice/permissions"),
    import("@/lib/invoice/org"),
    import("@/lib/auth/session"),
  ]);
  if (organization) {
    const user = await getCurrentUser();
    if (!user) throw new Error("You must be signed in.");
    const orgs = await listUserOrganizations(user);
    const wanted = organization.toLowerCase();
    const match = orgs.find((o) => o.id === organization) ?? orgs.find((o) => o.name.toLowerCase() === wanted) ?? orgs.find((o) => o.name.toLowerCase().includes(wanted));
    if (!match) throw new Error(`You are not a member of an organisation called "${organization}". Yours: ${orgs.map((o) => o.name).join(", ") || "none"}.`);
    const ctx = await requireCapabilityForOrg(cap, match.id);
    return { organizationId: ctx.organizationId, organizationName: match.name, actor: { id: ctx.user.id, email: ctx.user.email } };
  }
  const ctx = await requireCapability(cap);
  return { organizationId: ctx.organizationId, organizationName: ctx.organization?.name ?? null, actor: { id: ctx.user.id, email: ctx.user.email } };
}

/** Run a finance change; auth / validation errors come back as ok:false with the reason. */
async function guarded(fn: () => Promise<ToolOutput>): Promise<ToolOutput> {
  try {
    return await fn();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "That didn't go through.");
  }
}

/** A connected inbox in this org, by id or Gmail address. */
async function inboxId(organizationId: string, account: string): Promise<string | null> {
  const { iQueryOne } = await import("@/lib/invoice/db");
  const row = await iQueryOne<{ id: string }>(
    "SELECT `id` FROM `gmail_integrations` WHERE `organization_id` = ? AND (`id` = ? OR LOWER(`email`) = LOWER(?)) LIMIT 1",
    [organizationId, account, account],
  );
  return row?.id ?? null;
}

const ORG_PROP = { type: "string", description: "Organisation id or name (default: the person's active organisation)." };
const ACCOUNT_PROP = { type: "string", description: "The inbox: its Gmail address (or id)." };
const obj = (required: string[], properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required,
  properties: { ...properties, organization: ORG_PROP },
});
const requiresScope = "invoices.read";

export function invoiceWriteTools(): WriteTool[] {
  return [
    // ── Forwarding queue ──
    {
      name: "approve_invoice_forward",
      title: "Approve and forward an invoice email",
      apiPath: "/invoices/forwards/approve",
      requiresScope,
      consequential: true,
      destructive: true,
      readback: (a) => `Approve invoice forward ${str(a, "forwardId") ?? "?"} and EMAIL it to the Finance destination.`,
      description: "Approve a pending / needs-review invoice forward: the original email is sent to the organisation's Finance destination. Get the forwardId from read_list_invoice_forwards.",
      inputSchema: obj(["forwardId"], { forwardId: { type: "string" } }),
      run: (a) =>
        guarded(async () => {
          const id = str(a, "forwardId");
          if (!id) return fail("forwardId is required.");
          const ctx = await financeCtx("email.send", str(a, "organization"));
          const { approveAndForward } = await import("@/lib/invoice/services/forwarding");
          const res = await approveAndForward(ctx.organizationId, ctx.actor, id);
          await refresh("/invoices");
          return out(res, NAV.invoices);
        }),
    },
    {
      name: "dismiss_invoice_forward",
      title: "Dismiss an invoice forward",
      apiPath: "/invoices/forwards/dismiss",
      requiresScope,
      consequential: true,
      readback: (a) => `Dismiss invoice forward ${str(a, "forwardId") ?? "?"} (it will not be sent).`,
      description: "Dismiss (reject) a pending / needs-review invoice forward so it is not sent to Finance.",
      inputSchema: obj(["forwardId"], { forwardId: { type: "string" } }),
      run: (a) =>
        guarded(async () => {
          const id = str(a, "forwardId");
          if (!id) return fail("forwardId is required.");
          const ctx = await financeCtx("gmail.manage", str(a, "organization"));
          const { rejectForward } = await import("@/lib/invoice/services/forwarding");
          await rejectForward(ctx.organizationId, ctx.actor, id);
          await refresh("/invoices");
          return out({ ok: true, message: "Dismissed." }, NAV.invoices);
        }),
    },
    {
      name: "forward_invoice_email",
      title: "Forward an invoice email to Finance",
      apiPath: "/invoices/emails/forward",
      requiresScope,
      consequential: true,
      destructive: true,
      readback: (a) => `EMAIL invoice email ${str(a, "emailMessageId") ?? "?"} to the Finance destination now.`,
      description: "Forward a detected invoice email (by emailMessageId) to the organisation's Finance destination now, even if it was not queued.",
      inputSchema: obj(["emailMessageId"], { emailMessageId: { type: "string" } }),
      run: (a) =>
        guarded(async () => {
          const id = str(a, "emailMessageId");
          if (!id) return fail("emailMessageId is required.");
          const ctx = await financeCtx("email.send", str(a, "organization"));
          const { forwardEmailById } = await import("@/lib/invoice/services/forwarding");
          const res = await forwardEmailById(ctx.organizationId, ctx.actor, id);
          await refresh("/invoices");
          return out(res, NAV.invoices);
        }),
    },

    // ── Inboxes ──
    {
      name: "sync_invoice_inbox",
      title: "Check an invoice inbox for new mail",
      apiPath: "/invoices/inboxes/sync",
      requiresScope,
      consequential: true,
      readback: (a) => `Check ${str(a, "account") ?? "the inbox"} for new invoice emails now.`,
      description: "Fetch new mail from a connected invoice inbox now and detect invoices (instead of waiting for the schedule).",
      inputSchema: obj(["account"], { account: ACCOUNT_PROP }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("gmail.manage", str(a, "organization"));
          const id = await inboxId(ctx.organizationId, str(a, "account") ?? "");
          if (!id) return fail(`No connected inbox "${str(a, "account") ?? ""}" in ${ctx.organizationName ?? "this organisation"}.`);
          const { syncGmailAccount } = await import("@/lib/invoice/services/gmail");
          const summary = await syncGmailAccount(ctx.organizationId, id, ctx.actor);
          await refresh("/invoices", "/invoices/email-accounts");
          return out({ ok: true, message: summary.message }, NAV.accounts, { summary });
        }),
    },
    {
      name: "rescan_invoice_inbox",
      title: "Re-scan an invoice inbox",
      apiPath: "/invoices/inboxes/rescan",
      requiresScope,
      consequential: true,
      readback: (a) => `Re-scan recent mail in ${str(a, "account") ?? "the inbox"} for invoices.`,
      description: "Re-evaluate recent mail in a connected inbox (picks up invoices that were skipped before).",
      inputSchema: obj(["account"], { account: ACCOUNT_PROP }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("gmail.manage", str(a, "organization"));
          const id = await inboxId(ctx.organizationId, str(a, "account") ?? "");
          if (!id) return fail(`No connected inbox "${str(a, "account") ?? ""}" in ${ctx.organizationName ?? "this organisation"}.`);
          const { rescanGmailAccount } = await import("@/lib/invoice/services/gmail");
          const summary = await rescanGmailAccount(ctx.organizationId, id, ctx.actor);
          await refresh("/invoices", "/invoices/email-accounts");
          return out({ ok: true, message: `Re-scanned recent mail. ${summary.message}` }, NAV.accounts, { summary });
        }),
    },
    {
      name: "set_invoice_auto_forward",
      title: "Turn auto-forward on/off for an inbox",
      apiPath: "/invoices/inboxes/auto-forward",
      requiresScope,
      consequential: true,
      readback: (a) => `Turn auto-forward ${a.enabled === true || String(a.enabled) === "true" ? "ON" : "OFF"} for ${str(a, "account") ?? "the inbox"}.`,
      description: "Turn automatic forwarding of detected invoices ON or OFF for one inbox (OFF = invoices wait for approval).",
      inputSchema: obj(["account", "enabled"], { account: ACCOUNT_PROP, enabled: { type: "boolean" } }),
      run: (a) =>
        guarded(async () => {
          const enabled = a.enabled === true || String(a.enabled) === "true";
          const ctx = await financeCtx("gmail.manage", str(a, "organization"));
          const id = await inboxId(ctx.organizationId, str(a, "account") ?? "");
          if (!id) return fail(`No connected inbox "${str(a, "account") ?? ""}" in ${ctx.organizationName ?? "this organisation"}.`);
          const { setAccountAutoForward } = await import("@/lib/invoice/services/gmail");
          await setAccountAutoForward(ctx.organizationId, id, enabled);
          await refresh("/invoices/email-accounts");
          return out({ ok: true, message: enabled ? "Auto-forward enabled." : "Auto-forward disabled." }, NAV.accounts);
        }),
    },
    {
      name: "disconnect_invoice_inbox",
      title: "Disconnect an invoice inbox",
      apiPath: "/invoices/inboxes/disconnect",
      requiresScope,
      consequential: true,
      destructive: true,
      readback: (a) => `DISCONNECT inbox ${str(a, "account") ?? "?"} (it stops being monitored; reconnecting needs a Google sign-in).`,
      description: "Disconnect a Gmail inbox from the Invoice Agent (stops monitoring; reconnecting needs the owner's Google sign-in).",
      inputSchema: obj(["account"], { account: ACCOUNT_PROP }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("gmail.manage", str(a, "organization"));
          const id = await inboxId(ctx.organizationId, str(a, "account") ?? "");
          if (!id) return fail(`No connected inbox "${str(a, "account") ?? ""}" in ${ctx.organizationName ?? "this organisation"}.`);
          const { disconnectGmail } = await import("@/lib/invoice/services/gmail");
          await disconnectGmail(ctx.organizationId, id, ctx.actor);
          await refresh("/invoices/email-accounts");
          return out({ ok: true, message: "Inbox disconnected." }, NAV.accounts);
        }),
    },

    // ── Forwarding settings ──
    {
      name: "set_invoice_finance_destination",
      title: "Set the Finance destination email",
      apiPath: "/invoices/settings/destination",
      requiresScope,
      consequential: true,
      readback: (a) => `Send detected invoices to ${str(a, "email") ?? "(no destination)"}.`,
      description: "Set (or clear, with an empty email) the Finance & Accounts address that detected invoices are forwarded to.",
      inputSchema: obj(["email"], { email: { type: "string", description: "Destination email; empty to clear" } }),
      run: (a) =>
        guarded(async () => {
          const email = str(a, "email") ?? null;
          if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("Enter a valid email.");
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { saveForwardingSettings, getForwardingSettings } = await import("@/lib/invoice/services/forwarding");
          const current = await getForwardingSettings(ctx.organizationId);
          await saveForwardingSettings(ctx.organizationId, ctx.actor, { financeDestination: email, minConfidence: current.minConfidence, enabled: current.enabled });
          await refresh("/invoices", "/invoices/settings");
          return out({ ok: true, message: email ? `Invoices will be sent to ${email}.` : "Destination cleared." }, NAV.settings);
        }),
    },
    {
      name: "add_invoice_cc_recipient",
      title: "Add a CC recipient",
      apiPath: "/invoices/settings/cc",
      requiresScope,
      consequential: true,
      readback: (a) => `CC ${str(a, "email") ?? "?"} on forwarded invoices.`,
      description: "Add an email address to CC on every forwarded invoice.",
      inputSchema: obj(["email"], { email: { type: "string" } }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { addCcRecipient } = await import("@/lib/invoice/services/forwarding");
          const res = await addCcRecipient(ctx.organizationId, str(a, "email") ?? "");
          if (res.ok) await refresh("/invoices/settings");
          return out(res, NAV.settings);
        }),
    },
    {
      name: "update_invoice_cc_recipient",
      title: "Change a CC recipient",
      apiPath: "/invoices/settings/cc/update",
      requiresScope,
      consequential: true,
      readback: (a) => `Change CC recipient ${str(a, "email") ?? "?"} to ${str(a, "newEmail") ?? "?"}.`,
      description: "Replace a CC recipient's address (give the current email, or its id, and the new email).",
      inputSchema: obj(["email", "newEmail"], { email: { type: "string", description: "Current address (or id)" }, newEmail: { type: "string" } }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { listCcRecipients, updateCcRecipient } = await import("@/lib/invoice/services/forwarding");
          const key = (str(a, "email") ?? "").toLowerCase();
          const hit = (await listCcRecipients(ctx.organizationId)).find((c) => c.id === str(a, "email") || c.email.toLowerCase() === key);
          if (!hit) return fail(`No CC recipient "${str(a, "email") ?? ""}".`);
          const res = await updateCcRecipient(ctx.organizationId, hit.id, str(a, "newEmail") ?? "");
          if (res.ok) await refresh("/invoices/settings");
          return out(res, NAV.settings);
        }),
    },
    {
      name: "remove_invoice_cc_recipient",
      title: "Remove a CC recipient",
      apiPath: "/invoices/settings/cc/remove",
      requiresScope,
      consequential: true,
      destructive: true,
      readback: (a) => `REMOVE CC recipient ${str(a, "email") ?? "?"}.`,
      description: "Stop CC-ing an address on forwarded invoices (give the email or its id).",
      inputSchema: obj(["email"], { email: { type: "string", description: "Address (or id)" } }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { listCcRecipients, removeCcRecipient } = await import("@/lib/invoice/services/forwarding");
          const key = (str(a, "email") ?? "").toLowerCase();
          const hit = (await listCcRecipients(ctx.organizationId)).find((c) => c.id === str(a, "email") || c.email.toLowerCase() === key);
          if (!hit) return fail(`No CC recipient "${str(a, "email") ?? ""}".`);
          const res = await removeCcRecipient(ctx.organizationId, hit.id);
          if (res.ok) await refresh("/invoices/settings");
          return out(res, NAV.settings);
        }),
    },
    {
      name: "add_invoice_sender_filter",
      title: "Allow or block a sender",
      apiPath: "/invoices/settings/senders",
      requiresScope,
      consequential: true,
      readback: (a) => `${str(a, "kind") === "block" ? "Block" : "Allow"} invoices from ${str(a, "pattern") ?? "?"}.`,
      description: "Add a sender rule: allow = only forward from these senders; block = never forward from them. Pattern is an email or @domain.",
      inputSchema: obj(["kind", "pattern"], { kind: { type: "string", enum: ["allow", "block"] }, pattern: { type: "string", description: "e.g. billing@vendor.com or @vendor.com" } }),
      run: (a) =>
        guarded(async () => {
          const kind = str(a, "kind") === "block" ? "block" : str(a, "kind") === "allow" ? "allow" : null;
          if (!kind) return fail("kind must be allow or block.");
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { addSenderFilter } = await import("@/lib/invoice/services/forwarding");
          const res = await addSenderFilter(ctx.organizationId, ctx.actor, kind, str(a, "pattern") ?? "");
          if (res.ok) await refresh("/invoices/settings");
          return out(res, NAV.settings);
        }),
    },
    {
      name: "remove_invoice_sender_filter",
      title: "Remove a sender rule",
      apiPath: "/invoices/settings/senders/remove",
      requiresScope,
      consequential: true,
      destructive: true,
      readback: (a) => `REMOVE the sender rule for ${str(a, "pattern") ?? "?"}.`,
      description: "Remove a sender allow/block rule (give its pattern or id).",
      inputSchema: obj(["pattern"], { pattern: { type: "string", description: "The rule's pattern (or id)" } }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { listSenderFilters, removeSenderFilter } = await import("@/lib/invoice/services/forwarding");
          const f = await listSenderFilters(ctx.organizationId);
          const key = (str(a, "pattern") ?? "").toLowerCase();
          const hit = [...f.allow, ...f.block].find((r) => r.id === str(a, "pattern") || r.pattern.toLowerCase() === key);
          if (!hit) return fail(`No sender rule "${str(a, "pattern") ?? ""}".`);
          const res = await removeSenderFilter(ctx.organizationId, ctx.actor, hit.id);
          if (res.ok) await refresh("/invoices/settings");
          return out(res, NAV.settings);
        }),
    },
    {
      name: "add_invoice_document_type",
      title: "Add a document type",
      apiPath: "/invoices/settings/document-types",
      requiresScope,
      consequential: true,
      readback: (a) => `Add the document type "${str(a, "label") ?? "?"}".`,
      description: "Add a custom document type (category) for routing finance documents.",
      inputSchema: obj(["label"], { label: { type: "string" } }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { addCategory } = await import("@/lib/invoice/services/routing");
          const res = await addCategory(ctx.organizationId, ctx.actor, { label: str(a, "label") ?? "" });
          if (res.ok) await refresh("/invoices/settings");
          return out(res, NAV.settings);
        }),
    },
    {
      name: "remove_invoice_document_type",
      title: "Remove a document type",
      apiPath: "/invoices/settings/document-types/remove",
      requiresScope,
      consequential: true,
      destructive: true,
      readback: (a) => `REMOVE the document type "${str(a, "label") ?? "?"}".`,
      description: "Remove a custom document type (give its label or id). Built-in types and types used by a rule cannot be removed.",
      inputSchema: obj(["label"], { label: { type: "string", description: "The type's label (or id)" } }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("settings.manage", str(a, "organization"));
          const { listCategories, deleteCategory } = await import("@/lib/invoice/services/routing");
          const key = (str(a, "label") ?? "").toLowerCase();
          const hit = (await listCategories(ctx.organizationId)).find((c) => c.organizationId && (c.id === str(a, "label") || c.label.toLowerCase() === key));
          if (!hit) return fail(`No custom document type "${str(a, "label") ?? ""}".`);
          const res = await deleteCategory(ctx.organizationId, ctx.actor, hit.id);
          if (res.ok) await refresh("/invoices/settings");
          return out(res, NAV.settings);
        }),
    },

    // ── Organisation profile ──
    {
      name: "update_invoice_organization",
      title: "Edit an organisation's company profile",
      apiPath: "/invoices/organizations/update",
      requiresScope,
      consequential: true,
      readback: (a) => `Update the company profile (${["name", "legalName", "gstin", "pan", "address", "baseCurrency"].filter((k) => k in a).join(", ") || "no changes"}).`,
      description: "Change an organisation's company / GST profile (name, legal name, GSTIN, PAN, address, base currency). Only the fields given change. Finance Admins.",
      inputSchema: obj([], {
        name: { type: "string" },
        legalName: { type: "string" },
        gstin: { type: "string", description: "15 characters" },
        pan: { type: "string", description: "10 characters" },
        address: { type: "string" },
        baseCurrency: { type: "string", enum: ["INR", "USD", "EUR", "GBP", "AED", "SGD"] },
      }),
      run: (a) =>
        guarded(async () => {
          const ctx = await financeCtx("org.manage", str(a, "organization"));
          const { iQueryOne } = await import("@/lib/invoice/db");
          const row = await iQueryOne<{ name: string; legal_name: string | null; gstin: string | null; pan: string | null; base_currency: string; address: unknown }>(
            "SELECT `name`,`legal_name`,`gstin`,`pan`,`base_currency`,`address` FROM `organizations` WHERE `id` = ?",
            [ctx.organizationId],
          );
          if (!row) return fail("Organisation not found.");
          let address: string | null = null;
          try {
            const parsed = typeof row.address === "string" ? JSON.parse(row.address) : row.address;
            address = parsed && typeof parsed === "object" && "text" in parsed ? String((parsed as { text?: string }).text ?? "") || null : null;
          } catch {
            address = null;
          }
          const pick = (k: string, cur: string | null) => (k in a ? (str(a, k) ?? null) : cur);
          const { updateOrganizationProfile } = await import("@/lib/invoice/services/org-admin");
          const res = await updateOrganizationProfile(ctx.organizationId, ctx.actor, {
            name: pick("name", row.name) ?? row.name,
            legalName: pick("legalName", row.legal_name),
            gstin: pick("gstin", row.gstin),
            pan: pick("pan", row.pan),
            address: pick("address", address),
            baseCurrency: pick("baseCurrency", row.base_currency) ?? row.base_currency,
          });
          if (res.ok) await refresh("/invoices", "/invoices/settings");
          return out(res, NAV.settings);
        }),
    },
  ];
}
