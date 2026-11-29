// Occupancy for alerting: an active booking, or check-in within the lead time (0 = active only).
// Intervals are half-open: occupied from (check-in - lead) up to, not including, check-out.

import { localToUtc } from "@/lib/thermostat/time"
import type { Stay } from "./types"

const HOUR_MS = 3_600_000

export function staysFromBookings(
  bookings: { property_id: string; arrival: string; departure: string }[],
  timesFor: (propertyId: string) => { checkIn: string; checkOut: string },
  tz      : string,
): Stay[] {
  return bookings.map(b => {
    const t = timesFor(b.property_id)
    return {
      checkInMs : Date.parse(localToUtc(b.arrival,   t.checkIn,  tz)),
      checkOutMs: Date.parse(localToUtc(b.departure, t.checkOut, tz)),
    }
  })
}

export type Occupancy = {
  occupied : boolean
  reason   : "active_booking" | "checkin_soon" | "vacant"
  sinceMs  : number        // when the current occupied/vacant state began; 0 if unknown
  checkInMs: number | null // check-in of the current stay
}

export function occupancyAt(stays: Stay[], atMs: number, leadHours: number): Occupancy {
  const lead = leadHours * HOUR_MS
  const merged: { start: number; end: number }[] = []
  for (const s of [...stays].sort((a, b) => a.checkInMs - b.checkInMs)) {
    const start = s.checkInMs - lead
    const last  = merged[merged.length - 1]
    if (last && start <= last.end) last.end = Math.max(last.end, s.checkOutMs)
    else merged.push({ start, end: s.checkOutMs })
  }

  const current = merged.find(m => m.start <= atMs && atMs < m.end)
  if (!current) {
    const lastEnd = merged.filter(m => m.end <= atMs).reduce((max, m) => Math.max(max, m.end), 0)
    return { occupied: false, reason: "vacant", sinceMs: lastEnd, checkInMs: null }
  }

  const active = stays
    .filter(s => s.checkInMs <= atMs && atMs < s.checkOutMs)
    .sort((a, b) => b.checkInMs - a.checkInMs)[0]
  const soon = stays
    .filter(s => s.checkInMs - lead <= atMs && atMs < s.checkInMs)
    .sort((a, b) => a.checkInMs - b.checkInMs)[0]

  return {
    occupied : true,
    reason   : active ? "active_booking" : "checkin_soon",
    sinceMs  : current.start,
    checkInMs: (active ?? soon)?.checkInMs ?? null,
  }
}
