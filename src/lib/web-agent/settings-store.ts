import "server-only";
import { execute, queryOne } from "@/lib/db";
import { type PolicyRole, type RoleRule, DEFAULT_POLICY, resolvePolicy, setStoredPolicy } from "./modes";

/**
 * Admin-editable IRIS settings (`IrisSetting`): the per-role access policy
 * (§9, overrides the IRIS_ACCESS_POLICY env fallback) and the "Full access"
 * switch (§4, default OFF). Read through a 30-second in-process cache;
 * `refreshIrisSettings()` is called at the start of every agent entry point
 * so a saved change applies within seconds. Reads FAIL OPEN to the env /
 * defaults — a missing table never locks anybody out.
 */

const TTL_MS = 30_000;
const g = globalThis as unknown as { __irisSettings?: { at: number; fullAccess: boolean; policySaved: boolean } };

async function readKey(key: string): Promise<string | null> {
  const row = await queryOne<{ valueJson: string }>("SELECT `valueJson` FROM `IrisSetting` WHERE `key` = ? LIMIT 1", [key]);
  return row ? String(row.valueJson) : null;
}

export async function refreshIrisSettings(force = false): Promise<void> {
  const c = g.__irisSettings;
  if (!force && c && Date.now() - c.at < TTL_MS) return;
  try {
    const policy = await readKey("access_policy");
    const full = await readKey("full_access");
    setStoredPolicy(policy);
    let fullAccess = false;
    try {
      fullAccess = JSON.parse(full ?? "false") === true;
    } catch {
      fullAccess = false;
    }
    g.__irisSettings = { at: Date.now(), fullAccess, policySaved: policy !== null };
  } catch {
    g.__irisSettings = { at: Date.now(), fullAccess: false, policySaved: false };
  }
}

/** Full access: auto-run SAFE actions typed in the app (never voice, MCP, missions or destructive ones). Default OFF. */
export function fullAccessOn(): boolean {
  return g.__irisSettings?.fullAccess === true;
}

export function policySaved(): boolean {
  return g.__irisSettings?.policySaved === true;
}

async function writeKey(key: string, value: unknown, by: string): Promise<void> {
  await execute(
    "INSERT INTO `IrisSetting` (`key`, `valueJson`, `updatedBy`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `valueJson` = VALUES(`valueJson`), `updatedBy` = VALUES(`updatedBy`)",
    [key, JSON.stringify(value), by],
  );
}

/** Save the policy (normalised through the same rules the server enforces). */
export async function savePolicy(input: Partial<Record<PolicyRole, Partial<RoleRule>>>, by: string): Promise<Record<PolicyRole, RoleRule>> {
  const normalised = resolvePolicy(JSON.stringify(input ?? {}));
  await writeKey("access_policy", normalised, by);
  await refreshIrisSettings(true);
  return normalised;
}

/** Remove the saved policy: the env / code defaults apply again. */
export async function resetPolicy(): Promise<void> {
  await execute("DELETE FROM `IrisSetting` WHERE `key` = 'access_policy'");
  await refreshIrisSettings(true);
}

export async function saveFullAccess(on: boolean, by: string): Promise<void> {
  await writeKey("full_access", on === true, by);
  await refreshIrisSettings(true);
}

export { DEFAULT_POLICY };
