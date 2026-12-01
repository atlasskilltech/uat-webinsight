/**
 * IRIS redaction rules — PURE (no I/O), shared by the memory scan, the activity
 * feed and the ask answer. They follow the ATLAS agent memory spec
 * (AGENT_ETIQUETTE_AND_MEMORY.md Part B1 + Amendment 1 + Amendment 2), matching
 * on field-name TOKENS rather than raw substrings, so `company`, `program_name`
 * and `academic_session_id` keep their values while `pan_number`, `first_name`,
 * `fatherMobile`, `api_key` and `session_token` do not.
 */

// Amendment 1 secret tokens, plus repo-specific extras for this schema
// (encrypted token columns such as `access_token_enc`, plurals like `tokens`).
const SECRET_TOKENS = new Set([
  "password", "passwd", "pwd", "pass", "token", "secret", "apikey", "otp", "hash", "salt", "cookie",
  "credential", "credentials", "aadhaar", "aadhar", "pan", "bank", "ifsc", "salary", "ctc", "dob",
  "birth", "birthdate",
  // repo extras
  "tokens", "secrets", "passwords", "enc", "encrypted", "keyhash",
]);
const SECRET_PAIRS: Array<[string, string]> = [
  ["api", "key"],
  ["access", "key"],
  ["private", "key"],
  ["account", "number"],
  ["key", "hash"],
];
const PERSONAL_TOKENS = new Set(["email", "mail", "phone", "mobile", "contact", "address", "pincode", "whatsapp"]);
const PERSON_WORDS = new Set([
  "first", "last", "middle", "full", "father", "mother", "guardian", "parent", "student", "applicant",
  "candidate", "employee", "user", "contact", "person", "spouse", "nominee",
]);

/** "fatherMobileNo" → ["father", "mobile", "no"]; splits on _ - . spaces and camelCase. */
export function fieldTokens(name: string): string[] {
  return String(name ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export type FieldClass = "secret" | "personal" | null;

/** "secret" (never selected), "personal" (type + fill rate only) or null (values may be kept). */
export function classifyField(name: string): FieldClass {
  const t = fieldTokens(name);
  if (t.some((x) => SECRET_TOKENS.has(x))) return "secret";
  for (let i = 0; i + 1 < t.length; i++) {
    if (SECRET_PAIRS.some(([a, b]) => t[i] === a && t[i + 1] === b)) return "secret";
  }
  // Amendment 2: "session" alone is an academic term; only a web-session field is secret.
  if (t.some((x) => x === "session" || x === "sess") && t.some((x) => ["token", "key", "cookie", "secret", "data"].includes(x))) {
    return "secret";
  }
  if (t.some((x) => PERSONAL_TOKENS.has(x))) return "personal";
  const joined = t.join("");
  if (["name", "fullname", "username"].includes(joined)) return "personal";
  for (let i = 1; i < t.length; i++) if (t[i] === "name" && PERSON_WORDS.has(t[i - 1])) return "personal";
  return null;
}

/**
 * Amendment 2, table level: a table that stores WEB sessions (named `sessions`
 * / `*_sessions` / `Session` with a data / expires / sess / token column) is
 * secret as a whole. `academic_sessions` without those columns is not.
 */
export function isSecretTable(table: string, columns: string[]): boolean {
  const t = fieldTokens(table);
  const last = t[t.length - 1];
  const sessiony = last === "session" || last === "sessions";
  const authy = t.includes("auth") && (t.includes("token") || t.includes("tokens"));
  if (!sessiony && !authy) return false;
  if (authy) return true;
  return columns.some((c) => {
    const ct = fieldTokens(c);
    return ct.some((x) => ["data", "expires", "sess", "token"].includes(x));
  });
}

/** A sampled value may be kept: not an email, phone (≥ 8 digits), Aadhaar / PAN, and ≤ 80 chars. */
export function sampleValueOk(v: unknown): boolean {
  const s = String(v);
  if (s.length > 80) return false;
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(s)) return false;
  if ((s.match(/\d/g) || []).length >= 8 && /\d[\d\s+-]{6,}\d/.test(s) && !/^\d{4}-\d{2}-\d{2}/.test(s)) return false;
  if (/\b[A-Z]{5}\d{4}[A-Z]\b/i.test(s)) return false;
  return true;
}

/** Removes email addresses, phone numbers and Aadhaar / PAN-like numbers from free text. */
export function redactValueText(s: string): string {
  return String(s ?? "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g, "[phone]")
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "[id]")
    .replace(/(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g, "[number]");
}

/**
 * Activity titles (AGENT_ACTIVITY.md C2): one plain line, ≤ 140 chars, with
 * emails, long digit runs (8+ incl. phones), Aadhaar / PAN patterns removed.
 */
export function scrubTitle(s: string, max = 140): string {
  return String(s ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/(?<![\w])(?:\+?\d[\d\s().-]{6,}\d)(?![\w])/g, (m) =>
      m.replace(/\D/g, "").length >= 8 && !/^\d{4}-\d{2}-\d{2}$/.test(m.trim()) ? "[number]" : m,
    )
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, "[id]")
    .replace(/\d{8,}/g, "[number]")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, max);
}
