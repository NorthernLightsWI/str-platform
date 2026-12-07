// OwnerRez booking -> bookings row. Shared by the sync (lib/sync/ownerrez.ts) and the history backfill
// (scripts/backfill-ownerrez-history.ts), so both always store exactly the same thing. Pure: no I/O.

import type { OwnerRezBooking, OwnerRezCharge } from "../integrations/ownerrez"

// ── What we import ──────────────────────────────────────────────────────────

// Guest bookings and owner stays. Owner stays keep is_block = false so cleaners and thermostats still
// see someone in the unit; booking_type = 'owner' is what keeps them out of revenue.
const IMPORTED_TYPES = { booking: "booking", owner: "owner" } as const
const SKIPPED_TYPES  = new Set(["block", "quote_hold", "linked_availability"])

const STATUS: Record<string, BookingStatus> = {
  active    : "confirmed",
  canceled  : "cancelled",
  cancelled : "cancelled",
  pending   : "pending",
}

export type BookingStatus = "confirmed" | "cancelled" | "pending"
export type BookingType   = (typeof IMPORTED_TYPES)[keyof typeof IMPORTED_TYPES]
export type SkipReason    = "block" | "quote_hold" | "linked_availability" | "unknown_type" | "unknown_status" | "unknown_listing"

export type BookingRow = {
  ownerrez_id    : string
  property_id    : string
  arrival        : string
  departure      : string
  booking_type   : BookingType
  status         : BookingStatus
  is_block       : false
  listing_site   : string | null
  num_guests     : number | null
  guest_name     : string | null
  guest_email    : string | null
  guest_phone    : string | null
  total_amount   : number | null   // gross, tax included, as OwnerRez reports it
  host_fees      : number | null
  tax_total      : number | null
  cleaning_fee   : number | null
  other_fees     : number | null
  total_paid     : number | null
  total_refunded : number | null
  kept_revenue   : number | null
  charges        : OwnerRezCharge[] | null
}

export const BOOKING_FIELDS: (keyof BookingRow)[] = [
  "ownerrez_id", "property_id", "arrival", "departure", "booking_type", "status", "is_block", "listing_site",
  "num_guests", "guest_name", "guest_email", "guest_phone", "total_amount", "host_fees", "tax_total",
  "cleaning_fee", "other_fees", "total_paid", "total_refunded", "kept_revenue", "charges",
]

// ── Money ───────────────────────────────────────────────────────────────────

const lower = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "")
const money = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}

const TAX_TYPES           = new Set(["tax", "tax_other"])
const CLEANING_CATEGORIES = new Set(["cleaning", "daily_cleaning", "final_cleaning"])
// Airbnb and Vrbo send their cleaning fee as an uncategorised line called exactly "Cleaning fee".
// Anything else mentioning cleaning (damage, "unexpected cleaning") is not the cleaning fee.
const CHANNEL_CLEANING    = /^cleaning fee$/i

export type ChargeKind = "rent" | "tax" | "cleaning" | "other"

export function chargeKind(c: OwnerRezCharge): ChargeKind {
  const type = lower(c.type)
  const cat  = lower(c.category)
  if (TAX_TYPES.has(type)) return "tax"
  if (CLEANING_CATEGORIES.has(cat)) return "cleaning"
  if (!cat && CHANNEL_CLEANING.test(String(c.description ?? "").trim())) return "cleaning"
  // Length-of-stay discounts are surcharges filed under the rent category: they reduce rent.
  if (type === "rent" || cat === "rent") return "rent"
  return "other"
}

export type ChargeTotals = { rent: number; tax: number; cleaning: number; other: number }

// null when OwnerRez sent no line items (so we never store a made-up 0).
export function chargeTotals(charges: OwnerRezCharge[] | null | undefined): ChargeTotals | null {
  if (!Array.isArray(charges)) return null
  const t: ChargeTotals = { rent: 0, tax: 0, cleaning: 0, other: 0 }
  for (const c of charges) t[chargeKind(c)] += money(c.amount) ?? 0
  return { rent: money(t.rent)!, tax: money(t.tax)!, cleaning: money(t.cleaning)!, other: money(t.other)! }
}

// Cancelled bookings only: what the guest paid and did not get back. Never below 0.
export function keptRevenue(status: BookingStatus, paid: unknown, refunded: unknown): number | null {
  if (status !== "cancelled") return null
  const p = money(paid)
  if (p === null) return null
  return Math.max(0, money(p - (money(refunded) ?? 0))!)
}

// ── Mapping ─────────────────────────────────────────────────────────────────

export type MapResult = { row: BookingRow } | { skip: SkipReason }

export function mapBooking(b: OwnerRezBooking, propertyUuid: string | undefined): MapResult {
  const type = lower(b.type)
  if (SKIPPED_TYPES.has(type)) return { skip: type as SkipReason }
  if (!(type in IMPORTED_TYPES)) return { skip: "unknown_type" }
  if (!propertyUuid) return { skip: "unknown_listing" }
  const status = STATUS[lower(b.status)]
  if (!status) return { skip: "unknown_status" }

  const totals = chargeTotals(b.charges)
  const guest  = b.guest ? `${b.guest.first_name ?? ""} ${b.guest.last_name ?? ""}`.trim() : ""

  return {
    row: {
      ownerrez_id    : String(b.id),
      property_id    : propertyUuid,
      arrival        : b.arrival,
      departure      : b.departure,
      booking_type   : IMPORTED_TYPES[type as keyof typeof IMPORTED_TYPES],
      status,
      is_block       : false,
      listing_site   : b.listing_site ?? null,
      num_guests     : (b.adults ?? 0) + (b.children ?? 0) || null,
      guest_name     : guest || null,
      guest_email    : b.guest?.email ?? null,
      guest_phone    : b.guest?.phone ?? null,
      total_amount   : money(b.total_amount),
      host_fees      : money(b.total_host_fees),
      tax_total      : totals?.tax ?? null,
      cleaning_fee   : totals?.cleaning ?? null,
      other_fees     : totals?.other ?? null,
      total_paid     : money(b.total_paid),
      total_refunded : money(b.total_refunded),
      kept_revenue   : keptRevenue(status, b.total_paid, b.total_refunded),
      charges        : Array.isArray(b.charges) ? b.charges : null,
    },
  }
}

