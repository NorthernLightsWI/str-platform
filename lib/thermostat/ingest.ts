// Telemetry ingestion: Seam webhook events and provider polling. Read-only towards devices.

import { getOutdoorTempF } from "@/lib/weather"
import { toNumOrNull } from "./limits"
import type { Admin } from "./load"
import type { ThermostatProvider } from "./provider"

export const HANDLED_EVENTS = [
  "thermostat.manually_adjusted",
  "thermostat.temperature_changed",
  "thermostat.climate_preset_activated",
  "device.connected",
  "device.disconnected",
] as const

export type WebhookEvent = { event_id: string; event_type: string; device_id?: string; occurred_at?: string } & Record<string, unknown>

type ReadingFields = {
  indoor_temp_f?: number | null
  heat_set_f   ?: number | null
  cool_set_f   ?: number | null
  mode         ?: string | null
  online       ?: boolean | null
}

function fahrenheit(event: WebhookEvent, base: string): number | null {
  const f = toNumOrNull(event[`${base}_fahrenheit`])
  if (f !== null) return f
  const c = toNumOrNull(event[`${base}_celsius`])
  return c === null ? null : Math.round((c * 9 / 5 + 32) * 100) / 100
}

/** Map an event to reading fields. null = handled, but it carries no measurement. */
export function readingFromEvent(event: WebhookEvent): ReadingFields | null {
  switch (event.event_type) {
    case "thermostat.manually_adjusted":
      return {
        heat_set_f: fahrenheit(event, "heating_set_point"),
        cool_set_f: fahrenheit(event, "cooling_set_point"),
        mode      : typeof event.hvac_mode_setting === "string" ? event.hvac_mode_setting : null,
        online    : event.method === "external" ? true : null,
      }
    case "thermostat.temperature_changed":
      return { indoor_temp_f: fahrenheit(event, "temperature"), online: true }
    case "device.connected":
      return { online: true }
    case "device.disconnected":
      return { online: false }
    default:
      return null   // climate_preset_activated names a preset but has no setpoints
  }
}

export type IngestDeps = {
  now    ?: Date
  outdoor?: (lat: number | null, lon: number | null) => Promise<number | null>
}

export type IngestStatus = "stored" | "duplicate" | "ignored"

async function outdoorFor(admin: Admin, propertyId: string, deps: IngestDeps): Promise<number | null> {
  const { data } = await (admin as any).from("visible_properties").select("latitude, longitude").eq("id", propertyId).maybeSingle()
  const outdoor  = deps.outdoor ?? ((lat, lon) => getOutdoorTempF(lat, lon))
  return outdoor(toNumOrNull(data?.latitude), toNumOrNull(data?.longitude))
}

/**
 * Store one verified webhook event. Idempotent by event_id: the reading and the event row both
 * have a unique external_event_id, and the event row is written last, so a delivery that fails
 * half-way is completed by Seam's retry without duplicating anything.
 */
export async function ingestSeamEvent(admin: Admin, event: WebhookEvent, deps: IngestDeps = {}): Promise<IngestStatus> {
  const db = admin as any
  if (!(HANDLED_EVENTS as readonly string[]).includes(event.event_type) || !event.device_id) return "ignored"

  const { data: thermostat, error: tErr } = await db
    .from("visible_thermostats").select("id, property_id").eq("seam_device_id", event.device_id).maybeSingle()
  if (tErr) throw new Error(`thermostat lookup failed: ${tErr.message}`)
  if (!thermostat) return "ignored"   // unassigned device or hidden property

  const { data: seen, error: sErr } = await db
    .from("visible_thermostat_events").select("id").eq("external_event_id", event.event_id).maybeSingle()
  if (sErr) throw new Error(`event lookup failed: ${sErr.message}`)
  if (seen) return "duplicate"

  // Never trust a timestamp from the future: it would hide every later reading.
  const now        = deps.now ?? new Date()
  const occurredMs = event.occurred_at ? Date.parse(event.occurred_at) : NaN
  const recordedAt = new Date(Number.isFinite(occurredMs) ? Math.min(occurredMs, now.getTime()) : now.getTime()).toISOString()

  const fields = readingFromEvent(event)
  if (fields) {
    const { error } = await db.from("thermostat_readings").upsert(
      {
        thermostat_id: thermostat.id, recorded_at: recordedAt, ...fields,
        outdoor_temp_f: await outdoorFor(admin, thermostat.property_id, deps),
        source: "webhook", external_event_id: event.event_id,
      },
      { onConflict: "external_event_id", ignoreDuplicates: true },
    )
    if (error) throw new Error(`reading insert failed: ${error.message}`)

    if (fields.online === true) {
      await db.from("thermostats").update({ last_seen: recordedAt }).eq("id", thermostat.id)
    }
  }

  const { error: eErr } = await db.from("thermostat_events").upsert(
    {
      property_id: thermostat.property_id, thermostat_id: thermostat.id, occurred_at: recordedAt,
      action: event.event_type, request: event, response: { guest_override_action: "log" },
      source: "webhook", external_event_id: event.event_id,
    },
    { onConflict: "external_event_id", ignoreDuplicates: true },
  )
  if (eErr) throw new Error(`event insert failed: ${eErr.message}`)
  return "stored"
}

/** Poll every visible thermostat on an active property through the provider and store readings. */
export async function pollThermostats(
  admin   : Admin,
  provider: ThermostatProvider,
  source  : "poll" | "sim",
  deps    : IngestDeps = {},
): Promise<{ stored: number; errors: string[] }> {
  const db  = admin as any
  const out = { stored: 0, errors: [] as string[] }
  const now = (deps.now ?? new Date()).toISOString()

  const { data: props, error: pErr } = await db.from("visible_properties").select("id").eq("is_active", true)
  if (pErr) throw new Error(`property lookup failed: ${pErr.message}`)
  const { data: thermostats, error: tErr } = await db
    .from("visible_thermostats").select("id, property_id, seam_device_id").in("property_id", (props ?? []).map((p: any) => p.id))
  if (tErr) throw new Error(`thermostat lookup failed: ${tErr.message}`)
  if (!thermostats || thermostats.length === 0) return out

  const results = await provider.poll(thermostats.map((t: any) => t.seam_device_id))
  for (const r of results) {
    const t = thermostats.find((x: any) => x.seam_device_id === r.seam_device_id)
    if (!t) continue
    if (!r.ok) { out.errors.push(`${r.seam_device_id}: ${r.error}`); continue }
    const s = r.state
    // An offline device reports cached values; store only the fact that it is offline.
    const { error } = await db.from("thermostat_readings").insert({
      thermostat_id : t.id,
      recorded_at   : now,
      indoor_temp_f : s.online ? s.indoor_temp_fahrenheit       : null,
      heat_set_f    : s.online ? s.heating_set_point_fahrenheit : null,
      cool_set_f    : s.online ? s.cooling_set_point_fahrenheit : null,
      mode          : s.online ? s.hvac_mode_setting            : null,
      is_heating    : s.online ? s.is_heating                   : null,
      is_cooling    : s.online ? s.is_cooling                   : null,
      humidity      : s.online ? s.relative_humidity_pct        : null,
      online        : s.online,
      outdoor_temp_f: await outdoorFor(admin, t.property_id, deps),
      source,
    })
    if (error) { out.errors.push(`${r.seam_device_id}: ${error.message}`); continue }
    if (s.online) await db.from("thermostats").update({ last_seen: now }).eq("id", t.id)
    out.stored++
  }
  return out
}
