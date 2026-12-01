// Which schedules should exist, and how they differ from the ones we have.
// Pure module. All times are compared as instants (ms), never as text: Postgres returns
// "2026-01-15T22:00:00+00:00" where JS produces "2026-01-15T22:00:00.000Z".

import { classifyGap, type GapClass, type SetbackSettings } from "./setback"
import { localToUtc } from "./time"

export type Wanted       = {
  start: number; end: number; booking_id: string | null; booking_ids: string[]
  ownEnd?: number   // where it would end if the setpoints were not kept through the gap after it
  stays?: { id: string; start: number; checkIn: number; checkOut: number }[]   // start = check-in minus warm-up
}

/**
 * Seam refuses schedules that touch (one ends exactly when the next starts); a one-minute gap is
 * accepted. Two minutes leaves a margin.
 */
export const SCHEDULE_GAP_MS = 2 * 60_000
/** A schedule this close to starting is left alone: it may be running by the time a delete arrives. */
const STARTING_SOON_MS = 2 * 60_000
/** A stay relies on a schedule that covers more than this much of it. */
const MIN_SHARE_MS = 60 * 60_000
/** Less than this is not "already there". */
const MIN_OVERLAP_MS = 10 * 60_000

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
  deletes  : R[]                             // not started and no stay needs it
  ends     : R[]                             // running and no stay needs it
  updates  : { row: R; start: number; end: number; wanted: Wanted; move: boolean }[]   // other end (move: other start too)
  creates  : { wanted: Wanted; row: R | null }[]   // row = saved here, not known to be on the device
}

/** Milliseconds since epoch for any ISO format, or NaN. */
export const ms = (iso: string) => new Date(iso).getTime()

/**
 * What has to be heated, as separate windows. Only stays that truly overlap (check-in before the
 * other's check-out) share a window; a same-day turnover is two windows.
 */
export function planWindows(
  bookings: Array<{ arrival: string; departure: string; booking_id: string }>,
  o: {
    checkIn: string; checkOut: string; tz: string; warmupMinutes: number; bufferMinutes: number; now: number
    setback   ?: Pick<SetbackSettings, "minGapHours" | "shallowGapHours">
    /** Close check-ins: their warm-up now, and the longest one that may be kept (see setback.ts). */
    near      ?: { withinMs: number; minutes: number; longestMinutes: number }
    keepStarts?: Map<string, number>   // booking → start of the schedule it already has
    horizon   ?: string                // arrivals from this date on only count for gaps
  },
): { wanted: Wanted[]; problems: PlanProblem[]; gap: GapClass } {
  const stays   : { id: string; arrival: string; checkIn: number; checkOut: number; start: number }[] = []
  const problems: PlanProblem[] = []

  for (const b of bookings) {
    let checkIn: number, checkOut: number
    try {
      checkIn  = ms(localToUtc(b.arrival,   o.checkIn,  o.tz))
      checkOut = ms(localToUtc(b.departure, o.checkOut, o.tz))
    } catch {
      problems.push({ booking_ids: [b.booking_id], message: `cannot read the dates or times (${b.arrival} ${o.checkIn} to ${b.departure} ${o.checkOut})` })
      continue
    }
    if (checkOut <= checkIn) {
      if (checkIn > o.now || checkOut > o.now) {
        problems.push({ booking_ids: [b.booking_id], message: `check-out (${b.departure} ${o.checkOut}) is not after check-in (${b.arrival} ${o.checkIn})` })
      }
      continue
    }
    let start = checkIn - o.warmupMinutes * 60_000
    if (o.near && checkIn > o.now && checkIn - o.now <= o.near.withinMs) {
      start = Math.min(start, checkIn - o.near.minutes * 60_000)
      const kept = o.keepStarts?.get(b.booking_id)
      if (kept !== undefined && kept < start && kept >= checkIn - o.near.longestMinutes * 60_000) start = kept
    }
    stays.push({ id: b.booking_id, arrival: b.arrival, checkIn, checkOut, start })
  }
  stays.sort((a, b) => a.checkIn - b.checkIn || a.id.localeCompare(b.id))

  const groups: { checkIn: number; checkOut: number; stays: typeof stays }[] = []
  for (const s of stays) {
    const g = groups[groups.length - 1]
    if (g && s.checkIn < g.checkOut) { g.stays.push(s); g.checkOut = Math.max(g.checkOut, s.checkOut) }
    else groups.push({ checkIn: s.checkIn, checkOut: s.checkOut, stays: [s] })
  }
  const warmup = o.warmupMinutes * 60_000
  // Gaps are measured with the saved warm-up, so the weather never changes what kind of gap it is.
  const gapAfter = (i: number) => (i + 1 < groups.length ? groups[i + 1].checkIn - warmup - groups[i].checkOut : null)
  const classOf  = (gapMs: number | null): GapClass => (o.setback ? classifyGap(gapMs, o.setback) : "deep")

  const all = groups.map((g, i) => ({
    start      : Math.min(...g.stays.map(s => s.start)),
    end        : g.checkOut + o.bufferMinutes * 60_000,
    booking_id : g.stays[0].id,
    booking_ids: g.stays.map(s => s.id),
    stays      : g.stays.map(({ id, checkIn, checkOut, start }) => ({ id, checkIn, checkOut, start })),
    hold       : classOf(gapAfter(i)) === "hold",
    beyond     : o.horizon !== undefined && g.stays[0].arrival >= o.horizon,
  }))

  // Keep the gap by ending the earlier schedule sooner, never by cutting the later stay's warm-up.
  // When the empty time is too short to set back, it is kept going up to the next one instead.
  const spaced: (Wanted & { beyond: boolean })[] = []
  for (const { hold, ...w } of [...all].reverse()) {
    const next = spaced[0]
    const last = next ? next.start - SCHEDULE_GAP_MS : Infinity
    const end  = next && hold ? last : Math.min(w.end, last)
    if (end > w.start) spaced.unshift(end > w.end ? { ...w, end, ownEnd: w.end } : { ...w, end })
  }

  // The gap that matters now: the one we are in, or the one after the stay that is under way.
  const n     = groups.findIndex(g => g.checkOut > o.now)
  const inGap = n >= 0 && all[n].start > o.now
  const gap   = n < 0 ? "deep" : inGap ? (n > 0 ? classOf(gapAfter(n - 1)) : "deep") : classOf(gapAfter(n))

  const wanted = spaced.filter(w => w.end > o.now && !w.beyond).map(({ beyond: _, ...w }) => w)
  return { wanted, problems, gap }
}

