/**
 * ATLAS Agent Standard §1 — the two agent modes, plus the per-role access
 * policy (§9). Plain module (no "server-only"): the widget shows the same
 * switch rules the server enforces. The SERVER is the authority — a client
 * that sends `mode: "agent"` for a read-only role still gets Chat behaviour.
 *
 *   chat  — read-only: answers, reports, explanations. No proposals, no writes.
 *   agent — may prepare changes; every change waits for an explicit confirm.
 */
export type AgentMode = "chat" | "agent";
export const AGENT_MODES: readonly AgentMode[] = ["chat", "agent"];
export const DEFAULT_MODE: AgentMode = "agent";

export function normalizeMode(v: unknown): AgentMode {
  return v === "chat" ? "chat" : v === "agent" ? "agent" : DEFAULT_MODE;
}

/** Who the policy talks about: admins, full-access staff, invoice-only users. */
export type PolicyRole = "admin" | "user" | "invoice_only";

export interface PolicyUser {
  role: "admin" | "user";
  accessScope: "full" | "invoice_only";
}

export function policyRole(u: PolicyUser): PolicyRole {
  if (u.accessScope === "invoice_only") return "invoice_only";
  return u.role === "admin" ? "admin" : "user";
}

export interface RoleRule {
  /** May use IRIS at all. */
  enabled: boolean;
  /** Questions per user per UTC day; 0 = no limit. */
  dailyQuestions: number;
  /** May switch to Agent mode and prepare changes. */
  actions: boolean;
  /** May use the raw read-only database tool (iris_database). */
  databaseRead: boolean;
}

export const DEFAULT_POLICY: Readonly<Record<PolicyRole, RoleRule>> = Object.freeze({
  admin: { enabled: true, dailyQuestions: 0, actions: true, databaseRead: true },
  user: { enabled: true, dailyQuestions: 300, actions: true, databaseRead: false },
  invoice_only: { enabled: true, dailyQuestions: 150, actions: false, databaseRead: false },
});

function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}
function nonNegInt(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : d;
}

/**
 * The admin-saved policy JSON (IrisSetting `access_policy`), set by the
 * server-only policy store after a DB read. When null, IRIS_ACCESS_POLICY (env)
 * is the fallback. Kept here (not in the store) so this module stays plain.
 */
const g = globalThis as unknown as { __irisStoredPolicy?: string | null };
export function setStoredPolicy(json: string | null): void {
  g.__irisStoredPolicy = json;
}
export function storedPolicy(): string | null {
  return g.__irisStoredPolicy ?? null;
}

/**
 * The effective policy: code defaults, overridden per role by the admin-saved
 * policy (Settings → IRIS agent) or else the optional IRIS_ACCESS_POLICY env
 * JSON, e.g. {"user":{"databaseRead":true,"dailyQuestions":500}}.
 * Two rules can never be widened: invoice-only users have no write actions and
 * no raw table read (their data is org-scoped through the read_* tools only).
 */
export function resolvePolicy(raw: string | null | undefined = storedPolicy() ?? (typeof process !== "undefined" ? process.env?.IRIS_ACCESS_POLICY : undefined)): Record<PolicyRole, RoleRule> {
  let over: Record<string, Record<string, unknown>> = {};
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") over = parsed as Record<string, Record<string, unknown>>;
  } catch {
    over = {};
  }
  const out = {} as Record<PolicyRole, RoleRule>;
  for (const role of Object.keys(DEFAULT_POLICY) as PolicyRole[]) {
    const d = DEFAULT_POLICY[role];
    const o = over[role] && typeof over[role] === "object" ? over[role] : {};
    out[role] = {
      enabled: bool(o.enabled, d.enabled),
      dailyQuestions: nonNegInt(o.dailyQuestions, d.dailyQuestions),
      actions: bool(o.actions, d.actions),
      databaseRead: bool(o.databaseRead, d.databaseRead),
    };
  }
  out.invoice_only.actions = false;
  out.invoice_only.databaseRead = false;
  out.admin.enabled = true; // an admin can always reach the agent that administers the policy
  return out;
}

export function ruleFor(u: PolicyUser, policy = resolvePolicy()): RoleRule {
  return policy[policyRole(u)];
}

/** May this user use Agent mode at all? (full access + policy actions on). */
export function canUseAgentMode(u: PolicyUser, policy = resolvePolicy()): boolean {
  return u.accessScope === "full" && ruleFor(u, policy).actions;
}

/** The mode the server actually runs: Agent only when requested AND allowed. */
export function effectiveMode(requested: unknown, u: PolicyUser, policy = resolvePolicy()): AgentMode {
  return normalizeMode(requested) === "agent" && canUseAgentMode(u, policy) ? "agent" : "chat";
}
