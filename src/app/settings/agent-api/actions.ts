"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin, isAuthError } from "@/lib/auth/guard";
import { generateKey, hashKey, keyLast4 } from "@/lib/agent-api/keys";
import { normaliseScopes, FULL_ACCESS_SCOPE, SCOPE_IDS } from "@/lib/agent-api/scopes";
import { createKey, revokeKey, setKeyScopes, getKey } from "@/lib/agent-api/repo";
import type { KeyFormState } from "./state";

// NOTE: this is a "use server" file, so it may export ONLY async functions.
// `KeyFormState` and `idleKeyState` live in ./state (a plain module); exporting
// a type or constant from here throws at runtime (Next error E352).

function parseExpiry(raw: string): { expiresAt: Date | null } | { error: string } {
  const s = raw.trim();
  if (!s) return { expiresAt: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + "T00:00:00Z"))) {
    return { error: "Expiry must be a date (YYYY-MM-DD)." };
  }
  // End of the chosen day (UTC) so the key is valid through that date.
  const expiresAt = new Date(s + "T23:59:59.999Z");
  if (expiresAt.getTime() <= Date.now()) return { error: "Expiry must be in the future." };
  return { expiresAt };
}

export async function createKeyAction(_prev: KeyFormState, formData: FormData): Promise<KeyFormState> {
  let admin;
  try {
    admin = await requireAdmin();
  } catch (e) {
    return { status: "error", message: isAuthError(e) ? e.message : "Admin access is required." };
  }

  const name = String(formData.get("name") ?? "").trim();
  if (name.length < 2) return { status: "error", message: "Give the key a name (at least 2 characters)." };
  if (name.length > 120) return { status: "error", message: "The name is too long." };

  const scopes = normaliseScopes(formData.getAll("scopes").map((s) => String(s)));
  if (!scopes.length) return { status: "error", message: "Choose at least one thing this key can read." };

  const requireUser = true; // always required: the agent API refuses calls that name no user
  const allowedIps = String(formData.get("allowedIps") ?? "").trim() || null;

  const expiry = parseExpiry(String(formData.get("expiresAt") ?? ""));
  if ("error" in expiry) return { status: "error", message: expiry.error };

  const key = generateKey();
  try {
    await createKey({
      name,
      keyHash: hashKey(key),
      keyLast4: keyLast4(key),
      scopes,
      requireUser,
      allowedIps,
      expiresAt: expiry.expiresAt,
      createdBy: admin.email,
    });
  } catch {
    return { status: "error", message: "Could not create the key. Please try again." };
  }

  revalidatePath("/settings/agent-api");
  return {
    status: "success",
    message: "Key created. Copy it now — it is shown only once.",
    newKey: key,
    newKeyName: name,
  };
}

export async function revokeKeyAction(_prev: KeyFormState, formData: FormData): Promise<KeyFormState> {
  let admin;
  try {
    admin = await requireAdmin();
  } catch (e) {
    return { status: "error", message: isAuthError(e) ? e.message : "Admin access is required." };
  }
  const id = String(formData.get("id") ?? "");
  if (!id) return { status: "error", message: "No key specified." };
  const ok = await revokeKey(id, admin.email);
  revalidatePath("/settings/agent-api");
  return ok
    ? { status: "success", message: "Key revoked. IntelligenceOS can no longer use it." }
    : { status: "error", message: "That key was already revoked or does not exist." };
}

export async function updateScopesAction(_prev: KeyFormState, formData: FormData): Promise<KeyFormState> {
  try {
    await requireAdmin();
  } catch (e) {
    return { status: "error", message: isAuthError(e) ? e.message : "Admin access is required." };
  }
  const id = String(formData.get("id") ?? "");
  if (!id) return { status: "error", message: "No key specified." };
  const scopes = normaliseScopes(formData.getAll("scopes").map((s) => String(s)));
  if (!scopes.length) return { status: "error", message: "A key must allow at least one area." };
  const ok = await setKeyScopes(id, scopes);
  revalidatePath("/settings/agent-api");
  return ok
    ? { status: "success", message: "Access updated. Re-check access in IntelligenceOS to refresh it." }
    : { status: "error", message: "Could not update that key (it may be revoked)." };
}

/**
 * Turn Full access (the `actions.write` scope) on or off for an EXISTING key.
 * Only the key's permissions change: the key string, its hash, name, expiry
 * and IP rules stay exactly as they are, so IntelligenceOS keeps working with
 * the key it already has. The read areas are left untouched.
 */
export async function setKeyFullAccessAction(_prev: KeyFormState, formData: FormData): Promise<KeyFormState> {
  try {
    await requireAdmin();
  } catch (e) {
    return { status: "error", message: isAuthError(e) ? e.message : "Admin access is required." };
  }
  const id = String(formData.get("id") ?? "");
  const on = String(formData.get("on") ?? "") === "1";
  if (!id) return { status: "error", message: "No key specified." };
  let key;
  try {
    key = await getKey(id);
  } catch {
    return { status: "error", message: "Could not load that key. Please try again." };
  }
  if (!key || key.revoked) return { status: "error", message: "That key was revoked or does not exist." };
  const reads = normaliseScopes(key.scopes).filter((s) => SCOPE_IDS.includes(s));
  if (!reads.length) return { status: "error", message: "This key has no read areas; create a new key instead." };
  const ok = await setKeyScopes(id, on ? [...reads, FULL_ACCESS_SCOPE] : reads).catch(() => false);
  revalidatePath("/settings/agent-api");
  return ok
    ? {
        status: "success",
        message: on
          ? "Full access is ON for this key (same key — nothing to change in IntelligenceOS). Re-check access in IntelligenceOS to load the new actions."
          : "This key is read-only again. Re-check access in IntelligenceOS to refresh it.",
      }
    : { status: "error", message: "Could not update that key (it may be revoked)." };
}
