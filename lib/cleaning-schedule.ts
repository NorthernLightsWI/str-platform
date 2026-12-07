// Cleaner Dashboard: which turnovers need a clean. Pure (no I/O), so it can be tested with fixtures.
//
// A "unit" is one physical place: a parent listing and its child listings (for example Weekly + Monthly)
// count as one unit, so a stay on either listing is a stay in the same unit and the unit is listed once.
// A unit is shown when at least one of its listings is active. Hidden properties never reach this code
// (the page reads the visible_* views).
//
//   Needs attention: the unit's guest has checked out (at the listing's own check-out time), nobody has
//     marked it clean since, the next stay has not started yet, and the checkout was within LOOKBACK_DAYS.
//   Upcoming:        checkouts that have not happened yet, up to MAX_RANGE_DAYS ahead.
// All times are America/Chicago.

import { addDays, daysBetween } from "./local-date"
import { stayInstant } from "./stay-times"

export const LOOKBACK_DAYS  = 60
export const RANGES = [
  { key: "today", label: "Today",   days: 0  },
  { key: "7d",    label: "7 days",  days: 7  },
  { key: "14d",   label: "14 days", days: 14 },
  { key: "30d",   label: "30 days", days: 30 },
  { key: "90d",   label: "90 days", days: 90 },
] as const
export type RangeKey = (typeof RANGES)[number]["key"]
export const DEFAULT_RANGE: RangeKey = "7d"
export const MAX_RANGE_DAYS = 90

export type ScheduleProperty = { id: string; external_name?: string | null; internal_name?: string | null; city?: string | null; state?: string | null; is_active?: boolean | null; parent_property_id?: string | null }
export type ScheduleBooking  = { id: string; property_id: string; arrival: string; departure: string; guest_name?: string | null }
export type ScheduleCleaning = { property_id: string; booking_id?: string | null; scheduled_date: string; completed_at?: string | null }
export type ScheduleInProgress = { id: string; property_id: string; notes?: string | null }

export type Unit = { id: string; name: string; city: string | null; state: string | null; memberIds: string[] }

export type Turnover = {
  unitId         : string
  unitName       : string
  city           : string | null
  state          : string | null
  propertyId     : string          // the listing the stay was booked on (what "mark as cleaned" records)
  bookingId      : string
  guestName      : string | null
  arrivalDate    : string
  departureDate  : string
  checkoutISO    : string
  nights         : number
  nextGuestName  : string | null
  nextArrivalDate: string | null
  nextCheckinISO : string | null
  sameDay        : boolean
  windowMinutes  : number | null   // checkout -> next check-in
  existingRecordId: string | null
  existingNotes  : string | null
}

const nameOf = (p: ScheduleProperty) => p.internal_name || p.external_name || "Property"

/** One entry per physical unit, sorted by name. Units with no active listing are left out. */
export function buildUnits(props: ScheduleProperty[]): Unit[] {
  const byId = new Map(props.map(p => [p.id, p]))
  const units: Unit[] = []
  for (const p of props) {
    if (p.parent_property_id && byId.has(p.parent_property_id)) continue   // part of its parent's unit
    const members = [p, ...props.filter(c => c.parent_property_id === p.id)]
    if (!members.some(m => m.is_active)) continue
    units.push({ id: p.id, name: nameOf(p), city: p.city ?? null, state: p.state ?? null, memberIds: members.map(m => m.id) })
  }
  return units.sort((a, b) => a.name.localeCompare(b.name))
}

export function computeSchedule(input: {
  props      : ScheduleProperty[]
  bookings   : ScheduleBooking[]
  cleanings  : ScheduleCleaning[]
  inProgress : ScheduleInProgress[]
  timesFor   : (propertyId: string) => { checkIn: string; checkOut: string }
  now        : Date
  today      : string   // YYYY-MM-DD, America/Chicago
}): { units: Unit[]; attention: Turnover[]; upcoming: Turnover[] } {
  const { bookings, cleanings, inProgress, timesFor, now, today } = input
  const nowMs  = now.getTime()
  const units  = buildUnits(input.props)
  const oldest = addDays(today, -LOOKBACK_DAYS)
  const last   = addDays(today, MAX_RANGE_DAYS)
  const attention: Turnover[] = []
  const upcoming : Turnover[] = []

  for (const u of units) {
    const members = new Set(u.memberIds)
    const stays   = bookings.filter(b => members.has(b.property_id)).sort((a, b) => a.arrival.localeCompare(b.arrival) || a.departure.localeCompare(b.departure))
    const cleaned = cleanings.filter(c => members.has(c.property_id))
    const cleanAt = cleaned.map(c => ({ booking: c.booking_id ?? null, at: Date.parse(c.completed_at ?? stayInstant(c.scheduled_date, "23:59")) }))
    const prog    = inProgress.find(r => members.has(r.property_id)) ?? null

    for (const b of stays) {
      const checkoutISO = stayInstant(b.departure, timesFor(b.property_id).checkOut)
      const checkoutMs  = Date.parse(checkoutISO)
      const next        = stays.find(n => n.id !== b.id && n.arrival >= b.departure) ?? null
      const nextCheckinISO = next ? stayInstant(next.arrival, timesFor(next.property_id).checkIn) : null
      const row: Turnover = {
        unitId: u.id, unitName: u.name, city: u.city, state: u.state,
        propertyId: b.property_id, bookingId: b.id, guestName: b.guest_name ?? null,
        arrivalDate: b.arrival, departureDate: b.departure, checkoutISO, nights: daysBetween(b.arrival, b.departure),
        nextGuestName: next?.guest_name ?? null, nextArrivalDate: next?.arrival ?? null, nextCheckinISO,
        sameDay: !!next && next.arrival === b.departure,
        windowMinutes: nextCheckinISO ? Math.round((Date.parse(nextCheckinISO) - checkoutMs) / 60_000) : null,
        existingRecordId: prog?.id ?? null, existingNotes: prog?.notes ?? null,
      }

      if (checkoutMs > nowMs) {
        if (b.departure <= last) upcoming.push(row)
        continue
      }
      if (b.departure < oldest) continue
      const isClean   = cleanAt.some(c => c.booking === b.id || c.at > checkoutMs)
      const nextBegun = nextCheckinISO !== null && Date.parse(nextCheckinISO) <= nowMs
      if (!isClean && !nextBegun) attention.push(row)
    }
  }

  attention.sort((a, b) => a.checkoutISO.localeCompare(b.checkoutISO) || a.unitName.localeCompare(b.unitName))
  upcoming.sort((a, b) => a.checkoutISO.localeCompare(b.checkoutISO) || a.unitName.localeCompare(b.unitName))
  return { units, attention, upcoming }
}

/** Upcoming rows inside a range: Today = checkouts dated today; N days = today through today + N. */
export function inRange(t: Turnover, range: RangeKey, today: string): boolean {
  const r = RANGES.find(x => x.key === range) ?? RANGES[1]
  return t.departureDate >= today && t.departureDate <= addDays(today, r.days)
}

/** "3h 30m", "2 days 4h" … for a span in minutes. */
export function fmtSpan(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60
  if (d > 0) return `${d} ${d === 1 ? "day" : "days"}${h ? ` ${h}h` : ""}`
  if (h > 0) return `${h}h${mm ? ` ${mm}m` : ""}`
  return `${mm}m`
}
