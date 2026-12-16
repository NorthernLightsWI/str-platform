// DB side of the alerts engine: load contexts from visible_* views, evaluate, store, notify.

import { createAdminClient } from "@/lib/supabase/admin"
import { getOutdoorTempF } from "@/lib/weather"
import { minGapOf, toNumOrNull, type SettingsMap } from "@/lib/thermostat/limits"
import { loadClimateConfig, type Admin } from "@/lib/thermostat/load"
import { setbackFrom } from "@/lib/thermostat/setback"
import { staysFromBookings } from "./occupancy"
import { evaluateThermostat, isEligible } from "./rules"
import { syncAlerts, type AlertStore, type SyncSummary } from "./sync"
import { notifyCriticalAlerts } from "./notify"
import { DEFAULT_CHECKIN_TIME, DEFAULT_CHECKOUT_TIME } from "@/lib/stay-times"
import {
  thresholdsFrom,
  type EvaluatedAlert,
  type OpenAlert,
  type Reading,
  type ThermostatContext,
} from "./types"

const DAY_MS       = 86_400_000
const READING_HOURS = 26   // longest rule window is 24 h

export type EngineDeps = {
  admin  ?: Admin
  now    ?: Date
  outdoor?: (lat: number | null, lon: number | null) => Promise<number | null>
}

/** Throws with context, so a failed query is never mistaken for "no rows". */
async function rows<T = any>(what: string, query: PromiseLike<{ data: any; error: any }>): Promise<T[]> {
  const { data, error } = await query
  if (error) throw new Error(`Could not load ${what}: ${error.message}`)
  return (data ?? []) as T[]
}

export function toReading(r: any): Reading {
  return {
    recorded_at   : r.recorded_at,
    indoor_temp_f : toNumOrNull(r.indoor_temp_f),
    heat_set_f    : toNumOrNull(r.heat_set_f),
    cool_set_f    : toNumOrNull(r.cool_set_f),
    mode          : r.mode ?? null,
    is_heating    : r.is_heating ?? null,
    is_cooling    : r.is_cooling ?? null,
    humidity      : toNumOrNull(r.humidity),
    online        : r.online ?? null,
    outdoor_temp_f: toNumOrNull(r.outdoor_temp_f),
    source        : r.source,
  }
}

const str = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v : fallback)

