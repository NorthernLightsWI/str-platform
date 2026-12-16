// Dry run (default, Seam GETs and database reads only):
//   npx tsx scripts/cleanup-morrison-thermostat.ts
// Apply (two Seam writes, then two database updates):
//   npx tsx scripts/cleanup-morrison-thermostat.ts --apply
//
// Undoes what the first live reconcile run (Dec 15, 2026, 12:00 PM) left on the 309 Morrison (Unit 1)
// "Basement" thermostat, which runs the furnace for the whole building and must stay at 68°F:
//   1. fallback preset Vacant (shallow) 62°F  ->  Occupied 68°F heat
//      Seam has no way to unset a fallback (set_fallback_climate_preset requires a preset key), and
//      deleting the preset that is the fallback is undocumented. Pointing the fallback at Occupied
//      68°F heat means anything that ends puts the furnace back to 68°F.
//   2. delete the app's schedule Dec 16 12:00 PM -> Dec 21 10:00 AM (Maria Vazquez)
// The fallback is changed first, so if the delete fails nothing can fall back to 62°F.
//
// Refuses any device other than fc848c03-4dab-4936-93f6-2353520efac8. Uses the Seam key saved in
// the database (app_settings.seam_api_key), never prints it. --apply also refuses while the next
// reconcile run would write to this thermostat again (Automatic mode, enabled, dry-run off, master
// on): switch it to Fixed temperature first.

import { describeError, SEAM_ENDPOINT } from "./lib/seam-sandbox"
import { isFixedMode } from "../lib/thermostat/control-mode"
import { isAutomationEnabled } from "../lib/app-settings"

export const DEVICE_ID     = "fc848c03-4dab-4936-93f6-2353520efac8"
export const SCHEDULE_ID   = "8b042bac-605b-4b92-9eda-1d912b103e5c"
export const PROPERTY_NAME = "309 Morrison (Unit 1) - Weekly"
export const TARGET        = { preset: "occupied", heatF: 68, mode: "heat" }

export class CleanupRefusal extends Error {}

export type SeamCall = (method: "GET" | "POST", path: string, body?: Record<string, unknown>) => Promise<any>
export type Deps = {
  apply : boolean
  device: string | null          // --device, if given
  seam  : SeamCall
  db    : any                    // Supabase client (service role)
  log   : (line: string) => void
  now  ?: Date
  wait ?: (ms: number) => Promise<void>
}

const central = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—"

async function one(what: string, q: PromiseLike<{ data: any; error: any }>) {
  const { data, error } = await q
  if (error) throw new Error(`Could not read ${what}: ${error.message}`)
  return data
}