/**
 * Compares the schedules we have with the windows that have to be heated.
 *
 * A schedule belongs to the windows whose stays it covers today, whoever it was created for, and
 * keeps its place there: schedules never pass each other, only free edges move. If the stay it was
 * created for moves away, that stay gets another one and nobody else loses theirs.
 */
export function diffSchedules<R extends ExistingRow>(
  existing: R[],
  wanted  : Wanted[],              // sorted by start and apart, as planWindows returns them
  opts    : { now: number; live: boolean; heldBookingIds?: Set<string> },
): ScheduleDiff<R> {
  const { now, live } = opts
  const finished = existing.filter(r => ms(r.ends_at) <= now)
  const open     = existing
    .filter(r => ms(r.ends_at) > now)
    // A booking with unusable dates keeps whatever it has until the dates are fixed.
    .filter(r => !(r.booking_id && opts.heldBookingIds?.has(r.booking_id)))

  const at      = (r: R) => ms(r.starts_at)
  const pending = (r: R) => at(r) > now
  const real    = (r: R) => !live || !!r.seam_schedule_id      // exists on the device (dry run: in the plan)
  const reals   = open.filter(real).sort((a, b) => at(a) - at(b))
  const overlap = (r: R, from: number, to: number) => Math.min(ms(r.ends_at), to) - Math.max(at(r), from)
  const ownIdx  = (r: R) => r.booking_id ? wanted.findIndex(w => w.booking_ids.includes(r.booking_id!)) : -1

  // ── Who relies on what ──
  const relies  = new Map<R, Set<number>>()
  const covered = new Set<string>()                            // stays fully covered today
  wanted.forEach((w, i) => {
    for (const s of w.stays ?? []) {
      const from = Math.max(s.checkIn, now)
      if (s.checkOut <= from) { covered.add(s.id); continue }   // over: it needs nothing any more
      const over    = reals.filter(r => overlap(r, from, s.checkOut) > 0)
      const missing = s.checkOut - from - over.reduce((t, r) => t + overlap(r, from, s.checkOut), 0)
      if (missing > (SCHEDULE_GAP_MS + 30_000) * (over.length + 1)) continue
      covered.add(s.id)
      for (const r of over) {
        if (overlap(r, from, s.checkOut) <= MIN_SHARE_MS) continue
        // The end of a stay can lie inside the next one's warm-up; that is where its schedule belongs then.
        const j = overlap(r, w.start, w.end) > 0 ? i : wanted.findIndex(x => overlap(r, x.start, x.end) > 0)
        if (j >= 0) relies.set(r, (relies.get(r) ?? new Set()).add(j))
      }
    }
  })

  // ── Windows per schedule: first and last index (it covers everything between) ──
  const span  = new Map<R, [number, number]>()
  const rowsIn = (i: number) => reals.filter(r => { const s = span.get(r); return !!s && s[0] <= i && i <= s[1] })
  for (const r of reals) {
    const idx = [...(relies.get(r) ?? [])]
    if (idx.length === 0) continue
    const own = ownIdx(r)
    if (own >= 0 && overlap(r, wanted[own].start, wanted[own].end) > MIN_OVERLAP_MS) idx.push(own)
    span.set(r, [Math.min(...idx), Math.max(...idx)])
  }
  // Nobody relies on it: its own window if it is already there, else a free one it already overlaps.
  for (const r of reals) {
    if (span.has(r)) continue
    const own  = ownIdx(r)
    const here = wanted.map((w, i) => ({ i, size: overlap(r, w.start, w.end) })).filter(x => x.size > MIN_OVERLAP_MS)
    if (own >= 0 && here.some(x => x.i === own)) { span.set(r, [own, own]); continue }
    // Running for a window that needs heat now: it stays, whatever else that window has.
    const current = pending(r) ? undefined : here.find(x => wanted[x.i].start <= now)
    const free    = current ?? here.filter(x => rowsIn(x.i).length === 0).sort((a, b) => b.size - a.size)[0]
    if (free) span.set(r, [free.i, free.i])
  }
  // Left over: moved to its own stay's window, if that has none.
  const spare   = () => reals.filter(r => !span.has(r))
  wanted.forEach((_, i) => {
    const r = rowsIn(i).length === 0 ? spare().find(x => ownIdx(x) === i) : undefined
    if (r) span.set(r, [i, i])
  })

  const diff: ScheduleDiff<R> = { finished, deletes: [], ends: [], updates: [], creates: [] }

  // ── Edges ──
  for (const [r, [a, b]] of span) {
    const first = rowsIn(a)[0] === r
    const soon  = wanted[a].start <= now && at(r) <= now + STARTING_SOON_MS   // may follow the gap after a finished one
    // A running schedule that is only needed later is moved to then: one call, and the device falls back.
    const start = !first || soon || (!pending(r) && wanted[a].start <= now + STARTING_SOON_MS) ? at(r) : wanted[a].start
    const inB   = rowsIn(b)
    const next  = inB[inB.indexOf(r) + 1]
    const end   = next ? at(next) - SCHEDULE_GAP_MS : wanted[b].end
    if (end <= start) continue
    const move = start !== at(r)
    if (move || ms(r.ends_at) !== end) {
      const ws = wanted.slice(a, b + 1)
      diff.updates.push({ row: r, start, end, move, wanted: { ...ws[0], booking_ids: ws.flatMap(w => w.booking_ids) } })
    }
  }

  // ── Windows without a schedule ──
  const drafts = new Set(open.filter(r => !real(r)))
  wanted.forEach((w, i) => {
    if (rowsIn(i).length > 0) return
    // Already set back: a booking that made the gap short later does not heat it again early.
    if (w.ownEnd !== undefined && w.ownEnd <= now) return
    const row = [...drafts].find(r => ownIdx(r) === i) ?? [...drafts].find(r => at(r) === w.start) ?? null
    if (row) drafts.delete(row)
    diff.creates.push({ wanted: w, row })
  })

  // ── Not needed ──
  // A stay's schedule that ended up elsewhere is dropped only once the stay is fully covered by others.
  const drop = [...drafts, ...spare().filter(r => {
    const own = ownIdx(r)
    return own < 0 || !pending(r) || covered.has(r.booking_id!)
  })]
  diff.deletes = drop.filter(r => at(r) > now + (live ? STARTING_SOON_MS : 0))
  diff.ends    = drop.filter(r => !pending(r))
  return diff
}
