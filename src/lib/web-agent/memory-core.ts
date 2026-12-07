/**
 * ATLAS Agent Standard §6 — taught org rules and per-user personal memory.
 * Pure rules (no DB): what may be stored, how a duplicate is recognised and
 * how memory reaches the prompt. Model: AILA `crmAgentMemory.js` (org rules,
 * re-teaching replaces) and `ailaPersonalMemory.js` (≤50 items per user,
 * deduped, never secrets or contact details).
 */

export type MemoryScope = "org" | "me";

export interface MemoryItem {
  id: string;
  scope: MemoryScope;
  text: string;
  createdBy: string;
  createdAt: string;
}

export const ORG_RULES_MAX = 100;
export const PERSONAL_MAX = 50;
export const MEMORY_TEXT_MAX = 400;

/** Case / spacing / punctuation-folded key: one rule per meaning. */
export function foldMemory(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .slice(0, 191);
}

const SECRET_RE = /\b(password|passwd|pass\s*code|passcode|otp|pin\s*(?:code|number)?|api[\s_-]*key|secret|token|private\s*key|credential|cvv|card\s*number)\b/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RE = /(?:\+?\d[\s-]?){8,}/;
const LONG_KEY_RE = /\b[A-Za-z0-9_-]{24,}\b/;

/**
 * Validate a memory item. Personal memory refuses secrets AND contact details;
 * an org rule refuses secrets (a rule may legitimately name a team mailbox, so
 * an email is allowed there, but never a password or key).
 */
export function memoryRefusal(text: string, scope: MemoryScope): string | null {
  const t = String(text ?? "").trim();
  if (!t) return "Nothing to remember.";
  if (t.length > MEMORY_TEXT_MAX) return `Keep it under ${MEMORY_TEXT_MAX} characters.`;
  if (SECRET_RE.test(t) || LONG_KEY_RE.test(t)) return "I don't store secrets (passwords, codes, keys or tokens).";
  if (scope === "me" && (EMAIL_RE.test(t) || PHONE_RE.test(t))) return "I don't store contact details (emails or phone numbers) in personal memory.";
  return null;
}

/** The memory block injected into every interactive prompt. */
export function memoryPromptSection(org: Array<Pick<MemoryItem, "id" | "text">>, personal: Array<Pick<MemoryItem, "id" | "text">>, opts: { withTools?: boolean } = {}): string {
  const parts: string[] = [];
  if (org.length) {
    parts.push(
      "TAUGHT RULES (set by an admin for everyone — follow them; they override your defaults but never the rule against inventing data):\n" +
        org.map((m) => `- [${m.id}] ${m.text}`).join("\n"),
    );
  }
  if (personal.length) {
    parts.push("WHAT THIS PERSON ASKED YOU TO REMEMBER (their preferences):\n" + personal.map((m) => `- [${m.id}] ${m.text}`).join("\n"));
  }
  if (opts.withTools !== false) parts.push(
    "Memory: when the person says \"remember …\" or states a lasting preference, call `remember` (scope me; scope org only for an admin stating a rule for everyone). When they say \"forget …\", call `forget` with the id. Then answer in the same turn.",
  );
  return parts.join("\n\n");
}