/** Returns the number of Seam writes made (0 on a dry run). Throws CleanupRefusal when it must not run. */
export async function runCleanup(d: Deps): Promise<{ writes: number; planned: string[] }> {
  if (d.device !== null && d.device !== DEVICE_ID) {
    throw new CleanupRefusal(`Refusing: this script only works on ${DEVICE_ID} (309 Morrison basement), not ${d.device}`)
  }
  const wait = d.wait ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  d.log(`Morrison basement thermostat cleanup: ${d.apply ? "APPLY" : "DRY RUN (Seam GETs and database reads only)"}`)

  // ── Database: is this the Morrison thermostat, and will reconcile leave it alone? ──
  const thermostat = await one("thermostat", d.db.from("thermostats").select("id, property_id, label, seam_device_id").eq("seam_device_id", DEVICE_ID).maybeSingle())
  if (!thermostat) throw new CleanupRefusal(`Refusing: ${DEVICE_ID} is not assigned to a property in the database`)
  const property = await one("property", d.db.from("properties").select("id, internal_name, external_name").eq("id", thermostat.property_id).maybeSingle())
  const propName = property?.internal_name || property?.external_name
  if (propName !== PROPERTY_NAME) throw new CleanupRefusal(`Refusing: ${DEVICE_ID} belongs to "${propName}", expected "${PROPERTY_NAME}"`)
  const settings = await one("thermostat settings", d.db.from("thermostat_settings").select("*").eq("property_id", thermostat.property_id).maybeSingle())
  const master   = await one("master switch", d.db.from("app_settings").select("value").eq("key", "thermostat_automation_enabled").maybeSingle())
  const fixed    = isFixedMode(settings)
  const reconcileWrites = !fixed && !!settings?.enabled && settings?.dry_run === false && isAutomationEnabled(master?.value)
  d.log(`Property: ${propName}; app mode: ${fixed ? "Fixed temperature (monitor only)" : "Automatic"}; enabled=${settings?.enabled} dry_run=${settings?.dry_run}; master ${isAutomationEnabled(master?.value) ? "on" : "off"}`)
  d.log(reconcileWrites
    ? "WARNING: the next reconcile run would write to this thermostat again (re-create the schedule, set the fallback back). Switch it to Fixed temperature first."
    : "Reconcile will not write to this thermostat.")

  // ── Seam (GET): workspace, device, presets, schedules ──
  const ws = (await d.seam("GET", "/workspaces/get"))?.workspace
  d.log(`Seam workspace: ${ws?.name ?? "?"} (${ws?.is_sandbox ? "sandbox" : "production"})`)
  const device = (await d.seam("GET", `/devices/get?device_id=${DEVICE_ID}`))?.device
  if (device?.device_id !== DEVICE_ID) throw new CleanupRefusal(`Refusing: Seam returned a different device (${device?.device_id ?? "none"})`)
  const p        = device.properties ?? {}
  const presets  = (p.available_climate_presets ?? []) as any[]
  const fallback = p.fallback_climate_preset_key ?? null
  const cur      = p.current_climate_setting ?? {}
  d.log(`Device: "${device.display_name}" online=${p.online}; now ${cur.hvac_mode_setting} ${cur.heating_set_point_fahrenheit ?? "—"}°F (${cur.display_name ?? "—"}), indoor ${p.temperature_fahrenheit ?? "—"}°F`)
  d.log(`Presets: ${presets.map(x => `${x.climate_preset_key} ${x.hvac_mode_setting} ${x.heating_set_point_fahrenheit ?? "—"}/${x.cooling_set_point_fahrenheit ?? "—"}`).join("; ") || "none"}`)
  d.log(`Fallback preset: ${fallback ?? "none"}`)

  const schedules = ((await d.seam("GET", `/thermostats/schedules/list?device_id=${DEVICE_ID}`))?.thermostat_schedules ?? []) as any[]
  for (const s of schedules) d.log(`Schedule on device: ${s.thermostat_schedule_id} "${s.name}" ${s.climate_preset_key} ${central(s.starts_at)} -> ${central(s.ends_at)}`)
  if (schedules.length === 0) d.log("Schedules on device: none")

  // ── Plan ──
  const planned: string[] = []
  const occupied = presets.find(x => x.climate_preset_key === TARGET.preset)
  if (fallback !== TARGET.preset) {
    if (!occupied || occupied.hvac_mode_setting !== TARGET.mode || Number(occupied.heating_set_point_fahrenheit) !== TARGET.heatF) {
      throw new CleanupRefusal(`Refusing: the "${TARGET.preset}" preset is not ${TARGET.heatF}°F ${TARGET.mode} on the device, so it cannot be the fallback. Nothing was written.`)
    }
    planned.push(`set fallback preset ${fallback ?? "none"} -> ${TARGET.preset} (${TARGET.heatF}°F ${TARGET.mode})`)
  } else {
    d.log(`Fallback is already ${TARGET.preset}: nothing to change.`)
  }
  const target = schedules.find(s => s.thermostat_schedule_id === SCHEDULE_ID)
  if (target) {
    if (target.device_id && target.device_id !== DEVICE_ID) throw new CleanupRefusal("Refusing: the schedule belongs to another device")
    planned.push(`delete schedule ${SCHEDULE_ID} "${target.name}" ${central(target.starts_at)} -> ${central(target.ends_at)}`)
  } else {
    d.log(`Schedule ${SCHEDULE_ID} is not on the device: nothing to delete.`)
  }
  const others = schedules.filter(s => s.thermostat_schedule_id !== SCHEDULE_ID)
  if (others.length) d.log(`Left alone: ${others.length} other schedule(s) listed above.`)

  d.log(planned.length ? `Would do (${planned.length} Seam write${planned.length > 1 ? "s" : ""}, about ${planned.length * 5} credits):` : "Nothing to do.")
  for (const [i, line] of planned.entries()) d.log(`  ${i + 1}. ${line}`)
  d.log("Then in the database: mark the app's schedule row cancelled and log both changes as manual events.")

  if (!d.apply) { d.log("Dry run: nothing was written. Run with --apply to make these changes."); return { writes: 0, planned } }
  if (planned.length === 0) return { writes: 0, planned }
  if (reconcileWrites) throw new CleanupRefusal("Refusing --apply: reconcile would undo this on its next run. Switch the property to Fixed temperature (or dry-run on) first. Nothing was written.")

  // ── Apply: fallback first, then the schedule ──
  let writes = 0
  const event = (action: string, request: unknown, response: unknown) =>
    d.db.from("thermostat_events").insert({ property_id: thermostat.property_id, thermostat_id: thermostat.id, action, request, response, source: "manual" })
  if (fallback !== TARGET.preset) {
    const body = { device_id: DEVICE_ID, climate_preset_key: TARGET.preset }
    const res  = await d.seam("POST", "/thermostats/set_fallback_climate_preset", body); writes++
    await event("cleanup_set_fallback", { ...body, from: fallback }, { action_attempt: res?.action_attempt?.status ?? "ok" })
    d.log(`Fallback set to ${TARGET.preset}.`)
  }
  if (target) {
    const body = { thermostat_schedule_id: SCHEDULE_ID }
    await d.seam("POST", "/thermostats/schedules/delete", body); writes++
    const { error } = await d.db.from("thermostat_schedules").update({ status: "cancelled" }).eq("seam_schedule_id", SCHEDULE_ID)
    if (error) d.log(`Note: the schedule row was not marked cancelled: ${error.message}`)
    await event("cleanup_delete_schedule", { ...body, starts_at: target.starts_at, ends_at: target.ends_at }, { deleted: true })
    d.log(`Schedule ${SCHEDULE_ID} deleted.`)
  }

  // ── Verify (GET) ──
  for (let i = 0; i < 5; i++) {
    const after = (await d.seam("GET", `/devices/get?device_id=${DEVICE_ID}`))?.device?.properties ?? {}
    const left  = ((await d.seam("GET", `/thermostats/schedules/list?device_id=${DEVICE_ID}`))?.thermostat_schedules ?? []) as any[]
    const ok    = after.fallback_climate_preset_key === TARGET.preset && !left.some(s => s.thermostat_schedule_id === SCHEDULE_ID)
    if (ok || i === 4) {
      d.log(`Verified: fallback ${after.fallback_climate_preset_key ?? "none"}, schedule ${left.some(s => s.thermostat_schedule_id === SCHEDULE_ID) ? "STILL PRESENT" : "gone"}, now ${after.current_climate_setting?.hvac_mode_setting} ${after.current_climate_setting?.heating_set_point_fahrenheit ?? "—"}°F`)
      break
    }
    await wait(3000)
  }
  return { writes, planned }
}

