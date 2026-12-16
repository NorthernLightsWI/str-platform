// Guest feedback: strip personal data from guest message text before it goes to the AI. Pure; no I/O.
//
// Removed: email addresses, web links, phone numbers, street addresses (and PO boxes), any run of 4 or more digits
// (door and lock codes, zip codes, house and confirmation numbers), and the guest's own name when the caller passes it.
// Over-redaction is fine (a missed suggestion is better than a leak). Angle brackets are removed so the text cannot
// close the <guest_message> wrapper the prompt puts around it.

const EMAIL   = /[A-Za-z0-9._%+-]+\s*(?:@|\(at\)|\[at\])\s*[A-Za-z0-9.-]+\s*(?:\.|\(dot\)|\[dot\])\s*[A-Za-z]{2,}/gi
const URL_RE  = /\b(?:https?:\/\/|www\.)\S+/gi
// Phone numbers: 7 to 15 digits with optional +, spaces, dots, dashes and brackets between them.
const PHONE   = /(?:\+\s*)?(?:\(?\d[\d\s().-]{5,}\d)/g
const SUFFIX  = "(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|boulevard|blvd|way|place|pl|terrace|ter|circle|cir|highway|hwy|parkway|pkwy|trail|trl)"
const ADDRESS = new RegExp(`\\b\\d{1,6}\\s+(?:[NSEW]\\.?\\s+)?(?:[A-Za-z][\\w'.-]*\\s+){0,4}${SUFFIX}\\b\\.?`, "gi")
const PO_BOX  = /\bP\.?\s*O\.?\s*Box\s+\d+/gi
const LONG_NUMBER = /\d{4,}/g

/** Name tokens worth redacting: 3+ letters, not a common word that would wipe out ordinary text. */
const COMMON = new Set(["the", "and", "guest", "host", "unit", "upper", "lower", "home", "house", "room", "door", "king", "queen", "bay", "may", "june", "will", "rose", "grant", "mark", "bill", "art", "pat", "joy"])
export function nameTokens(names: unknown[]): string[] {
  const out = new Set<string>()
  for (const n of names) {
    if (typeof n !== "string") continue
    for (const t of n.split(/[^\p{L}'-]+/u)) if (t.length >= 3 && !COMMON.has(t.toLowerCase())) out.add(t)
  }
  return [...out]
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export function redact(text: string, names: string[] = []): string {
  let s = String(text ?? "")
  s = s.replace(URL_RE, "[link]")
  s = s.replace(EMAIL, "[email]")
  s = s.replace(PO_BOX, "[address]")
  s = s.replace(ADDRESS, "[address]")
  s = s.replace(PHONE, m => (m.replace(/\D/g, "").length >= 7 ? "[phone]" : m))
  s = s.replace(LONG_NUMBER, "[number]")
  for (const t of nameTokens(names)) s = s.replace(new RegExp(`(?<![\\p{L}])${escape(t)}(?![\\p{L}])`, "giu"), "[name]")
  s = s.replace(/[<>]/g, " ")
  return s.replace(/[ \t]{2,}/g, " ").trim()
}

/** True when a note still looks like it carries personal data (the scan drops such a note). */
export function looksPersonal(note: string, names: string[] = []): boolean {
  const n = String(note ?? "")
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(n)) return true
  if (/\b(?:https?:\/\/|www\.)/i.test(n)) return true
  if ((n.match(/\d/g) ?? []).length >= 7 && /\d[\d\s().-]{5,}\d/.test(n)) return true
  if (/\d{4,}/.test(n)) return true
  if (new RegExp(`\\b\\d{1,6}\\s+(?:[A-Za-z][\\w'.-]*\\s+){0,4}${SUFFIX}\\b`, "i").test(n)) return true
  if (/\[(?:email|phone|name|address|link|number)\]/i.test(n)) return true
  return nameTokens(names).some(t => new RegExp(`(?<![\\p{L}])${escape(t)}(?![\\p{L}])`, "iu").test(n))
}
