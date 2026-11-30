// Which schedules should exist, and how they differ from the ones we have.
// Pure module. All times are compared as instants (ms), never as text: Postgres returns
// "2026-01-15T22:00:00+00:00" where JS produces "2026-01-15T22:00:00.000Z".

import { localToUtc } from "./time"

export type StayWindow   = { arrival: string; departure: string; booking_ids: string[] }
export type Wanted       = { start: number; end: number; booking_id: string | null }
export type PlanProblem  = { booking_ids: string[]; message: string }
export type ExistingRow  = {
  id              : string
  booking_id      : string | null
  seam_schedule_id: string | null
  starts_at       : string
  ends_at         : string
}

export type ScheduleDiff<R extends ExistingRow> = {
  finished : R[]                             // already over: bookkeeping only, nothing to send
  deletes  : R[]
  updates  : { row: R; wanted: Wanted }[]    // same stay, different end
  creates  : { wanted: Wanted; row: R | null }[]   // row = planned in a dry run, never sent
}

/** Milliseconds since epoch for any ISO format, or NaN. */
export const ms = (iso: string) => new Date(iso).getTime()

/** Merge overlapping date windows. Input must have string arrival/departure (DATE). */
export function mergeWindows(bookings: Array<{ arrival: string; departure: string; booking_id: string }>): StayWindow[] {
  if (bookings.length === 0) return []
  const sorted = [...bookings].sort((a, b) => a.arrival.localeCompare(b.arrival))
  const merged: StayWindow[] = []
  let cur: StayWindow = { arrival: sorted[0].arrival, departure: sorted[0].departure, booking_ids: [sorted[0].booking_id] }

  for (let i = 1; i < sorted.length; i++) {
    const b = sorted[i]
    if (b.arrival <= cur.departure) {
      if (b.departure > cur.departure) cur.departure = b.departure
      cur.booking_ids.push(b.booking_id)
    } else {
      merged.push(cur)
      cur = { arrival: b.arrival, departure: b.departure, booking_ids: [b.booking_id] }
    }
  }
  merged.push(cur)
  return merged
}

export function planWindows(
  windows: StayWindow[],
  o: { checkIn: string; checkOut: string; tz: string; warmupMinutes: number; bufferMinutes: number; now: number },
): { wanted: Wanted[]; problems: PlanProblem[] } {
  const wanted  : Wanted[]      = []
  const problems: PlanProblem[] = []
  let prevEnd: number | null = null

  for (const w of windows) {
    let checkIn: number, checkOut: number
    try {
      checkIn  = ms(localToUtc(w.arrival,   o.checkIn,  o.tz))
      checkOut = ms(localToUtc(w.departure, o.checkOut, o.tz))
    } catch {
      problems.push({ booking_ids: w.booking_ids, message: `cannot read the dates or times (${w.arrival} ${o.checkIn} to ${w.departure} ${o.checkOut})` })
      continue
    }
    if (checkOut <= checkIn) {
      if (checkIn > o.now || checkOut > o.now) {
        problems.push({ booking_ids: w.booking_ids, message: `check-out (${w.departure} ${o.checkOut}) is not after check-in (${w.arrival} ${o.checkIn})` })
      }
      continue
    }

    const end   = checkOut + o.bufferMinutes * 60_000
    let   start = checkIn  - o.warmupMinutes * 60_000
    if (prevEnd !== null && start < prevEnd) start = prevEnd   // never overlap the previous schedule
    if (end <= o.now || end <= start) continue                 // over, or fully covered by the previous one

    wanted.push({ start, end, booking_id: w.booking_ids[0] ?? null })
    prevEnd = end
  }
  return { wanted, problems }
}

export function diffSchedules<R extends ExistingRow>(
  existing: R[],
  wanted  : Wanted[],
  opts    : { now: number; live: boolean; heldBookingIds?: Set<string> },
): ScheduleDiff<R> {
  const { now, live } = opts
  const finished = existing.filter(r => ms(r.ends_at) <= now)
  const open     = existing
    .filter(r => ms(r.ends_at) > now)
    // A booking with unusable dates keeps whatever it has until the dates are fixed.
    .filter(r => !(r.booking_id && opts.heldBookingIds?.has(r.booking_id)))

  const unused = new Set(open)
  const pairs  = new Map<Wanted, R>()
  // Rows that exist on the device come first, so duplicates resolve to the real one.
  const take = (w: Wanted, test: (r: R) => boolean) => {
    const hit = [...unused].filter(test).sort((a, b) =>
      Number(!!b.seam_schedule_id) - Number(!!a.seam_schedule_id) || ms(b.starts_at) - ms(a.starts_at))[0]
    if (hit) { unused.delete(hit); pairs.set(w, hit) }
  }

  for (const w of wanted) take(w, r => ms(r.starts_at) === w.start)
  // Once a schedule is running its start no longer matters (an earlier back-to-back stay may
  // have dropped out of the window), so a running schedule belongs to the running stay.
  for (const w of wanted) if (!pairs.has(w) && w.start <= now) take(w, r => ms(r.starts_at) <= now)

  const diff: ScheduleDiff<R> = { finished, deletes: [...unused], updates: [], creates: [] }
  for (const w of wanted) {
    const row = pairs.get(w) ?? null
    if (!row || (live && !row.seam_schedule_id)) diff.creates.push({ wanted: w, row })
    else if (ms(row.ends_at) !== w.end)          diff.updates.push({ row, wanted: w })
  }
  return diff
}