/** Seam over fetch with the database key. Refuses anything but GET unless apply is on. */
export function seamOverFetch(key: string, apply: boolean, fetcher: typeof fetch = fetch): SeamCall {
  return async (method, path, body) => {
    if (method !== "GET" && !apply) throw new Error(`Refused ${method} ${path}: dry run`)
    const res  = await fetcher(`${SEAM_ENDPOINT}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`Seam ${method} ${path.split("?")[0]} failed: HTTP ${res.status} ${text.slice(0, 200)}`)
    return text ? JSON.parse(text) : {}
  }
}

async function main() {
  const args   = process.argv.slice(2)
  const apply  = args.includes("--apply")
  const i      = args.indexOf("--device")
  const device = i >= 0 ? (args[i + 1] ?? "") : null
  const unknown = args.filter((a, n) => a !== "--apply" && a !== "--device" && !(i >= 0 && n === i + 1))
  if (unknown.length) { console.error(`Unknown argument(s): ${unknown.join(" ")}`); process.exit(2) }
  if (device !== null && device !== DEVICE_ID) {
    console.error(`Refusing: this script only works on ${DEVICE_ID} (309 Morrison basement), not ${device}`); process.exit(2)
  }

  try { process.loadEnvFile(".env.local") } catch { /* environment as is */ }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, sk = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !sk) { console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed"); process.exit(2) }
  const { createClient } = await import("@supabase/supabase-js")
  const db = createClient(url, sk, { auth: { persistSession: false } })
  const { data, error } = await db.from("app_settings").select("value").eq("key", "seam_api_key").maybeSingle()
  const key = typeof data?.value === "string" ? data.value.trim() : ""
  if (error || !key) { console.error("Seam API key not found in the database (app_settings.seam_api_key)"); process.exit(2) }

  try {
    const r = await runCleanup({ apply, device, seam: seamOverFetch(key, apply), db, log: line => console.log(line) })
    console.log(`Seam writes made: ${r.writes}`)
  } catch (e) {
    console.error(e instanceof CleanupRefusal ? e.message : `Failed: ${describeError(e, key)}`)
    process.exit(e instanceof CleanupRefusal ? 3 : 1)
  }
}

if (require.main === module) main()
