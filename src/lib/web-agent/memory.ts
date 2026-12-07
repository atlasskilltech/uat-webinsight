import "server-only";
import { execute, query, queryOne } from "@/lib/db";
import { createId } from "@/lib/id";
import { type MemoryItem, type MemoryScope, foldMemory, memoryRefusal, ORG_RULES_MAX, PERSONAL_MAX } from "./memory-core";

/**
 * IRIS memory store (`IrisMemory`): taught org rules (scope 'org') and
 * per-user personal memory (scope 'me'). Re-teaching the same rule replaces it.
 * Reads FAIL OPEN to empty (a missing table never breaks the agent).
 */

interface Row {
  id: string;
  scope: string;
  ownerEmail: string | null;
  text: string;
  createdBy: string;
  createdAt: Date | string;
}

const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const toItem = (r: Row): MemoryItem => ({ id: r.id, scope: r.scope === "org" ? "org" : "me", text: r.text, createdBy: r.createdBy, createdAt: iso(r.createdAt) });

export async function listMemory(userEmail: string): Promise<{ org: MemoryItem[]; personal: MemoryItem[] }> {
  try {
    const org = await query<Row>("SELECT * FROM `IrisMemory` WHERE `scope` = 'org' ORDER BY `createdAt` ASC LIMIT ?", [ORG_RULES_MAX]);
    const personal = await query<Row>("SELECT * FROM `IrisMemory` WHERE `scope` = 'me' AND LOWER(`ownerEmail`) = LOWER(?) ORDER BY `createdAt` ASC LIMIT ?", [userEmail, PERSONAL_MAX]);
    return { org: org.map(toItem), personal: personal.map(toItem) };
  } catch {
    return { org: [], personal: [] };
  }
}

export async function rememberItem(input: { scope: MemoryScope; text: string; userEmail: string; isAdmin: boolean }): Promise<{ ok: boolean; message: string; id?: string }> {
  const scope: MemoryScope = input.scope === "org" ? "org" : "me";
  if (scope === "org" && !input.isAdmin) return { ok: false, message: "Only an admin can teach IRIS a rule for everyone. I can remember it for you instead (scope me)." };
  const text = String(input.text ?? "").trim().replace(/\s+/g, " ");
  const refusal = memoryRefusal(text, scope);
  if (refusal) return { ok: false, message: refusal };
  const key = foldMemory(text);
  const owner = scope === "org" ? null : input.userEmail.toLowerCase();
  const existing = await queryOne<{ id: string }>(
    "SELECT `id` FROM `IrisMemory` WHERE `scope` = ? AND `foldKey` = ? AND " + (owner ? "LOWER(`ownerEmail`) = ?" : "`ownerEmail` IS NULL") + " LIMIT 1",
    owner ? [scope, key, owner] : [scope, key],
  );
  if (existing) {
    await execute("UPDATE `IrisMemory` SET `text` = ?, `createdBy` = ?, `createdAt` = NOW(3) WHERE `id` = ?", [text, input.userEmail, existing.id]);
    return { ok: true, message: "Updated what I remember.", id: existing.id };
  }
  const count = await queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM `IrisMemory` WHERE `scope` = ? AND " + (owner ? "LOWER(`ownerEmail`) = ?" : "`ownerEmail` IS NULL"),
    owner ? [scope, owner] : [scope],
  );
  const max = scope === "org" ? ORG_RULES_MAX : PERSONAL_MAX;
  if (Number(count?.n ?? 0) >= max) return { ok: false, message: `Memory is full (${max} items). Forget something first.` };
  const id = createId();
  await execute("INSERT INTO `IrisMemory` (`id`, `scope`, `ownerEmail`, `text`, `foldKey`, `createdBy`) VALUES (?, ?, ?, ?, ?, ?)", [id, scope, owner, text, key, input.userEmail]);
  return { ok: true, message: scope === "org" ? "Got it — I'll follow that rule for everyone." : "Got it — I'll remember that for you.", id };
}

/** Forget an item: your own personal memory, or (admin) an org rule. */
export async function forgetItem(input: { id: string; userEmail: string; isAdmin: boolean }): Promise<{ ok: boolean; message: string }> {
  const id = String(input.id ?? "").trim();
  if (!id) return { ok: false, message: "Which item? Give its id." };
  const res = await execute(
    "DELETE FROM `IrisMemory` WHERE `id` = ? AND ((`scope` = 'me' AND LOWER(`ownerEmail`) = LOWER(?))" + (input.isAdmin ? " OR `scope` = 'org'" : "") + ")",
    [id, input.userEmail],
  );
  return res.affectedRows === 1 ? { ok: true, message: "Forgotten." } : { ok: false, message: "I couldn't find that item in what you may change." };
}
