/* eslint-disable @typescript-eslint/no-unused-vars -- mock signatures name their params */
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * IRIS Invoice Agent write tools (src/lib/web-agent/invoice-write-tools.ts):
 * they call the invoice services behind the invoice finance-role checks, pick
 * the organisation strictly by membership, resolve inboxes / CC recipients /
 * sender rules by their human names, and report refusals instead of throwing.
 */

const ME = { id: "u1", email: "fin@x.com", name: "Fin", role: "user", status: "active", accessScope: "full" };
const ORGS = [
  { id: "o1", name: "Atlas University", role: "FINANCE_ADMIN", status: "active" },
  { id: "o2", name: "ISDI", role: "FINANCE_VIEWER", status: "active" },
];
class AuthError extends Error {}

const perms = {
  requireCapability: vi.fn(async (_cap: string) => ({ organizationId: "o1", organization: { name: "Atlas University" }, user: ME })),
  requireCapabilityForOrg: vi.fn(async (cap: string, orgId: string) => {
    const org = ORGS.find((o) => o.id === orgId)!;
    if (org.role !== "FINANCE_ADMIN") throw new AuthError(`Your finance role lacks permission for: ${cap}.`);
    return { organizationId: orgId, user: ME };
  }),
};
const forwarding = {
  approveAndForward: vi.fn(async () => ({ ok: true, message: "Forwarded." })),
  rejectForward: vi.fn(async () => {}),
  forwardEmailById: vi.fn(async () => ({ ok: true, message: "Forwarded." })),
  getForwardingSettings: vi.fn(async () => ({ financeDestination: "old@x.com", minConfidence: 80, enabled: true })),
  saveForwardingSettings: vi.fn(async () => {}),
  listCcRecipients: vi.fn(async () => [{ id: "c1", email: "boss@x.com" }]),
  addCcRecipient: vi.fn(async () => ({ ok: true, message: "Added." })),
  updateCcRecipient: vi.fn(async () => ({ ok: true, message: "Updated." })),
  removeCcRecipient: vi.fn(async () => ({ ok: true, message: "Removed." })),
  listSenderFilters: vi.fn(async () => ({ allow: [], block: [{ id: "s1", kind: "block", pattern: "@spam.com" }] })),
  addSenderFilter: vi.fn(async () => ({ ok: true, message: "Added." })),
  removeSenderFilter: vi.fn(async () => ({ ok: true, message: "Removed." })),
};
const gmail = {
  syncGmailAccount: vi.fn(async () => ({ scanned: 3, newMessages: 1, invoicesCreated: 1, duplicates: 0, errors: 0, message: "1 new invoice." })),
  rescanGmailAccount: vi.fn(async () => ({ message: "ok" })),
  setAccountAutoForward: vi.fn(async () => {}),
  disconnectGmail: vi.fn(async () => {}),
};

