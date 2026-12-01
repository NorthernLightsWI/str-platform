// Calendar dates (YYYY-MM-DD) in the portfolio's own time zone. Pure and client-safe.

export const LOCAL_TIMEZONE = "America/Chicago"

/** Today where the properties are, whatever the server's or browser's time zone. */
export function todayLocal(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: LOCAL_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now)
  const get = (type: string) => parts.find(p => p.type === type)!.value
  return `${get("year")}-${get("month")}-${get("day")}`
}

/** A real calendar date, not just the right shape. */
export function isYmd(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const d = new Date(v + "T00:00:00Z")
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
}

// Plain dates are handled in UTC, where every day has 24 hours, so daylight saving never shifts one.
export function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(ymd + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10)
}

/** Positive when `to` is after `from`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000)
}
