// Local date + time → UTC conversion shared by reconcile and the alerts engine.

function parseTime(timeStr: string): { hours: number; minutes: number } {
  const [h, m] = timeStr.split(":").map(Number)
  return { hours: h, minutes: m }
}

export function getUtcOffsetMs(date: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone : tz,
    year     : "numeric",
    month    : "2-digit",
    day      : "2-digit",
    hour     : "2-digit",
    minute   : "2-digit",
    second   : "2-digit",
    hourCycle: "h23",   // hour12:false can print midnight as "24" and shift the date
  }).formatToParts(date)

  const get = (type: string) => parseInt(parts.find(p => p.type === type)?.value ?? "0", 10)
  const localAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"))
  return localAsUtc - Math.floor(date.getTime() / 1000) * 1000
}

/** Build a UTC ISO string from a local date + time + IANA timezone. */
export function localToUtc(dateStr: string, timeStr: string, tz: string): string {
  const { hours, minutes } = parseTime(timeStr)
  const naive = new Date(`${dateStr}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00Z`)
  // The offset is looked up at the naive instant, then again at the result so DST days are right.
  const first = naive.getTime() - getUtcOffsetMs(naive, tz)
  return new Date(naive.getTime() - getUtcOffsetMs(new Date(first), tz)).toISOString()
}

/** Minutes after local midnight. */
export function localMinutes(date: Date, tz: string): number {
  const local = new Date(date.getTime() + getUtcOffsetMs(date, tz))
  return local.getUTCHours() * 60 + local.getUTCMinutes()
}
