// OwnerRez review -> reviews row. Pure (no I/O), used by the reviews sync (lib/sync/reviews.ts) and its tests.
//
// What OwnerRez /v2/reviews sends (checked against our 108 reviews, Dec 2026):
//   stars        1-5 overall rating                       -> overall_rating
//   date         when the review was left                 -> reviewed_at   (created_utc if date is missing)
//   body         the review text                          -> review_text
//   response     the host's public response               -> response_text (no response date is sent)
//   listing_site "Airbnb" / "Vrbo"                        -> listing_site
//   booking_id   OwnerRez booking id                      -> booking_id    (our bookings.id, matched on bookings.ownerrez_id)
//   display_name reviewer's name (Vrbo only, sometimes)   -> reviewer_name
//   reviewer     who wrote it ("guest"), NOT a name       -> not stored
//   title        rarely present                           -> not stored (no column)
//   active / visible                                      -> not stored (no column; all true today)
// No category ratings (cleanliness, communication...) are sent; those columns stay empty.
// reviewer_name: display_name when OwnerRez has one, otherwise the guest of the linked booking, shortened to
// first name + last initial, the way the channels show reviewers.
// The older aliases (rating, comments, submitted_date, ...) are still read in case OwnerRez ever sends them.

export type ReviewRow = {
  ownerrez_id          : string
  property_id          : string
  booking_id           : string | null
  listing_site         : string | null
  reviewer_name        : string | null
  overall_rating       : number | null
  cleanliness_rating   : number | null
  communication_rating : number | null
  location_rating      : number | null
  accuracy_rating      : number | null
  value_rating         : number | null
  review_text          : string | null
  response_text        : string | null
  response_at          : string | null
  reviewed_at          : string | null
}

export const REVIEW_FIELDS: (keyof ReviewRow)[] = [
  "ownerrez_id", "property_id", "booking_id", "listing_site", "reviewer_name", "overall_rating", "cleanliness_rating",
  "communication_rating", "location_rating", "accuracy_rating", "value_rating", "review_text", "response_text", "response_at", "reviewed_at",
]

export type LinkedBooking = { id: string; guest_name: string | null }

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

// Ratings are 1-5 stars; anything else (0, 7, "five") is not a rating.
export function rating(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) && n >= 1 && n <= 5 ? Math.round(n * 10) / 10 : null
}

// A real date-time, as ISO; anything unreadable is null.
export function timestamp(v: unknown): string | null {
  const s = text(v)
  if (!s) return null
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

// "Jane Q Doe" -> "Jane D."; one word stays as it is.
export function shortName(full: string | null | undefined): string | null {
  const parts = String(full ?? "").trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return null
  if (parts.length === 1) return parts[0]
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`
}

export function mapReview(
  r: Record<string, any>,
  propertyId: string,
  bookingsByOwnerRezId: Map<string, LinkedBooking>,
): ReviewRow {
  const linked = r.booking_id != null ? bookingsByOwnerRezId.get(String(r.booking_id)) : undefined
  return {
    ownerrez_id          : String(r.id),
    property_id          : propertyId,
    booking_id           : linked?.id ?? null,
    listing_site         : text(r.listing_site) ?? text(r.platform) ?? text(r.channel),
    reviewer_name        : text(r.display_name) ?? text(r.reviewer_name) ?? text(r.guest_name) ?? text(r.author) ?? shortName(linked?.guest_name),
    overall_rating       : rating(r.stars ?? r.rating ?? r.overall ?? r.overall_rating ?? r.score),
    cleanliness_rating   : rating(r.cleanliness ?? r.cleanliness_rating),
    communication_rating : rating(r.communication ?? r.communication_rating),
    location_rating      : rating(r.location ?? r.location_rating),
    accuracy_rating      : rating(r.accuracy ?? r.accuracy_rating),
    value_rating         : rating(r.value ?? r.value_rating),
    review_text          : text(r.body) ?? text(r.comments) ?? text(r.review) ?? text(r.review_text),
    response_text        : text(r.response) ?? text(r.response_text),
    response_at          : timestamp(r.response_date ?? r.response_at),
    reviewed_at          : timestamp(r.date ?? r.submitted_date ?? r.submitted_at ?? r.reviewed_at ?? r.created_utc),
  }
}

// ── Compare with what is stored (dry run, tests) ────────────────────────────

function same(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null
  // Database drivers may return timestamps as Date objects.
  if (a instanceof Date || b instanceof Date) {
    const ta = a instanceof Date ? a.getTime() : Date.parse(String(a)), tb = b instanceof Date ? b.getTime() : Date.parse(String(b))
    return !Number.isNaN(ta) && ta === tb
  }
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b)
  const ta = Date.parse(String(a)), tb = Date.parse(String(b))
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(String(a)) && /^\d{4}-\d{2}-\d{2}[T ]/.test(String(b)) && !Number.isNaN(ta) && !Number.isNaN(tb)) return ta === tb
  return String(a) === String(b)
}

export type ReviewPlan = { inserts: ReviewRow[]; updates: { row: ReviewRow; fields: (keyof ReviewRow)[] }[]; unchanged: number }

// What an upsert on ownerrez_id would do. Rows OwnerRez no longer returns are not touched (never deleted).
export function planReviewChanges(existing: Map<string, Record<string, unknown>>, rows: ReviewRow[]): ReviewPlan {
  const plan: ReviewPlan = { inserts: [], updates: [], unchanged: 0 }
  for (const row of rows) {
    const old = existing.get(row.ownerrez_id)
    if (!old) { plan.inserts.push(row); continue }
    const fields = REVIEW_FIELDS.filter(f => !same(old[f], row[f]))
    if (fields.length) plan.updates.push({ row, fields }); else plan.unchanged++
  }
  return plan
}
