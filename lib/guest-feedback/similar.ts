// Do two AI notes describe the same thing? Used to group proposals for the same property and category, so eight
// months of guests mentioning one broken faucet become one row to review instead of many.
//
// Content words: lower case, letters only, small common words dropped, simple endings trimmed (drips -> drip,
// leaking -> leak). A match needs at least 2 shared words that make up at least 60% of the shorter note:
//   "Kitchen faucet drips constantly." ~ "The kitchen faucet is leaking."   (kitchen, faucet: 2 of 3)
//   "Wifi drops in the bedroom."      !~ "Bedroom TV remote is missing."   (bedroom only)

const STOP = new Set([
  "the", "and", "for", "are", "was", "were", "has", "have", "had", "not", "but", "with", "from", "this", "that", "these",
  "those", "there", "their", "they", "them", "its", "into", "onto", "out", "very", "too", "also", "some", "any", "all",
  "more", "most", "less", "could", "would", "should", "can", "will", "may", "might", "been", "being", "is", "be", "of",
  "to", "in", "on", "at", "by", "or", "an", "a", "it", "as", "so", "if", "no", "one", "two", "guest", "guests", "add",
  "adding", "needs", "need", "needed", "property", "unit", "suggest", "suggests", "suggested", "reported", "reports",
  "said", "says", "mentioned", "please", "about", "when", "while", "after", "before", "again", "still", "does", "did",
])

function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3)
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2)
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2)
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1)
  return w
}

export function contentWords(note: string): Set<string> {
  const out = new Set<string>()
  for (const raw of note.toLowerCase().split(/[^a-z]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue
    out.add(stem(raw))
  }
  return out
}

export const MIN_SHARED = 2
export const MIN_SHARE_OF_SHORTER = 0.6

export function similarNotes(a: string, b: string): boolean {
  const A = contentWords(a), B = contentWords(b)
  if (!A.size || !B.size) return false
  let shared = 0
  for (const w of A) if (B.has(w)) shared++
  return shared >= MIN_SHARED && shared / Math.min(A.size, B.size) >= MIN_SHARE_OF_SHORTER
}

/** The group root for a new note: the earliest similar proposal (same property and category), flattened to its root. */
export function findGroupRoot(note: string, existing: { id: string; note: string; message_date: string; duplicate_of?: string | null }[]): string | null {
  const hit = existing
    .filter(p => similarNotes(note, p.note))
    .sort((x, y) => Date.parse(x.message_date) - Date.parse(y.message_date))[0]
  return hit ? (hit.duplicate_of ?? hit.id) : null
}