vi.mock("@/lib/invoice/permissions", () => perms);
vi.mock("@/lib/invoice/org", () => ({ listUserOrganizations: vi.fn(async () => ORGS) }));
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: vi.fn(async () => ME) }));
vi.mock("@/lib/invoice/services/forwarding", () => forwarding);
vi.mock("@/lib/invoice/services/gmail", () => gmail);
vi.mock("@/lib/invoice/services/routing", () => ({ listCategories: vi.fn(async () => []), addCategory: vi.fn(), deleteCategory: vi.fn() }));
vi.mock("@/lib/invoice/services/org-admin", () => ({ updateOrganizationProfile: vi.fn() }));
vi.mock("@/lib/invoice/db", () => ({
  iQueryOne: vi.fn(async (sql: string, params: unknown[]) =>
    sql.includes("gmail_integrations") && params[0] === "o1" && (params[1] === "g1" || String(params[2]).toLowerCase() === "invoices@atlas.edu") ? { id: "g1" } : null,
  ),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const { invoiceWriteTools } = await import("@/lib/web-agent/invoice-write-tools");
const tool = (name: string) => invoiceWriteTools().find((t) => t.name === name)!;

beforeEach(() => vi.clearAllMocks());

describe("invoice write tools", () => {
  it("every tool needs invoices.read on an API key and takes an optional organization", () => {
    for (const t of invoiceWriteTools()) {
      expect(t.requiresScope, t.name).toBe("invoices.read");
      expect((t.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("organization");
    }
  });

  it("approve_invoice_forward sends through the service in the active org", async () => {
    const out = await tool("approve_invoice_forward").run({ forwardId: "F1" });
    expect(perms.requireCapability).toHaveBeenCalledWith("email.send");
    expect(forwarding.approveAndForward).toHaveBeenCalledWith("o1", { id: "u1", email: "fin@x.com" }, "F1");
    expect(out.data).toMatchObject({ ok: true });
  });

  it("an organisation by name is checked strictly; a finance-role refusal comes back as ok:false", async () => {
    const out = await tool("dismiss_invoice_forward").run({ forwardId: "F1", organization: "isdi" });
    expect(perms.requireCapabilityForOrg).toHaveBeenCalledWith("gmail.manage", "o2");
    expect(out.data).toMatchObject({ ok: false, message: expect.stringContaining("lacks permission") });
    expect(forwarding.rejectForward).not.toHaveBeenCalled();
  });

  it("an organisation the person is not in is refused", async () => {
    const out = await tool("dismiss_invoice_forward").run({ forwardId: "F1", organization: "Other Co" });
    expect(out.data).toMatchObject({ ok: false });
    expect(perms.requireCapabilityForOrg).not.toHaveBeenCalled();
  });

  it("inboxes are found by Gmail address", async () => {
    await tool("sync_invoice_inbox").run({ account: "Invoices@atlas.edu" });
    expect(gmail.syncGmailAccount).toHaveBeenCalledWith("o1", "g1", expect.anything());
    const missing = await tool("set_invoice_auto_forward").run({ account: "nobody@x.com", enabled: true });
    expect(missing.data).toMatchObject({ ok: false });
    expect(gmail.setAccountAutoForward).not.toHaveBeenCalled();
  });

  it("set_invoice_auto_forward passes the boolean", async () => {
    await tool("set_invoice_auto_forward").run({ account: "g1", enabled: "false" });
    expect(gmail.setAccountAutoForward).toHaveBeenCalledWith("o1", "g1", false);
  });

  it("changing the destination keeps the other forwarding settings", async () => {
    await tool("set_invoice_finance_destination").run({ email: "ap@atlas.edu" });
    expect(forwarding.saveForwardingSettings).toHaveBeenCalledWith("o1", expect.anything(), { financeDestination: "ap@atlas.edu", minConfidence: 80, enabled: true });
    expect((await tool("set_invoice_finance_destination").run({ email: "not-an-email" })).data).toMatchObject({ ok: false });
  });

  it("CC recipients and sender rules are found by address / pattern", async () => {
    await tool("remove_invoice_cc_recipient").run({ email: "BOSS@x.com" });
    expect(forwarding.removeCcRecipient).toHaveBeenCalledWith("o1", "c1");
    await tool("update_invoice_cc_recipient").run({ email: "boss@x.com", newEmail: "cfo@x.com" });
    expect(forwarding.updateCcRecipient).toHaveBeenCalledWith("o1", "c1", "cfo@x.com");
    await tool("remove_invoice_sender_filter").run({ pattern: "@spam.com" });
    expect(forwarding.removeSenderFilter).toHaveBeenCalledWith("o1", expect.anything(), "s1");
    expect((await tool("remove_invoice_sender_filter").run({ pattern: "@nope.com" })).data).toMatchObject({ ok: false });
  });

  it("add_invoice_sender_filter validates the kind", async () => {
    expect((await tool("add_invoice_sender_filter").run({ kind: "maybe", pattern: "@a.com" })).data).toMatchObject({ ok: false });
    await tool("add_invoice_sender_filter").run({ kind: "block", pattern: "@a.com" });
    expect(forwarding.addSenderFilter).toHaveBeenCalledWith("o1", expect.anything(), "block", "@a.com");
  });

  it("never offers finance-team or organisation lifecycle changes", () => {
    for (const t of invoiceWriteTools()) expect(t.name).not.toMatch(/member|role|create_invoice_org|activate|^connect_/);
  });
});