export async function loadContexts(
  admin   : Admin,
  now     : Date,
  outdoor : (lat: number | null, lon: number | null) => Promise<number | null>,
): Promise<{ contexts: ThermostatContext[]; settings: SettingsMap }> {
  const db = admin as any

  // All visible properties (inactive included, for group membership); rules run on active ones only.
  const props = await rows("properties", db.from("visible_properties")
    .select("id, internal_name, external_name, parent_property_id, is_active, is_hidden, latitude, longitude"))
  const byId    = new Map<string, any>(props.map((p: any) => [p.id, p]))
  const unitOf  = (p: any): string => p.parent_property_id ?? p.id
  const members = new Map<string, string[]>()
  for (const p of props) members.set(unitOf(p), [...(members.get(unitOf(p)) ?? []), p.id])

  const eligibleIds = props.filter(isEligible).map((p: any) => p.id)
  const { settings, climateFor } = await loadClimateConfig(admin, eligibleIds)
  if (eligibleIds.length === 0) return { contexts: [], settings }

  const day = (offset: number) => new Date(now.getTime() + offset * DAY_MS).toISOString().slice(0, 10)
  const [thermostats, propSettings, schedules, bookings, poi] = await Promise.all([
    rows("thermostats",          db.from("visible_thermostats").select("id, property_id, label").in("property_id", eligibleIds)),
    rows("thermostat settings",  db.from("visible_thermostat_settings").select("*").in("property_id", eligibleIds)),
    rows("thermostat schedules", db.from("visible_thermostat_schedules").select("thermostat_id, starts_at, ends_at, status")
      .in("status", ["planned", "active"]).lte("starts_at", now.toISOString()).gt("ends_at", now.toISOString())),
    rows("bookings", db.from("visible_bookings").select("property_id, arrival, departure")
      .neq("status", "cancelled").eq("is_block", false).lte("arrival", day(2)).gte("departure", day(-2))),
    rows("check-in times", db.from("visible_property_operational_info").select("property_id, check_in_time, check_out_time")),
  ])

  const tz      = str(settings.thermostat_timezone, "America/Chicago")
  const poiById = new Map<string, any>(poi.map((p: any) => [p.property_id, p]))
  const timesFor = (id: string) => ({
    checkIn : str(poiById.get(id)?.check_in_time,  str(settings.default_checkin_time,  DEFAULT_CHECKIN_TIME)),
    checkOut: str(poiById.get(id)?.check_out_time, str(settings.default_checkout_time, DEFAULT_CHECKOUT_TIME)),
  })
  const settingsByProp = new Map<string, any>(propSettings.map((s: any) => [s.property_id, s]))
  const thresholds     = thresholdsFrom(settings)
  const since          = new Date(now.getTime() - READING_HOURS * 3_600_000).toISOString()

  const contexts = await Promise.all(thermostats.map(async (t: any): Promise<ThermostatContext> => {
    const prop   = byId.get(t.property_id)
    const unitId = unitOf(prop)
    const group  = members.get(unitId) ?? [prop.id]
    const place  = prop.latitude != null && prop.longitude != null ? prop : byId.get(unitId)

    const [recent, lastOnline, adjustments, outdoorTempF, applied] = await Promise.all([
      // Newest first so the row cap can only drop the oldest samples.
      rows("readings", db.from("visible_thermostat_readings").select("*").eq("thermostat_id", t.id)
        .gte("recorded_at", since).lte("recorded_at", now.toISOString()).order("recorded_at", { ascending: false }).limit(1000)),
      rows("last contact", db.from("visible_thermostat_readings").select("recorded_at").eq("thermostat_id", t.id)
        .eq("online", true).lte("recorded_at", now.toISOString()).order("recorded_at", { ascending: false }).limit(1)),
      rows("adjustments", db.from("visible_thermostat_events").select("occurred_at, request").eq("thermostat_id", t.id)
        .eq("action", "thermostat.manually_adjusted").gte("occurred_at", since).order("occurred_at", { ascending: false }).limit(500)),
      outdoor(toNumOrNull(place?.latitude), toNumOrNull(place?.longitude)),
      rows("applied presets", db.from("visible_thermostat_events").select("response, occurred_at").eq("thermostat_id", t.id)
        .eq("action", "presets_applied").order("occurred_at", { ascending: false }).limit(1)),
    ])

    return {
      thermostat     : { id: t.id, label: t.label },
      property       : { id: prop.id, name: prop.internal_name || prop.external_name, is_active: prop.is_active, is_hidden: prop.is_hidden },
      unitId,
      grouped        : group.length > 1 || !!prop.parent_property_id,
      readings       : recent.map(toReading).reverse(),
      lastOnlineAt   : (lastOnline[0] as any)?.recorded_at ?? null,
      // Changes made through Seam are ours, not a guest's.
      adjustments    : adjustments.filter((e: any) => e.request?.method !== "seam").map((e: any) => e.occurred_at).reverse(),
      lastAdjustment : adjustments[0] ? {
        at    : (adjustments[0] as any).occurred_at,
        method: typeof (adjustments[0] as any).request?.method === "string" ? (adjustments[0] as any).request.method : null,
        heat_f: toNumOrNull((adjustments[0] as any).request?.heating_set_point_fahrenheit),
        mode  : typeof (adjustments[0] as any).request?.hvac_mode_setting === "string" ? (adjustments[0] as any).request.hvac_mode_setting : null,
      } : null,
      timezone       : tz,
      outdoorTempF,
      stays          : staysFromBookings(bookings.filter((b: any) => group.includes(b.property_id)), timesFor, tz),
      activeSchedules: schedules.filter((s: any) => s.thermostat_id === t.id),
      settings       : settingsByProp.get(prop.id) ?? null,
      climate        : climateFor(prop.id),
      minGapF        : minGapOf(settings),
      setback        : setbackFrom(settings),
      vacantPreset   : (applied[0] as any)?.response?.fallback === "vacant_shallow" ? "vacant_shallow" : "vacant",
      thresholds,
    }
  }))

  return { contexts, settings }
}

export class SupabaseAlertStore implements AlertStore {
  constructor(private admin: Admin) {}

  async listOpen(): Promise<OpenAlert[]> {
    return rows<OpenAlert>("open alerts", (this.admin as any).from("visible_alerts").select("*").is("resolved_at", null).limit(1000))
  }

  async open(row: Omit<OpenAlert, "id" | "acknowledged_at" | "notified_at">) {
    const { error } = await (this.admin as any).from("alerts").insert(row)
    // 23505: another evaluation opened it first — exactly what dedupe_key is for.
    if (error && error.code !== "23505") throw new Error(`Could not open alert: ${error.message}`)
  }

  async update(id: string, patch: Record<string, unknown>) {
    const { error } = await (this.admin as any).from("alerts").update(patch).eq("id", id).is("resolved_at", null)
    if (error) throw new Error(`Could not update alert: ${error.message}`)
  }

  async resolve(id: string, at: string) {
    const { error } = await (this.admin as any).from("alerts").update({ resolved_at: at }).eq("id", id).is("resolved_at", null)
    if (error) throw new Error(`Could not resolve alert: ${error.message}`)
  }
}

export type EvaluationResult = SyncSummary & { thermostats: number; emailsSent: number; emailErrors: string[] }

/** Evaluate every eligible thermostat. Reads telemetry and writes alert rows; never touches a device. */
export async function evaluateAlerts(deps: EngineDeps = {}): Promise<EvaluationResult> {
  const admin   = deps.admin ?? createAdminClient()
  const now     = deps.now ?? new Date()
  const outdoor = deps.outdoor ?? ((lat, lon) => getOutdoorTempF(lat, lon))

  const { contexts, settings } = await loadContexts(admin, now, outdoor)
  const evaluated: EvaluatedAlert[] = contexts.flatMap(c => evaluateThermostat(c, now))
  const store   = new SupabaseAlertStore(admin)
  const summary = await syncAlerts(store, evaluated, now, { full: true })
  const email   = await notifyCriticalAlerts(admin, settings, await store.listOpen(), now)

  return { ...summary, thermostats: contexts.length, emailsSent: email.sent, emailErrors: email.errors }
}

