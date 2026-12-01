"use server"

import { revalidatePath } from "next/cache"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { THRESHOLD_FIELDS } from "@/lib/alerts/types"
import { loadSettingsMap } from "@/lib/thermostat/load"
import {
  effectiveClimate,
  guardSettingEntry,
  LIMIT_FIELDS,
  LIMIT_KEYS,
  MIN_GAP_SETTING,
  toNumOrNull,
  validateClimate,
  type OverrideKey,
} from "@/lib/thermostat/limits"

import { guardSetbackEntry, SETBACK_FIELDS, SETBACK_KEYS, validateSetback } from "@/lib/thermostat/setback"

type Result = { ok?: boolean; error?: string }

async function currentUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error("Unauthorized")
  const { data: profile } = await supabase.from("profiles").select("role, full_name").eq("id", user.id).single()
  return { id: user.id, role: profile?.role ?? null, name: profile?.full_name ?? user.email ?? "Unknown" }
}

async function requireAdmin() {
  const user = await currentUser()
  if (user.role !== "admin") throw new Error("Admin only")
  return user
}

const fail = (e: unknown): Result => ({ error: e instanceof Error ? e.message : "Unknown error" })

function refresh() {
  revalidatePath("/settings")
  revalidatePath("/alerts")
  revalidatePath("/operations/property-info")
}

// ── Alerts ───────────────────────────────────────────────────────────────────

export async function acknowledgeAlert(id: string): Promise<Result> {
  try {
    await requireAdmin()
    const admin = createAdminClient() as any
    const { data } = await admin.from("visible_alerts").select("id").eq("id", id).is("resolved_at", null).maybeSingle()
    if (!data) return { error: "Alert not found" }
    const { error } = await admin.from("alerts").update({ acknowledged_at: new Date().toISOString() }).eq("id", id)
    if (error) return { error: error.message }
    revalidatePath("/alerts")
    return { ok: true }
  } catch (e) { return fail(e) }
}

// ── Property location ────────────────────────────────────────────────────────

export async function savePropertyLocation(propertyId: string, latitude: string, longitude: string): Promise<Result> {
  try {
    const user = await currentUser()
    if (user.role !== "admin" && user.role !== "cleaner") return { error: "Forbidden" }

    const lat = toNumOrNull(latitude)
    const lon = toNumOrNull(longitude)
    if ((latitude.trim() && lat === null) || (longitude.trim() && lon === null)) return { error: "Latitude and longitude must be numbers" }
    if ((lat === null) !== (lon === null)) return { error: "Enter both latitude and longitude, or clear both" }
    if (lat !== null && Math.abs(lat) > 90) return { error: "Latitude must be between -90 and 90" }
    if (lon !== null && Math.abs(lon) > 180) return { error: "Longitude must be between -180 and 180" }

    const admin = createAdminClient() as any
    const { data: prop } = await admin.from("visible_properties").select("id, latitude, longitude").eq("id", propertyId).maybeSingle()
    if (!prop) return { error: "Property not found" }
    const { error } = await admin.from("properties").update({ latitude: lat, longitude: lon }).eq("id", propertyId)
    if (error) return { error: error.message }

    const text = (a: unknown, b: unknown) => (a == null || b == null ? null : `${a}, ${b}`)
    await admin.from("property_info_changelog").insert({
      property_id: propertyId, changed_by_id: user.id, changed_by_name: user.name,
      field_changed: "location", old_value: text(prop.latitude, prop.longitude), new_value: text(lat, lon),
    })
    revalidatePath("/operations/property-info")
    return { ok: true }
  } catch (e) { return fail(e) }
}

// ── Limits and bands ─────────────────────────────────────────────────────────