export type MappedBatch = {
  rows    : BookingRow[]
  skipped : Partial<Record<SkipReason, number>>
}

// Maps a fetched batch. If paging returned the same booking twice, the later copy wins
// (one upsert statement cannot touch the same row twice).
export function mapBookings(bookings: OwnerRezBooking[], propertyIdByOwnerRezId: Map<string, string>): MappedBatch {
  const byId    = new Map<string, BookingRow>()
  const skipped : Partial<Record<SkipReason, number>> = {}
  for (const b of bookings) {
    const r = mapBooking(b, propertyIdByOwnerRezId.get(String(b.property_id)))
    if ("skip" in r) skipped[r.skip] = (skipped[r.skip] ?? 0) + 1
    else byId.set(r.row.ownerrez_id, r.row)
  }
  return { rows: [...byId.values()], skipped }
}

// ── Incremental window ──────────────────────────────────────────────────────

export const FULL_HISTORY_SINCE = "2000-01-01T00:00:00.000Z"
export const SYNC_OVERLAP_MS    = 60 * 60 * 1000   // re-read the hour before the last sync started

// since_utc for the next sync: "created or changed since" the start of the last successful sync,
// minus an overlap. With no usable previous sync it reads everything (about 10 requests).
export function bookingsSince(lastSuccessStartedAt: string | null | undefined): string {
  const t = lastSuccessStartedAt ? Date.parse(lastSuccessStartedAt) : NaN
  if (Number.isNaN(t)) return FULL_HISTORY_SINCE
  return new Date(t - SYNC_OVERLAP_MS).toISOString()
}

// ── Overlap guard ───────────────────────────────────────────────────────────

// A run still 'running' after this long is treated as crashed: it no longer blocks the next run.
export const SYNC_STALE_MS = 10 * 60 * 1000

/** Postgres unique violation: another run holds the one 'running' slot (sync_log_one_running_ownerrez). */
export function isAlreadyRunning(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === "23505"
}

// ── Missing bookings (report only) ──────────────────────────────────────────
// OwnerRez does not list a booking that was deleted (as opposed to cancelled), so an incremental sync
// never hears about it. Once a day the upcoming window is read in full and compared with ours.
// Nothing is changed or deleted: the result is only written to sync_log for a person to look at.

export const MISSING_CHECK_TYPE     = "ownerrez_missing_check"
export const MISSING_CHECK_EVERY_MS = 20 * 60 * 60 * 1000   // about once a day
export const MISSING_CHECK_DAYS     = 365

export type OurBooking = { id: string; ownerrez_id: string | null; property_id: string; arrival: string; departure: string; status: string | null; is_block?: boolean | null }

/** Our live bookings in the window that OwnerRez no longer has at all (under any status or type). */
export function missingFromOwnerRez(ours: OurBooking[], theirIds: Iterable<string | number>, fromDate: string, toDate: string): OurBooking[] {
  const theirs = new Set([...theirIds].map(String))
  return ours
    .filter(b => b.ownerrez_id && !b.is_block && b.status !== "cancelled" && b.departure >= fromDate && b.arrival <= toDate)
    .filter(b => !theirs.has(String(b.ownerrez_id)))
    .sort((a, b) => a.arrival.localeCompare(b.arrival))
}

// ── Insert / update plan (backfill) ─────────────────────────────────────────

function canonical(v: unknown): string {
  if (v === null || v === undefined) return "null"
  // Some drivers return DATE columns as Date objects at UTC midnight; compare them as YYYY-MM-DD.
  if (v instanceof Date) {
    const iso = v.toISOString()
    return JSON.stringify(iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso)
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`
  if (typeof v === "object") {
    const o = v as Record<string, unknown>
    // JSON (and jsonb) drop undefined keys, so they do not count as a difference.
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`
  }
  if (typeof v === "number") return String(Math.round(v * 100) / 100)
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) return String(Math.round(Number(v) * 100) / 100)
  return JSON.stringify(v)
}

// Database values come back as strings for numerics and with re-ordered jsonb keys; compare by value.
export function sameValue(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

export type Plan = {
  inserts   : BookingRow[]
  updates   : { row: BookingRow; fields: (keyof BookingRow)[] }[]
  unchanged : number
}

// What an upsert of rows would do against existing rows (keyed by ownerrez_id). Never deletes anything.
export function planChanges(existing: Map<string, Record<string, unknown>>, rows: BookingRow[]): Plan {
  const plan: Plan = { inserts: [], updates: [], unchanged: 0 }
  for (const row of rows) {
    const old = existing.get(row.ownerrez_id)
    if (!old) { plan.inserts.push(row); continue }
    const fields = BOOKING_FIELDS.filter(f => !sameValue(old[f], row[f]))
    if (fields.length) plan.updates.push({ row, fields })
    else plan.unchanged++
  }
  return plan
}
