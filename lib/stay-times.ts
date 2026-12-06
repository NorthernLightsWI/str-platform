// Check-in and check-out times of a stay, as the thermostat planner and the alert engine use them.
// Pure (no I/O); used by lib/thermostat/reconcile.ts, lib/alerts/engine.ts, the Property Info page and tests.
//
// Where a property's times come from, first match wins:
//   1. property_operational_info.check_in_time / check_out_time   (set on Property Info)
//   2. app_settings default_checkin_time / default_checkout_time   (app-wide defaults)
//   3. the constants below                                         (only if the setting is missing)
// Times are local to the thermostat time zone (app_settings thermostat_timezone, America/Chicago).

import { LOCAL_TIMEZONE } from "./local-date"
import { localToUtc } from "./thermostat/time"

export const DEFAULT_CHECKIN_TIME  = "15:00:00"
export const DEFAULT_CHECKOUT_TIME = "10:00:00"

/** "15:00", "15:00:00", "3:00 PM" or "3 pm" -> "15:00:00"; anything else -> null. */
export function normalizeTime(v: unknown): string | null {
  if (typeof v !== "string") return null
  const s = v.trim().toLowerCase()
  let m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (m) {
    const [h, min, sec] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)]
    if (h > 23 || min > 59 || sec > 59) return null
    return [h, min, sec].map(n => String(n).padStart(2, "0")).join(":")
  }
  m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?$/)
  if (m) {
    const h12 = Number(m[1]), min = Number(m[2] ?? 0)
    if (h12 < 1 || h12 > 12 || min > 59) return null
    const h = (h12 % 12) + (m[3] === "p" ? 12 : 0)
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:00`
  }
  return null
}

/** "15:00:00" -> "3:00 PM". Unreadable -> the input as it is. */
export function formatTime12(v: unknown): string {
  const t = normalizeTime(v)
  if (!t) return String(v ?? "")
  const [h, m] = t.split(":").map(Number)
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`
}

/** "15:00:00" -> "15:00", for <input type="time">. */
export const toTimeInput = (v: unknown): string => (normalizeTime(v) ?? "").slice(0, 5)

const settingText = (v: unknown): string | null => normalizeTime(typeof v === "string" ? v : null)

/** The app-wide defaults from app_settings values (already JSON-parsed), else the constants. */
export function defaultStayTimes(settings: Record<string, unknown>): { checkIn: string; checkOut: string } {
  return {
    checkIn : settingText(settings.default_checkin_time)  ?? DEFAULT_CHECKIN_TIME,
    checkOut: settingText(settings.default_checkout_time) ?? DEFAULT_CHECKOUT_TIME,
  }
}

/** One property's times: its own row wins, then the app defaults. */
export function stayTimesFor(
  row     : { check_in_time?: unknown; check_out_time?: unknown } | null | undefined,
  defaults: { checkIn: string; checkOut: string },
): { checkIn: string; checkOut: string; fromDefaults: { checkIn: boolean; checkOut: boolean } } {
  const ci = normalizeTime(row?.check_in_time), co = normalizeTime(row?.check_out_time)
  return {
    checkIn : ci ?? defaults.checkIn,
    checkOut: co ?? defaults.checkOut,
    fromDefaults: { checkIn: !ci, checkOut: !co },
  }
}

// ── Property Info saves ─────────────────────────────────────────────────────

export const STAY_TIME_COLUMNS = ["check_in_time", "check_out_time"] as const

/**
 * What a Property Info section save sends to property_operational_info. The general save never
 * carries the times (only the times save does), so editing Wi-Fi or trash days cannot change them.
 * When the property has no row yet, the row is created with the app defaults, not the column defaults.
 */
export function propertyInfoPayload(
  propertyId: string,
  data      : Record<string, unknown>,
  rowExists : boolean,
  defaults  : { checkIn: string; checkOut: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data)) {
    if ((STAY_TIME_COLUMNS as readonly string[]).includes(k) || k === "property_id") continue
    out[k] = v
  }
  out.property_id = propertyId
  if (!rowExists) { out.check_in_time = defaults.checkIn; out.check_out_time = defaults.checkOut }
  return out
}

/** Check a times save. Returns the values to store, or an error in plain words. */
export function stayTimesUpdate(checkIn: unknown, checkOut: unknown): { check_in_time: string; check_out_time: string } | { error: string } {
  const ci = normalizeTime(checkIn), co = normalizeTime(checkOut)
  if (!ci) return { error: "Check-in time is not a valid time" }
  if (!co) return { error: "Check-out time is not a valid time" }
  return { check_in_time: ci, check_out_time: co }
}

// ── Instants and display ────────────────────────────────────────────────────

/** When a local date + time happens where the properties are (America/Chicago), as a UTC ISO string. Right across daylight-saving changes. */
export function stayInstant(ymd: string, time: string, tz: string = LOCAL_TIMEZONE): string {
  return localToUtc(ymd, normalizeTime(time) ?? time, tz)
}

/** An instant as local clock time where the properties are, e.g. "3:00 PM". Never UTC. */
export function formatLocalTime(iso: string, tz: string = LOCAL_TIMEZONE): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz })
}

/** Each property's times: its own row if it has one, else the app defaults. */
export function stayTimesLookup(
  rows    : { property_id: string; check_in_time?: unknown; check_out_time?: unknown }[],
  defaults: { checkIn: string; checkOut: string },
): (propertyId: string) => { checkIn: string; checkOut: string } {
  const byId = new Map(rows.map(r => [r.property_id, r]))
  return id => { const t = stayTimesFor(byId.get(id), defaults); return { checkIn: t.checkIn, checkOut: t.checkOut } }
}
