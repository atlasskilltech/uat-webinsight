/**
 * ATLAS Agent Standard §2 / SVAP §9: what is SPOKEN is never a URL, an email
 * address, a phone number or a long id — those stay on screen. Plain + pure,
 * shared by the widget (device voice) and the server TTS route.
 */
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()]+/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
// +91 98765 43210, (022) 1234-5678, 9876543210 — 8+ digits with separators.
const PHONE_RE = /(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,5}\)?[\s-]?){2,4}\d{2,5}/g;
// Long opaque ids: 12+ chars mixing letters and digits, hex hashes, cuid-likes.
const ID_RE = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}\b/g;
const MARKDOWN_RE = /[*_`#>|]+/g;

function digits(s: string): number {
  return (s.match(/\d/g) ?? []).length;
}

export function speakable(text: string): string {
  let s = String(text ?? "");
  s = s.replace(URL_RE, " the link on screen ");
  s = s.replace(EMAIL_RE, " the email address on screen ");
  s = s.replace(PHONE_RE, (m) => {
    const t = m.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return m; // an ISO date is fine to say
    const n = digits(t);
    return n >= 10 || (n >= 8 && /^[+(]/.test(t)) ? " the number on screen " : m;
  });
  s = s.replace(ID_RE, " the id on screen ");
  s = s.replace(MARKDOWN_RE, " ");
  return s.replace(/\s+([,.;:!?])/g, "$1").replace(/\s{2,}/g, " ").trim();
}