/** Per-property overrides. An empty value removes the override. */
export async function saveClimateOverrides(propertyId: string, input: Record<OverrideKey, string>): Promise<Result> {
  try {
    await requireAdmin()
    const patch = {} as Record<OverrideKey, number | null>
    for (const key of LIMIT_KEYS) {
      const raw = String(input[key] ?? "").trim()
      const n   = toNumOrNull(raw)
      if (raw && n === null) return { error: `${LIMIT_FIELDS[key].label} must be a number` }
      patch[key] = n
    }

    const admin    = createAdminClient()
    const settings = await loadSettingsMap(admin)
    const defaults = effectiveClimate(settings, null)
    const problem  = validateClimate(Object.fromEntries(
      LIMIT_KEYS.map(k => [k, patch[k] ?? defaults[k].value]),
    ) as Record<OverrideKey, number>)
    if (problem) return { error: problem }

    const db = admin as any
    const { data: prop } = await db.from("visible_properties").select("id").eq("id", propertyId).maybeSingle()
    if (!prop) return { error: "Property not found" }
    const { error } = await db.from("properties").update(patch).eq("id", propertyId)
    if (error) return { error: error.message }
    refresh()
    return { ok: true }
  } catch (e) { return fail(e) }
}

// ── Global defaults, thresholds and notifications ────────────────────────────

const HM = /^([01]\d|2[0-3]):[0-5]\d$/

/** Whitelisted keys only. An empty webhook secret leaves the saved one unchanged. */
export async function saveThermostatAlertSettings(entries: Record<string, string | boolean>): Promise<Result> {
  try {
    await requireAdmin()
    const limitSettings = new Map(LIMIT_KEYS.map(k => [LIMIT_FIELDS[k].setting, k]))
    const thresholds    = new Map(Object.values(THRESHOLD_FIELDS).map(f => [f.setting, f]))
    const setbackSettings = new Set(SETBACK_KEYS.map(k => SETBACK_FIELDS[k].setting))
    const values: Record<string, unknown> = {}

    for (const [key, raw] of Object.entries(entries)) {
      const text  = String(raw).trim()
      const guard = guardSettingEntry(key, text) ?? guardSetbackEntry(key, text)
      if (guard) return { error: guard }

      if (limitSettings.has(key) || key === MIN_GAP_SETTING || setbackSettings.has(key)) {
        values[key] = Number(text)
      } else if (thresholds.has(key)) {
        const f = thresholds.get(key)!
        const n = toNumOrNull(text)
        if (n === null || n < f.min || n > f.max) return { error: `${f.label} must be between ${f.min} and ${f.max} ${f.unit}` }
        values[key] = n
      } else if (key === "alerts_quiet_hours_start" || key === "alerts_quiet_hours_end") {
        if (!HM.test(text)) return { error: "Quiet hours must be HH:MM" }
        values[key] = text
      } else if (key === "alerts_notifications_enabled" || key === "thermostat_polling_enabled") {
        values[key] = text === "true"
      } else if (key === "alerts_email") {
        if (text && !text.includes("@")) return { error: "Alert email is not valid" }
        values[key] = text
      } else if (key === "seam_webhook_secret") {
        if (text) values[key] = text
      } else {
        return { error: `Unknown setting: ${key}` }
      }
    }

    const admin  = createAdminClient()
    const merged = { ...(await loadSettingsMap(admin)), ...values }
    const climate = effectiveClimate(merged, null)
    const problem = validateClimate(Object.fromEntries(LIMIT_KEYS.map(k => [k, climate[k].value])) as Record<OverrideKey, number>)
    if (problem) return { error: problem }
    const setbackProblem = validateSetback(merged)
    if (setbackProblem) return { error: setbackProblem }

    const freezeWarn = toNumOrNull(merged.alert_freeze_warning_f), freezeCrit = toNumOrNull(merged.alert_freeze_critical_f)
    if (freezeWarn !== null && freezeCrit !== null && freezeCrit > freezeWarn) return { error: "Freeze critical must not be above freeze warning" }
    const offWarn = toNumOrNull(merged.alert_offline_warning_minutes), offCrit = toNumOrNull(merged.alert_offline_critical_minutes)
    if (offWarn !== null && offCrit !== null && offCrit < offWarn) return { error: "Offline critical must not be sooner than offline warning" }

    for (const [key, value] of Object.entries(values)) {
      const { error } = await admin.from("app_settings").upsert({ key, value: value as any }, { onConflict: "key" })
      if (error) return { error: error.message }
    }
    refresh()
    return { ok: true }
  } catch (e) { return fail(e) }
}
