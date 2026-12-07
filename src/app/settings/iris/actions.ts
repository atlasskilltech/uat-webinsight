"use server";

import { requireAdmin, isAuthError } from "@/lib/auth/guard";
import { savePolicy, resetPolicy, saveFullAccess } from "@/lib/web-agent/settings-store";
import type { PolicyRole, RoleRule } from "@/lib/web-agent/modes";

/**
 * ATLAS Agent Standard §9 / §4 — the IRIS access policy screen. Admin only;
 * the policy is normalised through the same rules the server enforces (an
 * invoice-only user can never get actions or raw table read).
 */
export async function saveIrisPolicy(policy: Partial<Record<PolicyRole, Partial<RoleRule>>>): Promise<{ ok: boolean; message: string; policy?: Record<PolicyRole, RoleRule> }> {
  try {
    const u = await requireAdmin();
    const saved = await savePolicy(policy, u.email);
    return { ok: true, message: "Saved. It applies to IRIS within a few seconds.", policy: saved };
  } catch (e) {
    return { ok: false, message: isAuthError(e) ? e.message : "Couldn't save — the settings table may be missing (run npm run db:init)." };
  }
}

export async function resetIrisPolicy(): Promise<{ ok: boolean; message: string }> {
  try {
    await requireAdmin();
    await resetPolicy();
    return { ok: true, message: "Reset — the IRIS_ACCESS_POLICY env / built-in defaults apply again." };
  } catch (e) {
    return { ok: false, message: isAuthError(e) ? e.message : "Couldn't reset." };
  }
}

export async function setIrisFullAccess(on: boolean): Promise<{ ok: boolean; message: string }> {
  try {
    const u = await requireAdmin();
    await saveFullAccess(on === true, u.email);
    return { ok: true, message: on ? "Full access is ON: safe actions typed in the app run without asking. Voice, MCP and destructive actions still ask." : "Full access is OFF: every change waits for confirmation." };
  } catch (e) {
    return { ok: false, message: isAuthError(e) ? e.message : "Couldn't save — the settings table may be missing (run npm run db:init)." };
  }
}
