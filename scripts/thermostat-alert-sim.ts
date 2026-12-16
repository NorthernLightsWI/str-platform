// Run: npx tsx scripts/thermostat-alert-sim.ts
//
// Exercises every alert rule, clamping, ingestion and notification decision with the simulated
// provider and an in-memory database. No Supabase, no Seam, no email, no network: fetch and
// http(s) are blocked below and the run fails if anything tries to use it.

import http from "http"
import https from "https"
import { Webhook } from "svix"
import { SeamWebhook } from "seam"
import { isAutomationEnabled, writeAppSettings } from "../lib/app-settings"
import { evaluateAlerts } from "../lib/alerts/engine"
import { decideNotification, inQuietHours } from "../lib/alerts/notify"
import { ALERT_TYPES } from "../lib/alerts/types"
import { authorizeCaller, signRequest } from "../lib/thermostat/endpoint-auth"
import { POST as postAlerts } from "../app/api/thermostats/alerts-evaluate/route"
import { POST as postCleanup } from "../app/api/thermostats/cleanup/route"
import { POST as postPoll } from "../app/api/thermostats/poll/route"
import { GET as getReconcile, POST as postReconcile } from "../app/api/thermostats/reconcile/route"
import { getOutdoorTempF } from "../lib/weather"
import { ingestSeamEvent, pollThermostats } from "../lib/thermostat/ingest"
import { buildDevicePresets, DeviceRefusedError, parseSeamCapabilities, type DeviceCapabilities } from "../lib/thermostat/capabilities"
import { clampSetpoints, effectiveClimate, guardSettingEntry, validateClimate, LIMIT_KEYS } from "../lib/thermostat/limits"
import { reconcileAll } from "../lib/thermostat/reconcile"
import { classifyGap, setbackFrom, SETBACK_FIELDS, SETBACK_KEYS, validateSetback, warmupMinutes } from "../lib/thermostat/setback"
import { diffSchedules, planWindows } from "../lib/thermostat/schedule-plan"
import { SeamThermostatProvider } from "../lib/thermostat/seam"
import { SimulatedThermostatProvider } from "../lib/thermostat/simulated"
import { localToUtc } from "../lib/thermostat/time"
import { controlModeOf, fixedTargetOf, validateControlMode } from "../lib/thermostat/control-mode"
import { ScheduleMissingError, type DeviceState } from "../lib/thermostat/provider"
import { FakeSupabase } from "./lib/fake-supabase"

// ── Safety: nothing may reach the network ────────────────────────────────────
let networkCalls = 0
globalThis.fetch = (async () => { networkCalls++; throw new Error("network blocked in sim") }) as typeof fetch
// The Seam SDK uses Node http rather than fetch, so block that too.
for (const mod of [http, https]) {
  mod.request = (() => { networkCalls++; throw new Error("network blocked in sim") }) as unknown as typeof http.request
  mod.get = mod.request as unknown as typeof http.get
}
delete process.env.RESEND_API_KEY
delete process.env.SEAM_API_KEY
console.warn = () => {}   // clamp warnings are asserted through the returned records

const NOW = new Date("2026-01-15T18:00:00.000Z")   // noon in Chicago, CST
const MIN = 60_000
const at  = (agoMin: number) => new Date(NOW.getTime() - agoMin * MIN)

// ── Results table ────────────────────────────────────────────────────────────
type Line = { area: string; scenario: string; expected: string; actual: string; ok: boolean }
const lines: Line[] = []
function check(area: string, scenario: string, expected: unknown, actual: unknown) {
  const e = String(expected), a = String(actual)
  lines.push({ area, scenario, expected: e, actual: a, ok: e === a })
}

// ── World builder ────────────────────────────────────────────────────────────
type Sample = {
  ago: number; indoor?: number | null; heat?: number | null; cool?: number | null
  mode?: string; online?: boolean; outdoor?: number | null; cooling?: boolean
}
/** Minutes relative to now: checkInAgo > 0 means already checked in. */
type StaySpec = { checkInAgo: number; checkOutIn?: number }

type World = { db: FakeSupabase; admin: any; provider: SimulatedThermostatProvider }

function newWorld(): World {
  const db = new FakeSupabase()
  db.add("app_settings", { key: "thermostat_timezone", value: "America/Chicago" })
  // Setback policy out of the way: these checks are about everything else. See policyWorld().
  for (const [key, value] of [["setback_min_gap_hours", 0], ["setback_shallow_gap_hours", 0], ["vacant_cool_cap_f", 90]] as const) db.add("app_settings", { key, value })
  return { db, admin: db as any, provider: new SimulatedThermostatProvider() }
}

function setting(w: World, key: string, value: unknown) {
  const hit = w.db.rows("app_settings").find(s => s.key === key)
  if (hit) hit.value = value
  else w.db.add("app_settings", { key, value })
}

function local(ms: number) {
  const d = new Date(ms - 6 * 3_600_000)   // CST in January
  return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) + ":00" }
}

function addProperty(w: World, id: string, patch: Record<string, unknown> = {}) {
  w.db.add("properties", {
    id, external_name: id, internal_name: null, parent_property_id: null, is_active: true, is_hidden: false, ...patch,
  })
}
function addThermostat(w: World, id: string, propertyId: string) {
  w.db.add("thermostats", { id, property_id: propertyId, seam_device_id: `dev-${id}`, label: id })
  w.provider.setDevice(`dev-${id}`)
}
function addStay(w: World, propertyId: string, s: StaySpec) {
  const ci = local(NOW.getTime() - s.checkInAgo * MIN)
  const co = local(NOW.getTime() + (s.checkOutIn ?? 2 * 1440) * MIN)
  w.db.add("bookings", { property_id: propertyId, arrival: ci.date, departure: co.date, status: "confirmed", is_block: false })
  w.db.add("property_operational_info", { property_id: propertyId, check_in_time: ci.time, check_out_time: co.time })
}
function addSettings(w: World, propertyId: string, patch: Record<string, unknown> = {}) {
  w.db.add("thermostat_settings", {
    property_id: propertyId, enabled: true, dry_run: false, occupied_heat: 68, occupied_cool: 74,
    vacant_heat: 58, vacant_cool: 82, freeze_floor: 55, warmup_minutes: 180, checkout_buffer_minutes: 0, ...patch,
  })
}

/** Feed samples through the simulated provider's poll, oldest first. */
async function feed(w: World, thermostatId: string, samples: Sample[]) {
  for (const s of [...samples].sort((a, b) => b.ago - a.ago)) {
    const patch: Partial<DeviceState> = {
      online                      : s.online ?? true,
      indoor_temp_fahrenheit      : s.indoor === undefined ? 68 : s.indoor,
      heating_set_point_fahrenheit: s.heat   === undefined ? 68 : s.heat,
      cooling_set_point_fahrenheit: s.cool   === undefined ? 74 : s.cool,
      hvac_mode_setting           : s.mode ?? "heat_cool",
      is_cooling                  : s.cooling ?? false,
    }
    w.provider.setDevice(`dev-${thermostatId}`, patch)
    const only = {
      ...w.provider,
      poll: () => w.provider.poll([`dev-${thermostatId}`]),
    } as unknown as SimulatedThermostatProvider
    await pollThermostats(w.admin, only, "sim", { now: at(s.ago), outdoor: async () => s.outdoor ?? null })
  }
}

const REQUIRED = ["setpoint", "indoor_temp_f", "outdoor_temp_f", "band", "limits", "scheduled_setpoint", "message"]
const typesOpened = new Set<string>()
let alertsChecked = 0
let detailsMissing = 0

async function evaluate(w: World, outdoor: number | null = 60, now = NOW) {
  const r = await evaluateAlerts({ admin: w.admin, now, outdoor: async () => outdoor })
  for (const a of w.db.rows("alerts")) {
    alertsChecked++
    typesOpened.add(a.type)
    if (!REQUIRED.every(k => k in a.details) || a.details.guest_action !== "log") detailsMissing++
  }
  return r
}
const open = (w: World, type?: string) => w.db.rows("alerts").filter(a => !a.resolved_at && (!type || a.type === type))
const sev  = (w: World, type: string) => open(w, type).map(a => a.severity).join(",") || "none"

type Spec = {
  samples: Sample[]; stay?: StaySpec; outdoor?: number | null
  settings?: Record<string, unknown> | false; overrides?: Record<string, unknown>
}
async function rule(type: string, scenario: string, expected: string, spec: Spec) {
  const w = newWorld()
  addProperty(w, "p1", spec.overrides)
  addThermostat(w, "t1", "p1")
  if (spec.stay) addStay(w, "p1", spec.stay)
  if (spec.settings !== false && spec.settings !== undefined) addSettings(w, "p1", spec.settings)
  const outdoor = spec.outdoor === undefined ? 60 : spec.outdoor
  await feed(w, "t1", spec.samples.map(s => ({ outdoor, ...s })))
  await evaluate(w, outdoor)
  check(type, scenario, expected, sev(w, type))
  return w
}

/** Steady samples every 10 minutes from `from` minutes ago until now. */
const steady = (from: number, s: Omit<Sample, "ago">): Sample[] => {
  const out: Sample[] = []
  for (let m = from; m > 0; m -= 10) out.push({ ago: m, ...s })
  out.push({ ago: 0, ...s })
  return out
}
const OCC: StaySpec = { checkInAgo: 600 }

async function rules() {
  // limit_breach
  await rule("limit_breach", "heat 72 = limit", "none", { samples: [{ ago: 0, heat: 72, cool: 76 }] })
  await rule("limit_breach", "heat 72.5 above limit, first reading", "warning", { samples: [{ ago: 0, heat: 72.5, cool: 76 }] })
  await rule("limit_breach", "cool 68 = limit", "none", { samples: [{ ago: 0, heat: 64, cool: 68 }] })
  await rule("limit_breach", "cool 67.5 below limit", "warning", { samples: [{ ago: 0, heat: 64, cool: 67.5 }] })
  await rule("limit_breach", "override heat max 70, heat 71", "warning", { samples: [{ ago: 0, heat: 71, cool: 76 }], overrides: { thermostat_limit_heat_max_f: 70 } })
  await rule("limit_breach", "override heat max 75, heat 74", "none", { samples: [{ ago: 0, heat: 74, cool: 78 }], overrides: { thermostat_limit_heat_max_f: 75 } })

  // setpoint_out_of_band
  const oob = "setpoint_out_of_band"
  await rule(oob, "occupied heat 63 for 19 min", "none",    { stay: OCC, samples: steady(19, { heat: 63 }) })
  await rule(oob, "occupied heat 63 for 20 min", "warning", { stay: OCC, samples: steady(20, { heat: 63 }) })
  await rule(oob, "occupied heat 64 = min",      "none",    { stay: OCC, samples: steady(60, { heat: 64 }) })
  await rule(oob, "occupied cool 78 = max",      "none",    { stay: OCC, samples: steady(60, { cool: 78 }) })
  await rule(oob, "occupied cool 79 for 20 min", "warning", { stay: OCC, samples: steady(20, { cool: 79 }) })
  await rule(oob, "vacant heat 60 / cool 82",    "none",    { samples: steady(60, { heat: 60, cool: 82 }) })
  await rule(oob, "vacant heat 55 / cool 85 = edges", "none", { samples: steady(60, { heat: 55, cool: 85 }) })
  await rule(oob, "vacant cool 86 for 20 min",   "warning", { samples: steady(20, { heat: 60, cool: 86 }) })
  await rule(oob, "heat 54.9 under freeze floor, immediate", "warning", { samples: [{ ago: 0, heat: 54.9 }] })
  await rule(oob, "heat 55 = freeze floor (vacant)", "none", { samples: steady(60, { heat: 55 }) })
  await rule(oob, "58 all day, 1 min before check-in (vacant band)", "none", { stay: { checkInAgo: -1 },  samples: steady(300, { heat: 58 }) })
  await rule(oob, "58 all day, 2 h before check-in (vacant band)",   "none", { stay: { checkInAgo: -120 }, samples: steady(300, { heat: 58 }) })
  await rule(oob, "58 all day, checked in 19 min ago", "none",    { stay: { checkInAgo: 19 }, samples: steady(300, { heat: 58 }) })
  await rule(oob, "58 all day, checked in 20 min ago", "warning", { stay: { checkInAgo: 20 }, samples: steady(300, { heat: 58 }) })
  await rule(oob, "58 all day, 1 min before check-out", "warning", { stay: { checkInAgo: 1440, checkOutIn: 1 }, samples: steady(300, { heat: 58 }) })
  await rule(oob, "58 all day, at check-out (vacant band)", "none", { stay: { checkInAgo: 1440, checkOutIn: 0 }, samples: steady(300, { heat: 58 }) })
  await rule(oob, "cool 86 two hours before check-in (vacant band applies)", "warning", { stay: { checkInAgo: -120 }, samples: steady(60, { heat: 60, cool: 86 }) })

  // only the setpoint the mode is acting on (occupied band 64/78, 60 min)
  for (const [mode, heat, cool, expected] of [
    ["heat",      63, 74, "warning"], ["heat",      68, 85, "none"],
    ["cool",      68, 79, "warning"], ["cool",      50, 74, "none"],
    ["heat_cool", 63, 74, "warning"], ["heat_cool", 68, 79, "warning"],
    ["auto",      63, 74, "warning"], ["auto",      68, 79, "warning"],
    ["off",       50, 90, "none"],    ["heat",      54, 74, "warning"],
  ] as [string, number, number, string][]) {
    await rule(oob, `mode ${mode}, ${heat}/${cool}`, expected, { stay: OCC, samples: steady(60, { mode, heat, cool }) })
  }
  await rule(oob, "cool 85 in heat mode, switched to heat_cool 10 min ago", "none", {
    stay: OCC, samples: [...steady(60, { mode: "heat", cool: 85 }).filter(s => s.ago > 10), ...steady(10, { cool: 85 })] })
  for (const mode of ["heat", "cool", "heat_cool", "auto", "off"]) {
    await rule("limit_breach", `mode ${mode}: heat 73 still checked`, "warning", { samples: [{ ago: 0, mode, heat: 73, cool: 76 }] })
    await rule("limit_breach", `mode ${mode}: cool 67 still checked`, "warning", { samples: [{ ago: 0, mode, heat: 60, cool: 67 }] })
  }
  await rule(oob, "back in band before 20 min",  "none",    { stay: OCC, samples: [{ ago: 25, heat: 63 }, { ago: 10, heat: 66 }, { ago: 0, heat: 66 }] })

  // occupied vs vacant boundary, read from the band recorded in alert details
  for (const [name, stay, band] of [
    ["check-in in 3h00",         { checkInAgo: -180 },                 "vacant"],
    ["1 min before check-in",    { checkInAgo: -1 },                   "vacant"],
    ["check-in right now",       { checkInAgo: 0 },                    "occupied"],
    ["check-out right now",      { checkInAgo: 1440, checkOutIn: 0 },  "vacant"],
    ["1 min before check-out",   { checkInAgo: 1440, checkOutIn: 1 },  "occupied"],
  ] as [string, StaySpec, string][]) {
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addStay(w, "p1", stay)
    await feed(w, "t1", [{ ago: 0, heat: 54 }]); await evaluate(w)
    check("occupancy", name, band, open(w, oob)[0]?.details.band.name)
  }

  // system_off
  const off = "system_off"
  await rule(off, "occupied, off 29 min",                   "none",     { stay: OCC, samples: steady(29, { mode: "off" }) })
  await rule(off, "occupied, off 30 min",                   "warning",  { stay: OCC, samples: steady(30, { mode: "off" }) })
  await rule(off, "check-in in 2h31 (3 h lead: 29 min)",  "none",     { stay: { checkInAgo: -151 }, samples: steady(120, { mode: "off" }) })
  await rule(off, "check-in in 2h30 (3 h lead: 30 min)",  "warning",  { stay: { checkInAgo: -150 }, samples: steady(120, { mode: "off" }) })
  await rule(off, "check-in in 3h01, warm outside",       "none",     { stay: { checkInAgo: -181 }, samples: steady(120, { mode: "off" }) })
  await rule(off, "vacant, 49.9°F outside, off 30 min",     "warning",  { outdoor: 49.9, samples: steady(30, { mode: "off" }) })
  await rule(off, "vacant, 50°F outside, off 60 min",       "none",     { outdoor: 50, samples: steady(60, { mode: "off" }) })
  await rule(off, "vacant, outdoor unknown (skips)",        "none",     { outdoor: null, samples: steady(60, { mode: "off" }) })
  await rule(off, "occupied, outdoor unknown, off 30 min",  "warning",  { stay: OCC, outdoor: null, samples: steady(30, { mode: "off" }) })
  await rule(off, "cold outside, indoor 50, off 30 min",    "warning",  { outdoor: 20, samples: steady(30, { mode: "off", indoor: 50 }) })
  await rule(off, "cold outside, indoor 49.9, off 10 min",  "critical", { outdoor: 20, samples: steady(10, { mode: "off", indoor: 49.9 }) })
  await rule(off, "cold outside, mode heat",                "none",     { outdoor: 20, samples: steady(60, { mode: "heat" }) })

  // schedule_drift (vacant schedule 58/82)
  const drift = "schedule_drift"
  await rule(drift, "2°F from schedule",             "none", { settings: {}, samples: [{ ago: 0, heat: 60, cool: 82 }] })
  await rule(drift, "3°F from schedule",             "info", { settings: {}, samples: [{ ago: 0, heat: 61, cool: 82 }] })
  await rule(drift, "3°F, property still dry-run",   "none", { settings: { dry_run: true }, samples: [{ ago: 0, heat: 61, cool: 82 }] })
  await rule(drift, "cool side 3°F off",             "info", { settings: {}, samples: [{ ago: 0, heat: 58, cool: 79 }] })

  // repeated_adjustments, through webhook ingestion
  for (const [name, adj, expected] of [
    ["2 in 24 h",                         [60, 30],             "none"],
    ["3 in 24 h",                         [1440, 60, 30],       "warning"],
    ["third is 24h01m old",               [1441, 60, 30],       "none"],
    ["3, but one was made through Seam",  [90, 60, -30],        "none"],
  ] as [string, number[], string][]) {
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1")
    for (const [i, m] of adj.entries()) {
      await ingestSeamEvent(w.admin, {
        event_id: `e${i}`, event_type: "thermostat.manually_adjusted", device_id: "dev-t1", occurred_at: at(Math.abs(m)).toISOString(),
        method: m < 0 ? "seam" : "external", heating_set_point_fahrenheit: 66, cooling_set_point_fahrenheit: 74,
      }, { now: NOW, outdoor: async () => null })
    }
    await evaluate(w)
    check("repeated_adjustments", name, expected, sev(w, "repeated_adjustments"))
  }

  // freeze_risk
  for (const [t, expected] of [[50, "none"], [49.9, "warning"], [45, "warning"], [44.9, "critical"]] as [number, string][]) {
    await rule("freeze_risk", `indoor ${t}`, expected, { samples: [{ ago: 0, indoor: t }] })
  }

  // not_reaching_setpoint
  const nrs = "not_reaching_setpoint"
  await rule(nrs, "gap 4°F, 89 min past check-in", "none",    { stay: { checkInAgo: 89 }, samples: steady(180, { heat: 68, indoor: 64 }) })
  await rule(nrs, "gap 4°F, 90 min past check-in", "warning", { stay: { checkInAgo: 90 }, samples: steady(180, { heat: 68, indoor: 64 }) })
  await rule(nrs, "gap 3.9°F, 180 min",            "none",    { stay: OCC, samples: steady(180, { heat: 68, indoor: 64.1 }) })
  await rule(nrs, "gap began 80 min ago",          "none",    { stay: OCC, samples: [...steady(180, {}).filter(s => s.ago > 80), ...steady(80, { heat: 68, indoor: 64 })] })
  await rule(nrs, "before check-in (warming up)",  "none",    { stay: { checkInAgo: -60 }, samples: steady(180, { heat: 68, indoor: 60 }) })
  await rule(nrs, "vacant",                        "none",    { samples: steady(180, { heat: 68, indoor: 60 }) })
  await rule(nrs, "cooling, 4°F too warm, 90 min", "warning", { stay: OCC, samples: steady(90, { mode: "cool", heat: null, cool: 72, indoor: 76 }) })
  {
    const w = await rule(nrs, "outdoor temp is in details", "warning", { stay: OCC, outdoor: 12, samples: steady(120, { heat: 68, indoor: 60 }) })
    check(nrs, "details.rule.outdoor_temp_f", 12, open(w, nrs)[0]?.details.rule.outdoor_temp_f)
  }

  // fast_drop
  const fd = "fast_drop"
  await rule(fd, "6°F in 60 min",   "warning", { samples: [{ ago: 60, indoor: 70 }, { ago: 30, indoor: 67 }, { ago: 0, indoor: 64 }] })
  await rule(fd, "5.9°F in 60 min", "none",    { samples: [{ ago: 60, indoor: 70 }, { ago: 0, indoor: 64.1 }] })
  await rule(fd, "6°F in 61 min",   "none",    { samples: [{ ago: 61, indoor: 70 }, { ago: 30, indoor: 67 }, { ago: 0, indoor: 64 }] })

  const falling = (s: Partial<Sample>): Sample[] => [{ ago: 60, indoor: 78, ...s }, { ago: 30, indoor: 75, ...s }, { ago: 0, indoor: 71, ...s }]
  await rule(fd, "7°F, is_cooling true (heat_cool)", "none",    { samples: falling({ cooling: true }) })
  await rule(fd, "7°F, mode cool, idle",             "none",    { samples: falling({ mode: "cool" }) })
  await rule(fd, "7°F, AC cycle ended before now",   "none",    { samples: falling({}).map(s => ({ ...s, cooling: s.ago === 30 })) })
  await rule(fd, "7°F, cooling only before the peak", "warning", { samples: [{ ago: 90, indoor: 77, cooling: true }, ...falling({})] })
  await rule(fd, "7°F, mode heat",                   "warning", { samples: falling({ mode: "heat" }) })
  await rule(fd, "7°F, mode off",                    "warning", { samples: falling({ mode: "off" }) })

  // vacant_drift (vacant heat 58)
  const vd = "vacant_drift"
  await rule(vd, "3°F below (55)",          "none",    { settings: {}, samples: [{ ago: 0, heat: 58, cool: 82, indoor: 55 }] })
  await rule(vd, "3.1°F below (54.9)",      "warning", { settings: {}, samples: [{ ago: 0, heat: 58, cool: 82, indoor: 54.9 }] })
  await rule(vd, "occupied, 10°F below",    "none",    { stay: OCC, settings: {}, samples: [{ ago: 0, heat: 58, cool: 82, indoor: 48 }] })
  await rule(vd, "2 h before check-in still counts as vacant", "warning", { stay: { checkInAgo: -120 }, settings: {}, samples: [{ ago: 0, heat: 58, cool: 82, indoor: 54.9 }] })
  await rule(vd, "no settings: device setpoint 60, indoor 56", "warning", { samples: [{ ago: 0, heat: 60, indoor: 56 }] })

  // device_offline
  const dof = "device_offline"
  for (const [m, expected] of [[119, "none"], [120, "warning"], [359, "warning"], [360, "critical"]] as [number, string][]) {
    await rule(dof, `reported offline ${m} min`, expected, { samples: [{ ago: m + 10 }, ...[m, Math.floor(m / 2), 0].map(a => ({ ago: a, online: false }))] })
  }
  await rule(dof, "no telemetry for 120 min", "warning", { samples: [{ ago: 120 }] })
  await rule(dof, "never reported",           "none",    { samples: [] })
}

async function scope() {
  for (const [name, patch, expected] of [
    ["visible + active (control)", {},                    "critical"],
    ["hidden property",            { is_hidden: true },   "none"],
    ["inactive property",          { is_active: false },  "none"],
  ] as [string, Record<string, unknown>, string][]) {
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1")
    await feed(w, "t1", [{ ago: 0, indoor: 40 }])          // telemetry exists in every case
    Object.assign(w.db.rows("properties")[0], patch)
    await evaluate(w)
    check("scope", name, expected, sev(w, "freeze_risk"))
  }

  for (const [name, patch] of [["hidden", { is_hidden: true }], ["inactive", { is_active: false }]] as [string, Record<string, unknown>][]) {
    const w = newWorld(); addProperty(w, "p1", patch); addThermostat(w, "t1", "p1")
    const r = await pollThermostats(w.admin, w.provider, "sim", { now: NOW, outdoor: async () => null })
    check("scope", `poll skips ${name} property`, 0, r.stored)
  }

  {
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1")
    await feed(w, "t1", [{ ago: 0, indoor: 40 }]); await evaluate(w)
    Object.assign(w.db.rows("properties")[0], { is_active: false }); await evaluate(w)
    check("scope", "open alert closes when property goes inactive", 0, open(w).length)
  }

  {
    // Parent and child listing of one physical unit, a thermostat on each.
    const w = newWorld()
    addProperty(w, "parent"); addProperty(w, "child", { parent_property_id: "parent" })
    addThermostat(w, "up", "parent"); addThermostat(w, "down", "child")
    addStay(w, "child", OCC)
    await feed(w, "up", [{ ago: 0, indoor: 47 }]); await feed(w, "down", [{ ago: 0, indoor: 40 }])
    await evaluate(w)
    const a = open(w, "freeze_risk")
    check("grouped", "one alert for the unit, worst severity", "1 critical", `${a.length} ${a[0]?.severity}`)
    check("grouped", "both thermostats listed", 2, a[0]?.details.affected?.length)
    check("grouped", "booking on child makes parent occupied", true, a[0]?.details.occupied)
    check("grouped", "dedupe key is the unit", "freeze_risk:unit:parent", a[0]?.dedupe_key)
  }
}

async function lifecycle() {
  const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1")
  await feed(w, "t1", [{ ago: 0, indoor: 48 }])
  await evaluate(w); await evaluate(w)
  check("lifecycle", "two evaluations, one alert", 1, w.db.rows("alerts").filter(a => a.type === "freeze_risk").length)
  open(w, "freeze_risk")[0].acknowledged_at = NOW.toISOString()

  const later = (m: number) => new Date(NOW.getTime() + m * MIN)
  const push = async (m: number, s: Partial<Sample>) => feed(w, "t1", [{ ago: -m, ...s }])
  await push(5, { indoor: 44 }); await evaluate(w, 60, later(5))
  check("lifecycle", "escalates to critical in place", "critical", sev(w, "freeze_risk"))
  check("lifecycle", "escalation clears acknowledgement", null, open(w, "freeze_risk")[0].acknowledged_at)

  const held = await evaluate(w, 60, later(5 + 121))
  check("lifecycle", "stale telemetry does not resolve it", "critical", sev(w, "freeze_risk"))
  check("lifecycle", "reported as held", true, held.held.includes("freeze_risk:thermostat:t1"))

  await push(130, { indoor: 66 }); await evaluate(w, 60, later(130))
  check("lifecycle", "auto-resolves when warm again", "none", sev(w, "freeze_risk"))
  await push(140, { indoor: 48 }); await evaluate(w, 60, later(140))
  check("lifecycle", "reopens as a new alert", 2, w.db.rows("alerts").filter(a => a.type === "freeze_risk").length)

  const w4 = newWorld(); addProperty(w4, "p1"); addThermostat(w4, "t1", "p1"); addStay(w4, "p1", OCC)
  await feed(w4, "t1", steady(30, { heat: 63 })); await evaluate(w4)
  check("lifecycle", "out-of-band alert is open", "warning", sev(w4, "setpoint_out_of_band"))
  await feed(w4, "t1", [{ ago: -5, mode: "off", heat: 63 }]); await evaluate(w4, 60, later(5))
  check("lifecycle", "out-of-band alert clears when mode goes off", "none", sev(w4, "setpoint_out_of_band"))

  const w2 = newWorld(); addProperty(w2, "p1"); addThermostat(w2, "t1", "p1")
  await feed(w2, "t1", steady(30, { mode: "off", outdoor: 20 })); await evaluate(w2, 20); await evaluate(w2, null)
  check("lifecycle", "system_off held when weather is lost", "warning", sev(w2, "system_off"))

  const w3 = newWorld(); addProperty(w3, "p1"); addThermostat(w3, "t1", "p1"); addStay(w3, "p1", OCC)
  await feed(w3, "t1", [...steady(30, { heat: 80, cool: 60, indoor: 40 })]); await evaluate(w3)
  check("guest changes", "log only: no device writes after a breach", 0, w3.provider.writes.length)
}

// ── Clamping ─────────────────────────────────────────────────────────────────
const LIMITS = { heatMaxF: 72, coolMinF: 68 }
const pair   = (r: { heat: number; cool: number }) => `${r.heat}/${r.cool}`
async function rejects(fn: () => unknown): Promise<string> {
  try { await fn(); return "allowed" } catch { return "refused" }
}

async function clamping() {
  const c = (heat: number, cool: number, opts = {}) => clampSetpoints({ heat, cool }, LIMITS, { minGapF: 3, ...opts })
  check("clamp", "68/74 in limits, untouched", "68/74 (0)", `${pair(c(68, 74))} (${c(68, 74).clamps.length})`)
  check("clamp", "72/75 exactly at limits", "72/75 (0)", `${pair(c(72, 75))} (${c(72, 75).clamps.length})`)
  check("clamp", "78/80 heat over max", "72/80", pair(c(78, 80)))
  check("clamp", "60/64 cool under min", "60/68", pair(c(60, 64)))
  check("clamp", "40/82 under freeze floor", "55/82", pair(c(40, 82)))
  check("clamp", "70/71 gap too small", "70/73", pair(c(70, 71)))
  check("clamp", "90/50 both out", "72/75", pair(c(90, 50)))
  check("clamp", "configured floor 40 cannot go under 55", "55/82", pair(c(45, 82, { freezeFloorF: 40 })))
  check("clamp", "NaN setpoint", "refused", await rejects(() => c(NaN, 74)))

  const p = new SimulatedThermostatProvider(); p.setDevice("d")
  p.setRawPreset("d", "occupied", { heat: 78, cool: 80 })
  const sched = { device_id: "d", climate_preset_key: "occupied", starts_at: "a", ends_at: "b", limits: LIMITS }
  check("clamp", "schedule using out-of-limit preset", "refused", await rejects(() => p.createSchedule(sched)))
  check("clamp", "activate out-of-limit preset", "refused", await rejects(() => p.setPreset("d", "occupied", LIMITS)))
  check("clamp", "schedule with missing preset", "refused", await rejects(() => p.createSchedule({ ...sched, climate_preset_key: "nope" })))
  check("clamp", "refused calls wrote nothing", 0, p.writes.length)

  // The real Seam adapter with a fake client (no network).
  const sent: any[] = []
  let devicePresets: any[] = []
  const fake: any = {
    devices: { get: async () => ({
      can_hvac_heat: true, can_hvac_cool: true, can_hvac_heat_cool: true,
      properties: {
        available_climate_presets: devicePresets, min_heating_cooling_delta_fahrenheit: 5, available_hvac_mode_settings: ["off", "heat", "cool", "heat_cool"],
        min_heating_set_point_fahrenheit: 50, max_heating_set_point_fahrenheit: 90, min_cooling_set_point_fahrenheit: 50, max_cooling_set_point_fahrenheit: 90,
      },
    }) },
    thermostats: {
      createClimatePreset: async (b: any) => { sent.push(b) }, updateClimatePreset: async (b: any) => { sent.push(b) },
      setFallbackClimatePreset: async () => {}, activateClimatePreset: async (b: any) => { sent.push(b) },
      schedules: { create: async (b: any) => { sent.push(b); return { thermostat_schedule_id: "s" } } },
    },
  }
  const seam   = new SeamThermostatProvider("fake", fake)
  const { clamps } = await seam.ensurePresets({ device_id: "d", occupied_heat: 78, occupied_cool: 66, vacant_heat: 50, vacant_cool: 82, freeze_floor: 55, limits: LIMITS, min_gap_f: 3 })
  const body = (k: string) => { const b = sent.find(x => x.climate_preset_key === k); return `${b.heating_set_point_fahrenheit}/${b.cooling_set_point_fahrenheit}` }
  check("clamp", "seam.ts occupied 78/66, device gap 5", "72/77", body("occupied"))
  check("clamp", "seam.ts vacant 50/82", "55/82", body("vacant"))
  check("clamp", "seam.ts reports the clamps", "heat_limit_max,cool_limit_min,min_gap,freeze_floor", clamps.map(x => x.reason).join(","))
  sent.length = 0
  devicePresets = [{ climate_preset_key: "occupied", hvac_mode_setting: "heat_cool", heating_set_point_fahrenheit: 80, cooling_set_point_fahrenheit: 82 }]
  check("clamp", "seam.ts schedule on 80°F preset", "refused", await rejects(() => seam.createSchedule(sched)))
  check("clamp", "seam.ts sent nothing after refusal", 0, sent.length)

  // reconcile.ts end to end
  const world = (patch: Record<string, unknown> = {}) => {
    const w = newWorld(); setting(w, "thermostat_automation_enabled", true)
    addProperty(w, "p1", { thermostat_limit_heat_max_f: 71 }); addThermostat(w, "t1", "p1")
    addSettings(w, "p1", { occupied_heat: 80, occupied_cool: 60, vacant_heat: 50, ...patch })
    addStay(w, "p1", { checkInAgo: -1440, checkOutIn: 3 * 1440 })
    return w
  }
  {
    const w = world()
    const [r] = await reconcileAll(false, { admin: w.admin, provider: w.provider, now: NOW })
    const presets = w.provider.writes.find(x => x.op === "ensurePresets")?.detail as any
    check("reconcile", "occupied 80/60 written with override max 71", "71/74", pair(presets.occupied))
    check("reconcile", "vacant 50/82 written", "55/82", pair(presets.vacant))
    check("reconcile", "presets clamped before the schedule", "ensurePresets,createSchedule", w.provider.writes.map(x => x.op).join(","))
    check("reconcile", "clamp logged (event + sync_log)", "1+1",
      `${w.db.rows("thermostat_events").filter(e => e.action === "setpoints_clamped").length}+${w.db.rows("sync_log").filter(e => e.sync_type === "thermostat_clamp").length}`)
    check("reconcile", "clamps returned, no errors", "4 clamps, 0 errors", `${r.clamps.length} clamps, ${r.errors.length} errors`)
  }
  {
    const w = world({ dry_run: true })
    await reconcileAll(false, { admin: w.admin, provider: w.provider, now: NOW })
    check("reconcile", "dry-run: clamp logged, no device writes", "1 logged, 0 writes",
      `${w.db.rows("thermostat_events").filter(e => e.action === "setpoints_clamped").length} logged, ${w.provider.writes.length} writes`)
  }
  {
    const w = world(); setting(w, "thermostat_automation_enabled", false)
    const r = await reconcileAll(false, { admin: w.admin, provider: w.provider, now: NOW })
    check("reconcile", "master switch off: nothing happens", "0 results, 0 writes", `${r.length} results, ${w.provider.writes.length} writes`)
  }
  {
    const w = world(); w.provider.ensurePresets = async () => { throw new Error("boom") }
    const [r] = await reconcileAll(false, { admin: w.admin, provider: w.provider, now: NOW })
    check("reconcile", "presets fail: no schedule created", "1 error, 0 writes", `${r.errors.length} error, ${w.provider.writes.length} writes`)
  }
  for (const [name, patch] of [["hidden", { is_hidden: true }], ["inactive", { is_active: false }]] as [string, Record<string, unknown>][]) {
    const w = world(); Object.assign(w.db.rows("properties")[0], patch)
    await reconcileAll(false, { admin: w.admin, provider: w.provider, now: NOW })
    check("reconcile", `${name} property is never written`, 0, w.provider.writes.length)
  }
}

// ── Reconcile: stay changes, matching, idempotency ───────────────────────────
/** Postgres returns timestamptz as +00:00, not .000Z. */
function asPostgres(w: World) {
  for (const s of w.db.rows("thermostat_schedules")) {
    for (const k of ["starts_at", "ends_at"]) s[k] = new Date(s[k]).toISOString().replace(".000Z", "+00:00")
  }
}
function stayWorld(patch: Record<string, unknown> = {}) {
  const w = newWorld(); setting(w, "thermostat_automation_enabled", true)
  addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addSettings(w, "p1", patch)
  w.db.add("property_operational_info", { property_id: "p1", check_in_time: "16:00:00", check_out_time: "11:00:00" })
  return w
}
const addBooking = (w: World, arrival: string, departure: string, id?: string) =>
  w.db.add("bookings", { ...(id && { id }), property_id: "p1", arrival, departure, status: "confirmed", is_block: false })
/** One reconcile run: the actions it planned and the device writes it made. */
async function reconcileAt(w: World, when: string, dry = false) {
  w.provider.writes.length = 0
  w.provider.clock = Date.parse(when)
  const [r] = await reconcileAll(dry, { admin: w.admin, provider: w.provider, now: new Date(when), sleep: async () => {},
    outdoor: async () => { (w as any).outdoorCalls = ((w as any).outdoorCalls ?? 0) + 1; return (w as any).outdoorF ?? null } })
  asPostgres(w)
  return { r, ops: w.provider.writes.map(x => x.op).join(",") || "none", acts: r.actions.map(a => a.type).join(",") || "none" }
}
const onDevice  = (w: World) => [...w.provider.schedules.values()].sort((a, b) => a.starts_at.localeCompare(b.starts_at)).map(s => `${s.starts_at.slice(0, 16)}>${s.ends_at.slice(0, 16)}`).join(" ") || "none"
const inDb      = (w: World) => w.db.rows("thermostat_schedules").filter(s => s.status === "planned").map(s => `${s.starts_at.slice(0, 16)}>${s.ends_at.slice(0, 16)}`).join(" ") || "none"
const T0 = "2026-01-15T18:00:00Z"   // Thursday noon CST

async function stayChanges() {
  for (const [name, departure, end] of [["extended", "2026-01-22", "2026-01-22T17:00"], ["shortened", "2026-01-18", "2026-01-18T17:00"]]) {
    for (const [phase, when] of [["before arrival", T0], ["mid-stay", "2026-01-17T18:00:00Z"]]) {
      const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20")
      await reconcileAt(w, T0)
      b.departure = departure
      const x = await reconcileAt(w, when)
      check("stay change", `${name} ${phase}: sent to the device`, `updateSchedule 2026-01-16T19:00>${end}`, `${x.ops} ${onDevice(w)}`)
      check("stay change", `${name} ${phase}: database matches`, `2026-01-16T19:00>${end}`, inDb(w))
      check("stay change", `${name} ${phase}: next run does nothing`, "none/none", await reconcileAt(w, when).then(y => `${y.acts}/${y.ops}`))
    }
  }
  const preset = async (w: World) => (await w.provider.getState("dev-t1")).active_climate_preset_key
  const failed = (w: World) => w.db.rows("thermostat_events").filter(e => e.action === "write_failed")
  const synced = (w: World) => w.db.rows("sync_log").filter(e => e.status === "error").length
  const quiet  = async <T>(f: () => Promise<T>): Promise<T> => { const e = console.error; console.error = () => {}; try { return await f() } finally { console.error = e } }
  const MID = "2026-01-17T18:00:00Z"
  const atMin = (base: string, min: number) => new Date(Date.parse(base) + min * MIN).toISOString()
  const broken = (w: World, op: "createSchedule" | "updateSchedule" | "deleteSchedule" | "ensurePresets", msg = "Thermostat schedules cannot overlap.") => {
    const orig = w.provider[op]; let n = 0
    ;(w.provider as any)[op] = async () => { n++; throw new Error(msg) }
    return { calls: () => n, fix: () => { (w.provider as any)[op] = orig } }
  }

  // 1. Running schedules are ended, never deleted.
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    check("running", "stay under way is on the occupied preset", "occupied", await preset(w))
    b.status = "cancelled"
    const x = await reconcileAt(w, MID)
    check("running", "cancelled while running: end set to now, not deleted", "end_now/updateSchedule, 2026-01-16T23:00>2026-01-17T18:00", `${x.acts}/${x.ops}, ${onDevice(w)}`)
    check("running", "cancelled while running: on vacant, row done, 0 errors", "vacant, done, 0 errors", `${await preset(w)}, ${w.db.rows("thermostat_schedules")[0].status}, ${x.r.errors.length} errors`)
    check("running", "cancelled while running: next run does nothing", "none/none", await reconcileAt(w, atMin(MID, 5)).then(y => `${y.acts}/${y.ops}`))
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    b.departure = "2026-01-17"   // check-out 11:00 CST = 17:00Z, already past at 18:00Z
    const x = await reconcileAt(w, MID)
    check("running", "early checkout: ended now, on vacant", "end_now/updateSchedule, vacant", `${x.acts}/${x.ops}, ${await preset(w)}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    b.departure = "2026-01-18"
    const x = await reconcileAt(w, MID)
    check("running", "shortened to a later time: in place, still occupied", "update_end/updateSchedule, occupied", `${x.acts}/${x.ops}, ${await preset(w)}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    b.status = "cancelled"
    const bad = broken(w, "updateSchedule", "network down")
    const x = await quiet(() => reconcileAt(w, MID))
    check("running", "end fails: schedule and row kept, critical logged", "1 error, 2026-01-16T23:00>2026-01-20T17:00, planned, critical", `${x.r.errors.length} error, ${onDevice(w)}, ${w.db.rows("thermostat_schedules")[0].status}, ${failed(w)[0]?.response.severity}`)
    await quiet(() => reconcileAt(w, atMin(MID, 5)))
    check("running", "end fails again: retried at once, logged once", "2 tries, 1 event, 1 sync_log", `${bad.calls()} tries, ${failed(w).length} event, ${synced(w)} sync_log`)
    bad.fix()
    const y = await reconcileAt(w, atMin(MID, 10))
    check("running", "end works on the next run", "end_now, vacant, resolved", `${y.acts}, ${await preset(w)}, ${failed(w)[0].response.resolved_at ? "resolved" : "open"}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    b.status = "cancelled"; w.provider.fallsBack = false
    const x = await quiet(() => reconcileAt(w, MID))
    check("running", "device does not fall back: critical, row stays open", "1 error, critical, planned", `${x.r.errors.length} error, ${failed(w)[0]?.response.severity}, ${w.db.rows("thermostat_schedules")[0].status}`)
    const y = await reconcileAt(w, atMin(MID, 5))
    check("running", "not fallen back yet: only looked at again", "none/none, planned, 1 event", `${y.acts}/${y.ops}, ${w.db.rows("thermostat_schedules")[0].status}, ${failed(w).length} event`)
    w.provider.setDevice("dev-t1", { active_climate_preset_key: "vacant" })
    await reconcileAt(w, atMin(MID, 10))
    check("running", "fallen back later: closed and resolved", "done, resolved", `${w.db.rows("thermostat_schedules")[0].status}, ${failed(w)[0].response.resolved_at ? "resolved" : "open"}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    b.arrival = "2026-01-18"   // postponed while the old schedule already runs
    const x = await reconcileAt(w, MID)
    check("running", "arrival postponed while running: moved in one call, on vacant", "move, 2026-01-18T19:00>2026-01-20T17:00, vacant", `${x.acts}, ${onDevice(w)}, ${await preset(w)}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    b.arrival = "2026-01-18"; w.provider.fallsBack = false
    await quiet(() => reconcileAt(w, MID))
    check("running", "moved to later but device does not fall back: critical", "critical", failed(w)[0]?.response.severity)
    w.provider.setDevice("dev-t1", { active_climate_preset_key: "vacant" }); await reconcileAt(w, atMin(MID, 5))
    check("running", "…looked at again and resolved", "resolved", failed(w)[0].response.resolved_at ? "resolved" : "open")
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    b.status = "cancelled"
    const x = await reconcileAt(w, "2026-01-16T18:59:00Z")   // starts in one minute
    check("running", "cancelled just before its start: left for the next run", "none, 2026-01-16T19:00>2026-01-20T17:00", `${x.ops}, ${onDevice(w)}`)
    const y = await reconcileAt(w, "2026-01-16T19:05:00Z")
    check("running", "then ended as running", "end_now/updateSchedule", `${y.acts}/${y.ops}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, "2026-01-16T23:00:00Z")
    w.provider.schedules.clear(); b.status = "cancelled"; w.provider.setDevice("dev-t1", { active_climate_preset_key: "occupied" })
    const x = await quiet(() => reconcileAt(w, MID))
    check("running", "schedule already gone, unit still occupied: critical", "1 error, critical", `${x.r.errors.length} error, ${failed(w)[0]?.response.severity}`)
  }

  // 2. Touching and same-day stays.
  {
    const p = (warmupMinutes: number, stays: [string, string][], now = Date.parse(T0)) => planWindows(
      stays.map(([arrival, departure], i) => ({ arrival, departure, booking_id: `b${i}` })),
      { checkIn: "16:00:00", checkOut: "11:00:00", tz: "America/Chicago", warmupMinutes, bufferMinutes: 0, now },
    ).wanted.map(w => `${new Date(w.start).toISOString().slice(5, 16)}>${new Date(w.end).toISOString().slice(5, 16)}`).join(" ")
    check("gap", "stays a day apart, 3h warm-up: untouched", "01-16T19:00>01-18T17:00 01-19T19:00>01-21T17:00", p(180, [["2026-01-16", "2026-01-18"], ["2026-01-19", "2026-01-21"]]))
    check("gap", "29h warm-up touches exactly: earlier ends 2 min sooner", "01-15T17:00>01-18T16:58 01-18T17:00>01-21T17:00", p(1740, [["2026-01-16", "2026-01-18"], ["2026-01-19", "2026-01-21"]]))
    check("gap", "30h warm-up: later keeps its full warm-up", "01-15T16:00>01-18T15:58 01-18T16:00>01-21T17:00", p(1800, [["2026-01-16", "2026-01-18"], ["2026-01-19", "2026-01-21"]]))
    check("gap", "28h59m warm-up leaves 1 minute: widened to 2", "01-15T17:01>01-18T16:59 01-18T17:01>01-21T17:00", p(1739, [["2026-01-16", "2026-01-18"], ["2026-01-19", "2026-01-21"]]))
    check("gap", "three touching stays", "01-15T16:00>01-17T15:58 01-17T16:00>01-19T15:58 01-19T16:00>01-21T17:00", p(1800, [["2026-01-16", "2026-01-17"], ["2026-01-18", "2026-01-19"], ["2026-01-20", "2026-01-21"]]))
  }
  {
    const w = stayWorld({ warmup_minutes: 1800 }); addBooking(w, "2026-01-18", "2026-01-20", "A"); addBooking(w, "2026-01-21", "2026-01-23", "B")
    const x = await reconcileAt(w, T0)
    check("gap", "touching stays: both accepted by the device", "create,create, 0 errors, 2026-01-17T16:00>2026-01-20T15:58 2026-01-20T16:00>2026-01-23T17:00", `${x.acts}, ${x.r.errors.length} errors, ${onDevice(w)}`)
    let later = 0
    for (let h = 1; h <= 24 * 9; h++) { const y = await reconcileAt(w, atMin(T0, h * 60)); later += y.r.actions.length + w.provider.writes.length + y.r.errors.length }
    check("gap", "touching stays: 216 hourly runs change nothing", 0, later)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-18", "2026-01-20", "B")
    const x = await reconcileAt(w, T0)
    check("gap", "same-day turnover: two schedules", "create,create, 2026-01-16T19:00>2026-01-18T17:00 2026-01-18T19:00>2026-01-20T17:00", `${x.acts}, ${onDevice(w)}`)
    const a = w.db.rows("bookings")[0]; a.status = "cancelled"
    const y = await reconcileAt(w, T0)
    check("gap", "same-day turnover, first guest cancels: second untouched", "delete, 2026-01-18T19:00>2026-01-20T17:00", `${y.acts}, ${onDevice(w)}`)
  }

  // 3. Nothing is deleted because of an overlap or a failed write.
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    await w.provider.createSchedule({ device_id: "dev-t1", climate_preset_key: "occupied", starts_at: "2026-01-21T00:00:00.000Z", ends_at: "2026-01-21T06:00:00.000Z", limits: LIMITS })
    b.departure = "2026-01-22"
    const x = await reconcileAt(w, T0)
    check("overlap", "extended into a schedule that is not ours: nothing deleted", "none, 1 error, 2026-01-16T19:00>2026-01-20T17:00 2026-01-21T00:00>2026-01-21T06:00", `${x.ops}, ${x.r.errors.length} error, ${onDevice(w)}`)
    check("overlap", "our row still says what the device has", "2026-01-16T19:00>2026-01-20T17:00", inDb(w))
    b.departure = "2026-01-20"
    check("overlap", "change withdrawn: nothing to do", "none/none", await reconcileAt(w, atMin(T0, 5)).then(y => `${y.acts}/${y.ops}`))
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20"); w.provider.setDevice("dev-t1")
    w.provider.setRawPreset("dev-t1", "occupied", { heat: 68, cool: 74 })
    await w.provider.createSchedule({ device_id: "dev-t1", climate_preset_key: "occupied", starts_at: "2026-01-17T00:00:00.000Z", ends_at: "2026-01-17T06:00:00.000Z", limits: LIMITS })
    const x = await reconcileAt(w, T0)
    check("overlap", "create over a schedule that is not ours: it stays", "1 error, 2026-01-17T00:00>2026-01-17T06:00", `${x.r.errors.length} error, ${onDevice(w)}`)
    const y = await reconcileAt(w, atMin(T0, 5))
    check("back-off", "failed create: next run sends nothing, presets included", "none, 1 deferred, 0 errors", `${y.ops}, ${y.r.deferred.length} deferred, ${y.r.errors.length} errors`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    w.provider.schedules.clear(); b.departure = "2026-01-22"
    const x = await reconcileAt(w, T0)
    check("overlap", "schedule no longer exists: created again", "ensurePresets,createSchedule, 2026-01-16T19:00>2026-01-22T17:00, 1 row", `${x.ops}, ${onDevice(w)}, ${w.db.rows("thermostat_schedules").length} row`)
    w.provider.schedules.clear(); b.departure = "2026-01-23"
    const bad = broken(w, "createSchedule"); await reconcileAt(w, T0); bad.fix()
    const y = await reconcileAt(w, atMin(T0, 60))
    check("overlap", "creating it again fails: repaired at the next retry", "2026-01-16T19:00>2026-01-23T17:00", onDevice(w) + (y.r.errors.length ? " errors" : ""))
  }
  // A. No stay loses its schedule because of another stay.
  const ids = (w: World) => [...w.provider.schedules.keys()].sort().join(",")
  const again = async (w: World, when = T0) => reconcileAt(w, atMin(when, 1)).then(y => `${y.acts}/${y.ops}`)
  const two = async (a: [string, string], b: [string, string], patch: Record<string, unknown> = {}) => {
    const w = stayWorld(patch); const A = addBooking(w, a[0], a[1], "A"), B = addBooking(w, b[0], b[1], "B")
    await reconcileAt(w, T0)
    return { w, A, B, before: ids(w) }
  }
  /** Hourly runs until everything is over; nothing may change and nothing may be deleted. */
  const steady = async (w: World, from: string, hours: number) => {
    let n = 0
    for (let h = 1; h <= hours; h++) { const y = await reconcileAt(w, atMin(from, h * 60)); n += w.provider.writes.length + y.r.errors.length }
    return n
  }
  {
    const { w, A, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"])
    A.departure = "2026-01-20"
    const x = await reconcileAt(w, T0)
    check("case A", "stay A grows to reach stay B: only A's end changes", "update_end/updateSchedule, 2026-01-16T19:00>2026-01-20T17:00 2026-01-20T19:00>2026-01-22T17:00", `${x.acts}/${x.ops}, ${onDevice(w)}`)
    check("case A", "stay A grows to reach stay B: same two schedules, next run idle", `${before}, none/none`, `${ids(w)}, ${await again(w)}`)
    check("case A", "stay A grows to reach stay B: hourly to the end, no writes", 0, await steady(w, T0, 24 * 9))
  }
  {
    const { w, A, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"], { warmup_minutes: 360 })
    A.departure = "2026-01-20"   // check-out 17:00Z, B's warm-up starts 16:00Z
    const x = await reconcileAt(w, T0)
    check("case A", "A reaches B's warm-up: ends 2 minutes before it", `update_end, 2026-01-16T16:00>2026-01-20T15:58 2026-01-20T16:00>2026-01-22T17:00, ${before}`, `${x.acts}, ${onDevice(w)}, ${ids(w)}`)
  }
  {
    const { w, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"])
    addBooking(w, "2026-01-18", "2026-01-20", "N")
    const x = await reconcileAt(w, T0)
    check("case A", "new booking fills the gap between two stays: one create", "create, 2026-01-16T19:00>2026-01-18T17:00 2026-01-18T19:00>2026-01-20T17:00 2026-01-20T19:00>2026-01-22T17:00", `${x.acts}, ${onDevice(w)}`)
    check("case A", "gap filled: the two old schedules are untouched", true, before.split(",").every(i => ids(w).split(",").includes(i)))
    check("case A", "gap filled: hourly to the end, no writes", 0, await steady(w, T0, 24 * 9))
  }
  {
    const { w, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"], { warmup_minutes: 360 })
    addBooking(w, "2026-01-18", "2026-01-20", "N")
    const x = await reconcileAt(w, T0)
    check("case A", "gap filled with a long warm-up: A shortened, N created", "update_end,create, 2026-01-16T16:00>2026-01-18T15:58 2026-01-18T16:00>2026-01-20T15:58 2026-01-20T16:00>2026-01-22T17:00", `${x.acts}, ${onDevice(w)}`)
    check("case A", "…and the old schedules are kept", true, before.split(",").every(i => ids(w).split(",").includes(i)))
  }
  for (const [name, op] of [["create refused", "createSchedule"], ["presets refused", "ensurePresets"]] as ["create refused" | "presets refused", "createSchedule" | "ensurePresets"][]) {
    const { w } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"], { warmup_minutes: 360 })
    const old = onDevice(w); addBooking(w, "2026-01-18", "2026-01-20", "N")
    const bad = broken(w, op)
    await reconcileAt(w, T0)
    check("case A", `gap filled but ${name}: A has its full end`, old, onDevice(w))
    check("case A", `…and our row agrees with the device (${name})`, old, w.db.rows("thermostat_schedules").filter(s => s.seam_schedule_id).map(s => `${s.starts_at.slice(0, 16)}>${s.ends_at.slice(0, 16)}`).join(" "))
    const y = await reconcileAt(w, atMin(T0, 5))
    check("case A", `…while waiting A is not shortened again (${name})`, `none, ${old}`, `${y.ops}, ${onDevice(w)}`)
    bad.fix(); await reconcileAt(w, atMin(T0, 60))
    check("case A", `…created at the retry (${name})`, "2026-01-16T16:00>2026-01-18T15:58 2026-01-18T16:00>2026-01-20T15:58 2026-01-20T16:00>2026-01-22T17:00", onDevice(w))
  }
  {
    const { w } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"], { warmup_minutes: 360 })
    addBooking(w, "2026-01-18", "2026-01-20", "N")
    const bad = broken(w, "createSchedule"), upd = w.provider.updateSchedule.bind(w.provider); let n = 0
    w.provider.updateSchedule = async (id: string, c: any) => { if (++n > 1) throw new Error("down"); return upd(id, c) }
    const x = await quiet(() => reconcileAt(w, T0))
    check("case A", "create and undo both fail: critical, not backed off", "critical, 2 errors", `${w.db.rows("sync_log").find(e => e.metadata?.severity === "critical")?.metadata.severity}, ${x.r.errors.length} errors`)
    bad.fix(); w.provider.updateSchedule = upd
    await reconcileAt(w, atMin(T0, 1))
    check("case A", "…fixed by the very next run", "2026-01-16T16:00>2026-01-18T15:58 2026-01-18T16:00>2026-01-20T15:58 2026-01-20T16:00>2026-01-22T17:00", onDevice(w))
  }
  {
    const { w, A, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"])
    A.departure = "2026-01-21"   // truly overlaps B
    const x = await reconcileAt(w, T0)
    check("case A", "true overlap: existing schedules extended, none deleted", `update_end, 2026-01-16T19:00>2026-01-20T18:58 2026-01-20T19:00>2026-01-22T17:00, ${before}`, `${x.acts}, ${onDevice(w)}, ${ids(w)}`)
    A.departure = "2026-01-25"   // past B's end
    const y = await reconcileAt(w, T0)
    check("case A", "overlap past B's end: B's schedule is extended to cover it", `update_end, 2026-01-16T19:00>2026-01-20T18:58 2026-01-20T19:00>2026-01-25T17:00, ${before}`, `${y.acts}, ${onDevice(w)}, ${ids(w)}`)
    check("case A", "overlap: hourly to the end, no writes", 0, await steady(w, T0, 24 * 12))
  }
  {
    const { w, A, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"])
    A.departure = "2026-01-25"; await reconcileAt(w, T0)
    A.departure = "2026-01-18"
    const x = await reconcileAt(w, T0)
    check("case A", "overlap withdrawn: both back to their own times", `2026-01-16T19:00>2026-01-18T17:00 2026-01-20T19:00>2026-01-22T17:00, ${before}`, `${onDevice(w)}, ${ids(w)}${x.r.errors.length ? " errors" : ""}`)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A"); await reconcileAt(w, T0); const before = ids(w)
    addBooking(w, "2026-01-18", "2026-01-23", "B")
    const x = await reconcileAt(w, T0)
    check("case A", "new overlapping booking: the existing schedule is extended", `update_end, 2026-01-16T19:00>2026-01-23T17:00, ${before}`, `${x.acts}, ${onDevice(w)}, ${ids(w)}`)
    w.db.rows("bookings")[0].departure = "2026-01-17"   // no longer overlaps; B has no schedule of its own
    const y = await reconcileAt(w, T0)
    check("case A", "stay covered by another's schedule: never split", `none, 2026-01-16T19:00>2026-01-23T17:00, ${before}`, `${y.acts}, ${onDevice(w)}, ${ids(w)}`)
    w.db.rows("bookings")[0].status = "cancelled"
    const z = await reconcileAt(w, T0)
    check("case A", "owner cancels: schedule moved to the stay it covers", `move, 2026-01-18T19:00>2026-01-23T17:00, ${before}`, `${z.acts}, ${onDevice(w)}, ${ids(w)}`)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A"); addBooking(w, "2026-01-18", "2026-01-23", "B")
    await reconcileAt(w, T0); const before = ids(w)
    w.db.rows("bookings")[0].status = "cancelled"
    const x = await reconcileAt(w, "2026-01-17T18:00:00Z")
    check("case A", "owner cancels before the other stay: moved to it in one call", `move/updateSchedule, 2026-01-18T19:00>2026-01-23T17:00, ${before}`, `${x.acts}/${x.ops}, ${onDevice(w)}, ${ids(w)}`)
  }
  {
    const { w, A, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-24"])
    A.arrival = "2026-01-20"; A.departure = "2026-01-24"   // now the same dates as B
    const x = await reconcileAt(w, T0)
    check("case A", "stay moved onto another's dates: covered by it", "2026-01-20T19:00>2026-01-24T17:00, 0 errors", `${onDevice(w)}, ${x.r.errors.length} errors`)
    check("case A", "stay moved onto another's dates: B's own schedule is the one kept", true, before.split(",").includes(ids(w)) && w.db.rows("thermostat_schedules").find(r => r.seam_schedule_id === ids(w))!.booking_id === "B")
    check("case A", "same dates: next run idle, hourly to the end no writes", "none/none, 0", `${await again(w)}, ${await steady(w, T0, 24 * 11)}`)
  }
  {
    const { w, A, B } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"])
    let bare = 0
    const uncovered = (b: any) => ![...w.provider.schedules.values()].some(s =>
      Date.parse(s.starts_at) <= Date.parse(b.arrival + "T22:00:00Z") && Date.parse(s.ends_at) > Date.parse(b.arrival + "T22:00:00Z"))
    for (const [a, d] of [["2026-01-16", "2026-01-20"], ["2026-01-16", "2026-01-21"], ["2026-01-17", "2026-01-30"], ["2026-01-20", "2026-01-22"], ["2026-01-21", "2026-01-22"], ["2026-01-25", "2026-01-27"]]) {
      A.arrival = a; A.departure = d; await reconcileAt(w, T0)
      B.departure = d > "2026-01-23" ? "2026-01-26" : "2026-01-22"; await reconcileAt(w, T0)
      bare += Number(uncovered(A)) + Number(uncovered(B))
    }
    check("case A", "12 changes to two live stays: both always have a schedule", 0, bare)
  }

  {
    const { w, A, before } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-24"])
    A.arrival = "2026-01-20"; A.departure = "2026-01-27"   // onto B's dates and beyond
    const bad = broken(w, "updateSchedule"); await reconcileAt(w, T0)
    check("case A", "moved onto B's dates, B's cannot be extended: A's is kept", before, ids(w))
    bad.fix(); await reconcileAt(w, atMin(T0, 60)); await reconcileAt(w, atMin(T0, 61))
    check("case A", "…dropped only once B's covers A", "2026-01-20T19:00>2026-01-27T17:00", onDevice(w))
  }
  {
    const plan = planWindows([{ arrival: "2026-01-19", departure: "2026-01-22", booking_id: "X" }, { arrival: "2026-01-23", departure: "2026-01-29", booking_id: "Y" }],
      { checkIn: "16:00:00", checkOut: "11:00:00", tz: "America/Chicago", warmupMinutes: 2160, bufferMinutes: 0, now: Date.parse(T0) }).wanted
    const r = (id: string, b: string | null, s: string, e: string) => ({ id, booking_id: b, seam_schedule_id: id, starts_at: s, ends_at: e })
    const d = diffSchedules([r("x", "X", "2026-01-18T16:00:00Z", "2026-01-21T15:00:00Z"), r("gone", null, "2026-01-21T15:02:00Z", "2026-01-24T17:00:00Z")], plan, { now: Date.parse(T0), live: true })
    const d2 = diffSchedules([r("x", "X", "2026-01-18T10:00:00Z", "2026-01-22T09:58:00Z"), r("gone", null, "2026-01-22T10:00:00Z", "2026-01-26T17:00:00Z")], plan, { now: Date.parse(T0), live: true })
    check("case A", "a schedule in the next stay's warm-up serves that stay", "0 creates, 0 deletes, gone", `${d2.creates.length} creates, ${d2.deletes.length} deletes, ${d2.updates.map(u => u.row.id).join()}`)
    check("case A", "a shared schedule is never created over", "0 deletes", `${d.deletes.length} deletes`)
  }

  {
    const w = stayWorld(); addBooking(w, "2026-01-12", "2026-01-18", "R"); addBooking(w, "2026-01-20", "2026-01-21", "A"); const b = addBooking(w, "2026-01-21", "2026-01-23", "B")
    await reconcileAt(w, T0)
    b.arrival = "2026-01-12"; b.departure = "2026-01-14"          // moved onto days that are over, next to a stay in house
    w.db.rows("bookings")[1].departure = "2026-01-25"
    await reconcileAt(w, atMin(T0, 5)); const x = await reconcileAt(w, atMin(T0, 120))
    check("case A", "leftover schedule of a stay that is over does not block another", "0 errors, true", `${x.r.errors.length} errors, ${onDevice(w).includes("2026-01-20T19:00>2026-01-25T17:00")}`)
  }

  // B. Our row first, then the schedule. Our database failing never costs a schedule.
  /** Runs reconcile and stops everything at one point, as if the process died there. */
  const crashAt = async (w: World, when: string, point: "before row" | "after row" | "after device" | "before id") => {
    let dead = false
    const from = w.db.from.bind(w.db)
    const no: any = new Proxy({}, { get: (_t, k) => k === "then" ? (res: any) => Promise.resolve({ data: null, error: { message: "dead" } }).then(res) : () => no })
    const admin: any = { from: (t: string) => {
      if (dead) return no
      const q = from(t)
      if (t === "thermostat_schedules") {
        const { insert, update, then } = q
        q.insert = (p: any) => {
          if (point === "before row") { dead = true; return no }
          const r = insert(p)
          if (point === "after row") r.then = (res: any, rej: any) => then(res, rej).then((v: any) => { dead = true; return v })
          return r
        }
        q.update = (p: any) => { if (point === "before id" && p.seam_schedule_id) { dead = true; return no } return update(p) }
      }
      return q
    } }
    const provider: any = new Proxy(w.provider, { get: (t: any, k) => {
      const v = t[k]
      if (typeof v !== "function") return v
      return async (...a: any[]) => {
        if (dead) throw new Error("dead")
        const r = await v.apply(t, a)
        if (k === "createSchedule" && point === "after device") { dead = true; throw new Error("dead") }
        return r
      }
    } })
    w.provider.writes.length = 0; w.provider.clock = Date.parse(when)
    await quiet(() => reconcileAll(false, { admin, provider, now: new Date(when), sleep: async () => {} })).catch(() => {})
    asPostgres(w)
  }
  for (const [point, left] of [["before row", "none, 0 rows"], ["after row", "none, 1 rows"], ["after device", "2026-01-16T19:00>2026-01-20T17:00, 1 rows"], ["before id", "2026-01-16T19:00>2026-01-20T17:00, 1 rows"]] as ["before row" | "after row" | "after device" | "before id", string][]) {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    await crashAt(w, T0, point)
    check("case B", `crash ${point}: what is left`, left, `${onDevice(w)}, ${w.db.rows("thermostat_schedules").length} rows`)
    const x = await reconcileAt(w, atMin(T0, 1))
    const row = w.db.rows("thermostat_schedules")
    check("case B", `crash ${point}: next run has one schedule, recorded`, "2026-01-16T19:00>2026-01-20T17:00, 1 row, recorded, 0 errors", `${onDevice(w)}, ${row.length} row, ${w.provider.schedules.has(row[0].seam_schedule_id) ? "recorded" : "lost"}, ${x.r.errors.length} errors`)
    check("case B", `crash ${point}: ${left.startsWith("none") ? "created" : "adopted, not created again"}`, left.startsWith("none") ? "ensurePresets,createSchedule" : "none", x.ops)
    check("case B", `crash ${point}: then idle`, "none/none", await again(w, atMin(T0, 1)))
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-15", "2026-01-20", "A")   // already under way
    await crashAt(w, MID, "before id")
    const x = await reconcileAt(w, atMin(MID, 1))
    check("case B", "crash with a running schedule: adopted, kept running", "none, occupied, 1 schedules", `${x.ops}, ${await preset(w)}, ${w.provider.schedules.size} schedules`)
  }
  /** The n-th matching write to thermostat_schedules is refused by the database. */
  const dbFails = (w: World, test: (op: string, p: any) => boolean) => {
    const from = w.db.from.bind(w.db); let on = true
    w.db.from = (t: string) => {
      const q = from(t)
      if (t !== "thermostat_schedules") return q
      for (const op of ["insert", "update"]) {
        const orig = q[op]
        q[op] = (p: any) => {
          if (!on || !test(op, p)) return orig(p)
          const no: any = { eq: () => no, then: (res: any) => Promise.resolve({ error: { message: "db down" } }).then(res) }
          return no
        }
      }
      return q
    }
    return () => { on = false }
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    const fix = dbFails(w, op => op === "insert")
    const x = await reconcileAt(w, T0)
    check("case B", "row cannot be saved: nothing sent, logged", "none, 1 error, 1 sync_log", `${onDevice(w)}, ${x.r.errors.length} error, ${synced(w)} sync_log`)
    fix()
    check("case B", "row cannot be saved: retried on the next run", "2026-01-16T19:00>2026-01-20T17:00", (await reconcileAt(w, atMin(T0, 1)), onDevice(w)))
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    const fix = dbFails(w, (op, p) => op === "update" && !!p.seam_schedule_id)
    for (let m = 0; m < 4; m++) await reconcileAt(w, atMin(T0, m))
    check("case B", "id cannot be saved for 4 runs: one schedule, never deleted", "2026-01-16T19:00>2026-01-20T17:00, 1", `${onDevice(w)}, ${w.provider.schedules.size}`)
    fix(); await reconcileAt(w, atMin(T0, 5))
    check("case B", "id saved once the database works", true, w.provider.schedules.has(w.db.rows("thermostat_schedules")[0].seam_schedule_id))
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20", "A")
    await crashAt(w, T0, "before id"); b.departure = "2026-01-22"
    const x = await reconcileAt(w, atMin(T0, 1))
    check("case B", "dates changed before it was found: adopted, then updated", "update_end/updateSchedule, 2026-01-16T19:00>2026-01-22T17:00", `${x.acts}/${x.ops}, ${onDevice(w)}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20", "A")
    await crashAt(w, T0, "before id"); b.status = "cancelled"
    const x = await reconcileAt(w, atMin(T0, 1))
    check("case B", "cancelled before it was found: found and removed, not orphaned", "delete/deleteSchedule, none, cancelled", `${x.acts}/${x.ops}, ${onDevice(w)}, ${w.db.rows("thermostat_schedules")[0].status}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-15", "2026-01-20", "A")
    await crashAt(w, MID, "before id"); b.status = "cancelled"
    const x = await reconcileAt(w, atMin(MID, 1))
    check("case B", "cancelled while running before it was found: ended, on vacant", "end_now/updateSchedule, vacant", `${x.acts}/${x.ops}, ${await preset(w)}`)
  }
  const untracked = (w: World, name: string | undefined, s: string, e: string) => {
    w.provider.setRawPreset("dev-t1", "occupied", { heat: 68, cool: 74 })
    return w.provider.createSchedule({ device_id: "dev-t1", climate_preset_key: "occupied", name, starts_at: s, ends_at: e, limits: LIMITS })
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    await untracked(w, "Booking A", "2026-01-17T00:00:00.000Z", "2026-01-18T00:00:00.000Z")
    const x = await reconcileAt(w, T0)
    check("case B", "untracked schedule in the way, no row at all: adopted and moved", "move/updateSchedule, 2026-01-16T19:00>2026-01-20T17:00, 1 row", `${x.acts}/${x.ops}, ${onDevice(w)}, ${w.db.rows("thermostat_schedules").length} row`)
    check("case B", "adopted: recorded as an event, next run idle", "1, none/none", `${w.db.rows("thermostat_events").filter(e => e.action === "schedule_adopted").length}, ${await again(w)}`)
  }
  {
    const w = stayWorld(); const a = addBooking(w, "2026-01-16", "2026-01-18", "A"); await reconcileAt(w, T0)
    await untracked(w, "Booking gone", "2026-01-19T00:00:00.000Z", "2026-01-19T06:00:00.000Z")
    a.departure = "2026-01-20"
    const x = await reconcileAt(w, T0)
    check("case B", "untracked schedule blocks an extension: adopted, removed, extended", "delete,update_end, 2026-01-16T19:00>2026-01-20T17:00, 0 errors", `${x.acts}, ${onDevice(w)}, ${x.r.errors.length} errors`)
    check("case B", "adopted for an unknown booking: no booking on the row", "null", w.db.rows("thermostat_schedules")[1].booking_id)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    await untracked(w, "Booking A", "2026-01-16T19:00:00.000Z", "2026-01-20T17:00:00.000Z")
    const fix = dbFails(w, op => op === "insert")
    for (let m = 0; m < 3; m++) await reconcileAt(w, atMin(T0, m))
    check("case B", "adoption cannot be saved: schedule kept, not duplicated", "1, 2026-01-16T19:00>2026-01-20T17:00", `${w.provider.schedules.size}, ${onDevice(w)}`)
    fix(); await reconcileAt(w, atMin(T0, 5))
    check("case B", "adoption saved once the database works", 1, w.db.rows("thermostat_schedules").filter(r => r.seam_schedule_id).length)
  }
  for (const [name, schedName] of [["made by hand", "Holiday"], ["without a name", undefined]] as [string, string | undefined][]) {
    const w = stayWorld(); const a = addBooking(w, "2026-01-16", "2026-01-18", "A"); await reconcileAt(w, T0)
    const id = await untracked(w, schedName, "2026-01-25T00:00:00.000Z", "2026-01-25T06:00:00.000Z")
    a.departure = "2026-01-20"; await reconcileAt(w, T0)
    check("case B", `schedule ${name}: not ours, left alone`, "kept, 1 row", `${w.provider.schedules.has(id) ? "kept" : "gone"}, ${w.db.rows("thermostat_schedules").length} row`)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    const list = w.provider.listSchedules; let n = 0
    w.provider.listSchedules = async () => { n++; throw new Error("list down") }
    for (let m = 0; m < 50; m += 10) await reconcileAt(w, atMin(T0, m))
    check("case B", "device cannot be listed: nothing created, one try, logged once", "none, 1 try, 1 event", `${onDevice(w)}, ${n} try, ${failed(w).length} event`)
    w.provider.listSchedules = list
    check("case B", "device cannot be listed: works at the retry", "2026-01-16T19:00>2026-01-20T17:00", (await reconcileAt(w, atMin(T0, 60)), onDevice(w)))
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20", "A"); await crashAt(w, T0, "before id")
    w.provider.listSchedules = async () => { throw new Error("list down") }; b.status = "cancelled"
    await reconcileAt(w, atMin(T0, 1))
    check("case B", "cannot list: an unsent-looking row is not dropped", "planned", w.db.rows("thermostat_schedules")[0].status)
  }
  {
    const { w, A } = await two(["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-22"])
    const fix = dbFails(w, (op, p) => op === "update" && p.ends_at === "2026-01-19T17:00:00.000Z")
    A.departure = "2026-01-19"; await reconcileAt(w, T0); fix()
    A.departure = "2026-01-18"
    const x = await reconcileAt(w, atMin(T0, 1))
    A.departure = "2026-01-19"; const y = await reconcileAt(w, atMin(T0, 2))
    check("case B", "device ahead of our row: row corrected from the device", "2026-01-16T19:00>2026-01-19T17:00 2026-01-20T19:00>2026-01-22T17:00, 1 corrected", `${onDevice(w)}, ${w.db.rows("thermostat_events").filter(e => e.action === "schedule_corrected").length} corrected${x.r.errors.length + y.r.errors.length ? " errors" : ""}`)
  }

  // 5. Back-off.
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20")
    const bad = broken(w, "createSchedule", "Internal error (https://x.test/request/1)"), presets = { n: 0 }
    const ensure = w.provider.ensurePresets.bind(w.provider)
    w.provider.ensurePresets = async (p: any) => { presets.n++; return ensure(p) }
    for (let m = 0; m < 180; m += 5) await reconcileAt(w, atMin(T0, m))
    check("back-off", "create failing for 3h, run every 5 min", "4 creates, 4 preset writes", `${bad.calls()} creates, ${presets.n} preset writes`)
    check("back-off", "the reason is logged once, attempts counted", "1 event, 1 sync_log, 4 attempts", `${failed(w).length} event, ${synced(w)} sync_log, ${failed(w)[0].response.attempts} attempts`)
    bad.fix()
    await reconcileAt(w, atMin(T0, 240))
    check("back-off", "works again: created and resolved", "2026-01-16T19:00>2026-01-20T17:00 resolved", `${onDevice(w)} ${failed(w)[0].response.resolved_at ? "resolved" : "open"}`)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20")
    const bad = broken(w, "createSchedule")
    for (let h = 0; h < 5; h++) await reconcileAt(w, new Date(Date.parse(T0) + h * 3_600_000 - h * 20_000).toISOString())
    check("back-off", "hourly runs with jitter try every hour", 5, bad.calls())
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    const bad = broken(w, "updateSchedule"); b.departure = "2026-01-22"
    for (let m = 0; m < 50; m += 5) await reconcileAt(w, atMin(T0, m))
    check("back-off", "update failing for 50 min: tried and logged once", "1 try, 1 event, 2026-01-16T19:00>2026-01-20T17:00", `${bad.calls()} try, ${failed(w).length} event, ${onDevice(w)}`)
    b.departure = "2026-01-21"; bad.fix()
    check("back-off", "the guest changes dates again: sent at once", "updateSchedule", (await reconcileAt(w, atMin(T0, 50))).ops)
  }
  {
    const w = stayWorld(); const a = addBooking(w, "2026-01-16", "2026-01-18", "A"); await reconcileAt(w, T0)
    const bad = broken(w, "updateSchedule"); a.departure = "2026-01-19"; await reconcileAt(w, T0)
    addBooking(w, "2026-01-21", "2026-01-23", "B")
    const x = await reconcileAt(w, atMin(T0, 5)); bad.fix()
    check("back-off", "one stay waiting does not hold up another", "create, 1 deferred", `${x.acts}, ${x.r.deferred.length} deferred`)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20"); w.provider.setCapabilities("dev-t1", { heatRange: { min: 61, max: 90 } })
    await quiet(async () => { for (let m = 0; m < 50; m += 5) await reconcileAt(w, atMin(T0, m)) })
    check("back-off", "refused device: logged once, not on every run", "1 device_refused, 1 sync_log", `${w.db.rows("thermostat_events").filter(e => e.action === "device_refused").length} device_refused, ${synced(w)} sync_log`)
    w.provider.setCapabilities("dev-t1", {})
    w.db.rows("thermostat_settings")[0].occupied_heat = 69
    check("back-off", "settings changed: presets tried at once", "ensurePresets,createSchedule", (await reconcileAt(w, atMin(T0, 50))).ops)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20")
    const bad = broken(w, "createSchedule", "a"); await reconcileAt(w, T0); bad.fix()
    const bad2 = broken(w, "createSchedule", "b"); await reconcileAt(w, atMin(T0, 60)); bad2.fix()
    check("back-off", "a different reason is logged again", "a,b", failed(w).map(e => e.response.reason).join(","))
  }
  for (const [name, departure, arrival] of [["same-day check-out before check-in", "2026-01-16", "2026-01-16"], ["departure before arrival", "2026-01-15", "2026-01-16"]]) {
    const w = stayWorld(); addBooking(w, arrival, departure)
    const x = await reconcileAt(w, T0)
    check("stay change", `${name}: nothing sent, error logged`, "none/none, 1 error", `${x.acts}/${x.ops}, ${x.r.errors.length} error`)
    const w2 = stayWorld(); const b = addBooking(w2, arrival, "2026-01-20"); await reconcileAt(w2, T0)
    b.departure = departure
    const y = await reconcileAt(w2, T0)
    check("stay change", `existing stay becomes ${name}: schedule kept`, "none/none, 2026-01-16T19:00>2026-01-20T17:00", `${y.acts}/${y.ops}, ${onDevice(w2)}`)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20")
    w.db.rows("property_operational_info")[0].check_in_time = "4 PM"
    const x = await reconcileAt(w, T0)
    check("stay change", "unreadable check-in time: error, run survives", "none, 1 error", `${x.ops}, ${x.r.errors.length} error`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    b.departure = "2026-01-17"
    const x = await reconcileAt(w, "2026-01-18T18:00:00Z")
    check("stay change", "shortened to an end already past: ended now", "end_now/updateSchedule, 2026-01-16T19:00>2026-01-18T18:00, on vacant", `${x.acts}/${x.ops}, ${onDevice(w)}, on ${await preset(w)}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20", "A"); addBooking(w, "2026-01-21", "2026-01-23", "B")
    await reconcileAt(w, T0)
    b.departure = "2026-01-22"   // now overlaps B, so both become one window
    const x = await reconcileAt(w, T0)
    check("stay change", "extended into the next stay: both kept", "updateSchedule 2026-01-16T19:00>2026-01-21T18:58 2026-01-21T19:00>2026-01-23T17:00", `${x.ops} ${onDevice(w)}`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    b.arrival = "2026-01-17"
    const x = await reconcileAt(w, T0)
    check("stay change", "start moved: in place, nothing deleted", "move/updateSchedule 2026-01-17T19:00>2026-01-20T17:00", `${x.acts}/${x.ops} ${onDevice(w)}`)
    check("stay change", "start moved: next run does nothing", "none/none", await reconcileAt(w, T0).then(y => `${y.acts}/${y.ops}`))
    b.arrival = "2026-01-24"; b.departure = "2026-01-26"
    check("stay change", "moved clear of its old dates: in place, nothing deleted", "move/updateSchedule 2026-01-24T19:00>2026-01-26T17:00", await reconcileAt(w, T0).then(z => `${z.acts}/${z.ops} ${onDevice(w)}`))
    b.arrival = "2026-01-17"; b.departure = "2026-01-20"; await reconcileAt(w, T0)
    const update = w.provider.updateSchedule; w.provider.updateSchedule = async () => { throw new Error("no") }
    b.arrival = "2026-01-18"
    const y = await reconcileAt(w, T0)
    w.provider.updateSchedule = update
    check("stay change", "start move refused: old one kept", "none, 2026-01-17T19:00>2026-01-20T17:00, 1 error", `${y.ops}, ${onDevice(w)}, ${y.r.errors.length} error`)
  }
  {
    const w = stayWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    b.status = "cancelled"
    check("stay change", "cancelled booking is removed", "deleteSchedule", (await reconcileAt(w, T0)).ops)
    check("stay change", "cancelled booking: next run does nothing", "none/none", await reconcileAt(w, T0).then(y => `${y.acts}/${y.ops}`))
  }
}

async function matching() {
  const row = (id: string, start: string, end: string, seam: string | null = "s") => ({ id, booking_id: null, seam_schedule_id: seam, starts_at: start, ends_at: end })
  const want = { start: Date.parse("2026-01-16T19:00:00Z"), end: Date.parse("2026-01-20T17:00:00Z"), booking_id: null, booking_ids: [] as string[] }
  const now  = Date.parse(T0)
  for (const [s, e] of [
    ["2026-01-16T19:00:00+00:00", "2026-01-20T17:00:00+00:00"], ["2026-01-16T19:00:00.000Z", "2026-01-20T17:00:00.000Z"],
    ["2026-01-16 19:00:00+00", "2026-01-20 17:00:00+00"], ["2026-01-16T13:00:00-06:00", "2026-01-20T11:00:00-06:00"],
  ]) {
    const d = diffSchedules([row("1", s, e)], [want], { now, live: true })
    check("matching", `${s} equals 19:00:00.000Z`, "0/0/0", `${d.creates.length}/${d.updates.length}/${d.deletes.length}`)
  }
  const off = diffSchedules([row("1", "2026-01-16T19:00:01+00:00", "2026-01-20T17:00:00+00:00")], [want], { now, live: true })
  check("matching", "one second apart is a different start: moved", "1 move, 0 creates, 0 deletes", `${off.updates.filter(u => u.move).length} move, ${off.creates.length} creates, ${off.deletes.length} deletes`)
  const dup = diffSchedules([row("dry", "2026-01-16T19:00:00+00:00", "2026-01-20T17:00:00+00:00", null), row("real", "2026-01-16T19:00:00Z", "2026-01-20T17:00:00Z")], [want], { now, live: true })
  check("matching", "duplicate rows: the real schedule is kept", "0 creates, deletes dry", `${dup.creates.length} creates, deletes ${dup.deletes.map(d => d.id).join()}`)

  // Unchanged bookings, hourly runs across whole stays, including both DST changes.
  const run = async (name: string, from: string, hours: number, stays: [string, string][], expectedWrites: string) => {
    const w = stayWorld(); stays.forEach(([a, d], i) => addBooking(w, a, d, `b${i}`))
    const writes: string[] = []
    let later = 0, errors = 0
    for (let h = 0; h <= hours; h++) {
      const x = await reconcileAt(w, new Date(Date.parse(from) + h * 3_600_000).toISOString())
      errors += x.r.errors.length
      if (h === 0) writes.push(x.ops); else later += x.r.actions.length + w.provider.writes.length
    }
    check("idempotent", `${name}: first run`, expectedWrites, writes[0])
    check("idempotent", `${name}: ${hours} more hourly runs change nothing`, "0 changes, 0 errors", `${later} changes, ${errors} errors`)
    return w
  }
  await run("one stay, before to after", "2026-01-15T18:00:00Z", 24 * 8, [["2026-01-16", "2026-01-20"]], "ensurePresets,createSchedule")
  await run("spring DST 2026-03-08 mid-stay", "2026-03-05T18:00:00Z", 24 * 7, [["2026-03-06", "2026-03-10"]], "ensurePresets,createSchedule")
  await run("check-in on spring DST day", "2026-03-06T18:00:00Z", 24 * 6, [["2026-03-08", "2026-03-10"]], "ensurePresets,createSchedule")
  await run("fall DST 2026-11-01 mid-stay", "2026-10-29T18:00:00Z", 24 * 7, [["2026-10-30", "2026-11-03"]], "ensurePresets,createSchedule")
  await run("check-out on fall DST day", "2026-10-29T18:00:00Z", 24 * 6, [["2026-10-30", "2026-11-01"]], "ensurePresets,createSchedule")
  await run("back-to-back stays", "2026-01-15T18:00:00Z", 24 * 12, [["2026-01-16", "2026-01-20"], ["2026-01-20", "2026-01-24"]], "ensurePresets,createSchedule,createSchedule")
  const two = await run("two separate stays", "2026-01-15T18:00:00Z", 24 * 12, [["2026-01-16", "2026-01-18"], ["2026-01-22", "2026-01-24"]], "ensurePresets,createSchedule,createSchedule")
  check("idempotent", "finished schedules are closed, not deleted on the device", "done,done", two.db.rows("thermostat_schedules").map(s => s.status).join(","))

  for (const [name, from, stay, expected] of [
    ["spring", "2026-03-05T18:00:00Z", ["2026-03-07", "2026-03-09"], "2026-03-07T19:00>2026-03-09T16:00"],
    ["fall", "2026-10-29T18:00:00Z", ["2026-10-31", "2026-11-02"], "2026-10-31T18:00>2026-11-02T17:00"],
  ] as [string, string, [string, string], string][]) {
    const w = stayWorld(); addBooking(w, stay[0], stay[1]); await reconcileAt(w, from)
    check("matching", `${name} DST stay is 13:00 to 11:00 local`, expected, onDevice(w))
  }
  {
    const w = stayWorld({ dry_run: true }); addBooking(w, "2026-01-16", "2026-01-20")
    const a = await reconcileAt(w, T0), b = await reconcileAt(w, T0)
    check("idempotent", "dry run twice: planned once, nothing sent", "create/none, none/none", `${a.acts}/${a.ops}, ${b.acts}/${b.ops}`)
    w.db.rows("thermostat_settings")[0].dry_run = false
    const c = await reconcileAt(w, T0)
    check("matching", "dry run turned off: planned stay is really created", "ensurePresets,createSchedule, 1 row", `${c.ops}, ${w.db.rows("thermostat_schedules").length} row`)
    check("idempotent", "dry run turned off: next run does nothing", "none/none", await reconcileAt(w, T0).then(y => `${y.acts}/${y.ops}`))
    const b0 = w.db.rows("bookings")[0]; b0.departure = "2026-01-22"
    await reconcileAt(w, T0, true)
    check("matching", "preview of a changed end leaves the real row alone", "2026-01-16T19:00>2026-01-20T17:00", inDb(w))
    check("matching", "the live run after the preview still sends it", "updateSchedule", (await reconcileAt(w, T0)).ops)
  }
  for (const table of ["visible_bookings", "visible_thermostat_schedules", "visible_property_operational_info"]) {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20"); await reconcileAt(w, T0)
    w.provider.writes.length = 0
    const from = w.db.from.bind(w.db)
    const broken: any = { from: (t: string) => {
      const q = from(t)
      if (t === table) q.then = (res: any) => Promise.resolve({ data: null, error: { message: "read failed" } }).then(res)
      return q
    } }
    const r = await rejects(() => reconcileAll(false, { admin: broken, provider: w.provider, now: new Date(T0) }))
    check("matching", `${table} cannot be read: stops, nothing deleted`, "refused, 0 writes", `${r}, ${w.provider.writes.length} writes`)
  }
  {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20")
    const from = w.db.from.bind(w.db)
    const broken: any = { from: (t: string) => {
      const q = from(t)
      if (t === "thermostat_schedules") q.insert = () => ({ then: (res: any) => Promise.resolve({ error: { message: "insert failed" } }).then(res) })
      return q
    } }
    await reconcileAll(false, { admin: broken, provider: w.provider, now: new Date(T0) })
    check("matching", "schedule that cannot be recorded is removed again", "none", onDevice(w))
  }
}

// ── Capability-aware presets ─────────────────────────────────────────────────
async function capabilities() {
  const full = { canHeat: true, canCool: true, canAuto: true, currentMode: "heat", heatRange: { min: 50, max: 90 }, coolRange: { min: 50, max: 90 }, minGapF: 0 }
  const input = { occupied_heat: 68, occupied_cool: 74, vacant_heat: 58, vacant_cool: 82, freeze_floor: 55, limits: LIMITS, min_gap_f: 3 }
  const build = (caps: Partial<typeof full> | Record<string, unknown>, inp: Record<string, unknown> = {}) => {
    try {
      const b = buildDevicePresets({ ...full, ...caps } as DeviceCapabilities, { ...input, ...inp } as any)
      return `${b.mode} ${b.presets.map(p => `${p.heat ?? "-"}/${p.cool ?? "-"}`).join(" ")}`
    } catch (e) { return e instanceof DeviceRefusedError ? `refused ${e.code}` : `error ${(e as Error).message.slice(0, 20)}` }
  }
  const heatOnly = { canCool: false, canAuto: false, coolRange: null }
  const coolOnly = { canHeat: false, canAuto: false, heatRange: null }
  check("caps", "auto device", "heat_cool 68/74 58/82", build({}))
  check("caps", "device gap 10", "heat_cool 68/78 58/82", build({ minGapF: 10 }))
  check("caps", "no auto, set to heat", "heat 68/- 58/-", build({ canAuto: false }))
  check("caps", "no auto, set to cool", "cool -/74 -/82", build({ canAuto: false, currentMode: "cool" }))
  check("caps", "no auto, off: not turned on", "refused no_mode", build({ canAuto: false, currentMode: "off" }))
  check("caps", "no auto, 61F heat minimum, heat", "refused freeze_floor", build({ canAuto: false, heatRange: { min: 61, max: 88 } }))
  check("caps", "no auto, 61F heat minimum, cool", "refused freeze_floor", build({ canAuto: false, currentMode: "cool", heatRange: { min: 61, max: 88 } }))
  check("caps", "no auto, 61F heat minimum, off", "refused freeze_floor", build({ canAuto: false, currentMode: "off", heatRange: { min: 61, max: 88 } }))
  check("caps", "61F minimum refused even when every setpoint fits", "refused freeze_floor", build({ heatRange: { min: 61, max: 88 } }, { vacant_heat: 65 }))
  check("caps", "heat-only", "heat 68/- 58/-", build(heatOnly))
  check("caps", "heat-only, vacant 40 raised to the floor", "heat 68/- 55/-", build(heatOnly, { vacant_heat: 40 }))
  check("caps", "heat-only, configured floor 40 cannot go under 55", "heat 68/- 55/-", build(heatOnly, { vacant_heat: 40, freeze_floor: 40 }))
  check("caps", "heat-only, floor 60 from settings", "heat 68/- 60/-", build(heatOnly, { freeze_floor: 60 }))
  check("caps", "heat-only, minimum 56", "refused freeze_floor", build({ ...heatOnly, heatRange: { min: 56, max: 90 } }))
  check("caps", "heat-only, minimum exactly 55", "heat 68/- 58/-", build({ ...heatOnly, heatRange: { min: 55, max: 90 } }))
  check("caps", "cool-only", "cool -/74 -/82", build(coolOnly))
  check("caps", "cool-only, 40 raised to the cool limit", "cool -/68 -/82", build(coolOnly, { occupied_cool: 40 }))
  check("caps", "cool-only, limit 50 still held at the floor", "cool -/55 -/82", build(coolOnly, { occupied_cool: 40, limits: { heatMaxF: 72, coolMinF: 50 } }))
  check("caps", "cool-only, heat setting does not move cool", "cool -/70 -/82", build(coolOnly, { occupied_heat: 72, occupied_cool: 70 }))
  check("caps", "vacant cool 82 over the device's 80", "refused cool_range", build({ coolRange: { min: 50, max: 80 } }))
  check("caps", "cool limit under the device's cool minimum", "refused cool_limit", build({ coolRange: { min: 70, max: 90 } }))
  check("caps", "heat limit over the device's heat maximum", "refused heat_limit", build({ heatRange: { min: 50, max: 70 } }))
  check("caps", "gap pushes cool over the device maximum", "refused cool_range", build({ minGapF: 25 }, { occupied_cool: 90 }))
  check("caps", "range not reported", "refused no_heat_range", build({ heatRange: null }))
  check("caps", "nothing reported (offline)", "refused no_capabilities", build({ canHeat: false, canCool: false, canAuto: false }))
  check("caps", "NaN setpoint on a cool-only unit", "error Refusing to write no", build(coolOnly, { occupied_cool: NaN }))

  // Parsing, with the shapes the Seam sandbox reports.
  const dev = (flags: object, modes: string[] | undefined, mode: string, r = [50, 90, 50, 90]) => ({
    ...flags,
    properties: {
      available_hvac_mode_settings: modes, current_climate_setting: { hvac_mode_setting: mode }, available_climate_presets: [] as any[],
      min_heating_set_point_fahrenheit: r[0], max_heating_set_point_fahrenheit: r[1], min_cooling_set_point_fahrenheit: r[2], max_cooling_set_point_fahrenheit: r[3],
    },
  })
  const T5     = dev({ can_hvac_heat: true, can_hvac_cool: true, can_hvac_heat_cool: true }, ["off", "cool", "heat", "heat_cool"], "heat")
  const D62    = dev({ can_hvac_heat: true, can_hvac_cool: true }, ["off", "cool", "heat"], "off", [61, 88, 61, 88])
  const T5Heat = dev({ can_hvac_heat: true, can_hvac_heat_cool: true }, ["off", "heat", "heat_cool"], "heat")
  const T5Cool = dev({ can_hvac_cool: true, can_hvac_heat_cool: true }, ["off", "cool", "heat_cool"], "cool")
  const sides  = (d: any) => { const c = parseSeamCapabilities(d); return [c.canHeat && "heat", c.canCool && "cool", c.canAuto && "auto"].filter(Boolean).join("+") || "none" }
  check("caps", "parse T5", "heat+cool+auto", sides(T5))
  check("caps", "parse D62 (no auto)", "heat+cool", sides(D62))
  check("caps", "parse T5-Heat (lists heat_cool, has no cool)", "heat", sides(T5Heat))
  check("caps", "parse T5-Cool (lists heat_cool, has no heat)", "cool", sides(T5Cool))
  check("caps", "parse an offline device", "none", sides({ can_hvac_heat: false, can_hvac_cool: false, properties: {} }))

  // seam.ts with a fake client: what each device would be sent.
  const send = async (d: any, inp: Record<string, unknown> = {}) => {
    const sent: any[] = []
    const put = async (b: any) => { sent.push(b) }
    const client: any = { devices: { get: async () => d }, thermostats: { createClimatePreset: put, updateClimatePreset: put, setFallbackClimatePreset: put, activateClimatePreset: put } }
    const seam = new SeamThermostatProvider("fake", client)
    const r = await rejects(() => seam.ensurePresets({ device_id: "d", ...input, ...inp } as any))
    return `${r}: ${sent.filter(b => b.hvac_mode_setting).map(b => `${b.hvac_mode_setting} ${b.heating_set_point_fahrenheit ?? "-"}/${b.cooling_set_point_fahrenheit ?? "-"}`).join(", ") || "nothing"} (${sent.length} calls)`
  }
  check("caps", "seam.ts T5", "allowed: heat_cool 68/74, heat_cool 58/82 (3 calls)", await send(T5))
  check("caps", "seam.ts D62 is sent nothing", "refused: nothing (0 calls)", await send(D62))
  check("caps", "seam.ts T5-Heat", "allowed: heat 68/-, heat 58/- (3 calls)", await send(T5Heat))
  check("caps", "seam.ts T5-Heat, vacant 40", "allowed: heat 68/-, heat 55/- (3 calls)", await send(T5Heat, { vacant_heat: 40 }))
  check("caps", "seam.ts T5-Cool", "allowed: cool -/74, cool -/82 (3 calls)", await send(T5Cool))
  const activate = async (d: any, preset: any) => {
    d.properties.available_climate_presets = [{ climate_preset_key: "occupied", ...preset }]
    const seam = new SeamThermostatProvider("fake", { devices: { get: async () => d }, thermostats: { activateClimatePreset: async () => {} } } as any)
    return rejects(() => seam.setPreset("d", "occupied", LIMITS))
  }
  check("caps", "activate heat preset on a heat-only unit", "allowed", await activate(T5Heat, { hvac_mode_setting: "heat", heating_set_point_fahrenheit: 68 }))
  check("caps", "activate heat_cool preset on a heat-only unit", "refused", await activate(T5Heat, { hvac_mode_setting: "heat_cool", heating_set_point_fahrenheit: 68, cooling_set_point_fahrenheit: 74 }))
  check("caps", "activate heat preset under the floor", "refused", await activate(T5Heat, { hvac_mode_setting: "heat", heating_set_point_fahrenheit: 54 }))
  check("caps", "activate cool preset under the limit", "refused", await activate(T5Cool, { hvac_mode_setting: "cool", cooling_set_point_fahrenheit: 60 }))
  check("caps", "activate heat preset below the device minimum", "refused", await activate(D62, { hvac_mode_setting: "heat", heating_set_point_fahrenheit: 58 }))
  check("caps", "activate a heat_cool preset with no heat value", "refused", await activate(T5, { hvac_mode_setting: "heat_cool", cooling_set_point_fahrenheit: 74 }))

  const update = async (statusCode: number) => {
    const seam = new SeamThermostatProvider("fake", { thermostats: { schedules: { update: async () => { throw Object.assign(new Error("x"), { statusCode }) } } } } as any)
    try { await seam.updateSchedule("s", { ends_at: "2026-01-20T17:00:00.000Z" }); return "ok" } catch (e) { return e instanceof ScheduleMissingError ? "recreate" : "retry" }
  }
  for (const [code, expected] of [[400, "retry"], [409, "retry"], [404, "recreate"], [401, "retry"], [429, "retry"], [500, "retry"]] as [number, string][]) {
    check("stay change", `seam.ts update answered ${code}`, expected, await update(code))
  }
  let body: any
  await new SeamThermostatProvider("fake", { thermostats: { schedules: { update: async (b: any) => { body = b } } } } as any).updateSchedule("s1", { ends_at: "2026-01-20T17:00:00.000Z" })
  check("stay change", "seam.ts update sends only the id and the new end", '{"thermostat_schedule_id":"s1","ends_at":"2026-01-20T17:00:00.000Z"}', JSON.stringify(body))

  // End to end.
  for (const [name, caps, mode, expected] of [
    ["no auto, 61F minimum", { canAuto: false, heatRange: { min: 61, max: 88 } }, "off", "none, device none, 1 error"],
    ["heat-only", heatOnly, "heat", "ensurePresets,createSchedule, device 2026-01-16T19:00>2026-01-20T17:00, 0 error"],
    ["cool-only", coolOnly, "cool", "ensurePresets,createSchedule, device 2026-01-16T19:00>2026-01-20T17:00, 0 error"],
  ] as [string, any, string, string][]) {
    const w = stayWorld(); addBooking(w, "2026-01-16", "2026-01-20")
    w.provider.setDevice("dev-t1", { hvac_mode_setting: mode }); w.provider.setCapabilities("dev-t1", caps)
    const err = console.error; console.error = () => {}
    const x = await reconcileAt(w, T0)
    console.error = err
    check("caps", `reconcile ${name}`, expected, `${x.ops}, device ${onDevice(w)}, ${x.r.errors.length} error`)
    if (x.r.errors.length) {
      const e = w.db.rows("thermostat_events").find(r => r.action === "device_refused")
      const l = w.db.rows("sync_log").find(r => r.metadata?.device_refused)
      check("caps", "refusal is logged as critical (event + sync_log)", "critical freeze_floor + error critical", `${e?.response.severity} ${e?.response.code} + ${l?.status} ${l?.metadata.severity}`)
    } else {
      check("idempotent", `reconcile ${name}: next run does nothing`, "none/none", await reconcileAt(w, T0).then(y => `${y.acts}/${y.ops}`))
    }
  }
}

// ── Setback policy ───────────────────────────────────────────────────────────
async function setbackPolicy() {
  const policyWorld = (patch: Record<string, unknown> = {}, times: { in?: string; out?: string } = {}) => {
    const w = stayWorld(patch)
    for (const k of ["setback_min_gap_hours", "setback_shallow_gap_hours", "vacant_cool_cap_f"]) {
      w.db.tables.app_settings = w.db.rows("app_settings").filter(r => r.key !== k)
    }
    Object.assign(w.db.rows("property_operational_info")[0], { check_in_time: times.in ?? "16:00:00", check_out_time: times.out ?? "11:00:00" })
    return w
  }
  const at = (base: string, min: number) => new Date(Date.parse(base) + min * MIN).toISOString()
  const D  = "dev-t1"
  const presetNow  = async (w: World) => (await w.provider.getState(D)).active_climate_preset_key
  const pairOf     = (w: World, key: string) => { const p = w.provider.presetOf(D, key); return p ? `${p.heat}/${p.cool}` : "none" }
  /** Hourly runs; the writes after the first one, with the hour they happened. */
  const hourly = async (w: World, from: string, hours: number) => {
    const out: string[] = []
    for (let h = 1; h <= hours; h++) { const x = await reconcileAt(w, at(from, h * 60)); if (x.ops !== "none") out.push(`${h}h:${x.ops}`); if (x.r.errors.length) out.push(`${h}h:ERROR ${x.r.errors[0]}`) }
    return out.join(" ") || "none"
  }

  // ── 1 and 2: what kind of gap ──
  const plan = (stays: [string, string][], out: string, o: Record<string, unknown> = {}) => planWindows(
    stays.map(([arrival, departure], i) => ({ arrival, departure, booking_id: `b${i}` })),
    { checkIn: "16:00:00", checkOut: out, tz: "America/Chicago", warmupMinutes: 180, bufferMinutes: 0, now: Date.parse(T0), setback: { minGapHours: 24, shallowGapHours: 48 }, ...o },
  )
  const ends  = (p: ReturnType<typeof plan>) => p.wanted.map(w => new Date(w.end).toISOString().slice(5, 16)).join(" ")
  const DURING = { now: Date.parse("2026-01-17T00:00:00Z") }   // stay 1 under way
  // Warm-up starts 13:00 local, so check-out at 13:00 the day before is exactly 24 hours.
  for (const [out, name, cls, end] of [
    ["13:01:00", "23h59m", "hold", "01-19T18:58"], ["13:00:00", "exactly 24h", "shallow", "01-18T19:00"], ["12:59:00", "24h01m", "shallow", "01-18T18:59"],
  ]) {
    const p = plan([["2026-01-16", "2026-01-18"], ["2026-01-19", "2026-01-21"]], out, DURING)
    check("setback", `gap ${name}: ${cls}`, `${cls}, stay 1 ends ${end}`, `${p.gap}, stay 1 ends ${ends(p).split(" ")[0]}`)
  }
  for (const [out, name, cls] of [["13:01:00", "47h59m", "shallow"], ["13:00:00", "exactly 48h", "deep"], ["12:59:00", "48h01m", "deep"]]) {
    const p = plan([["2026-01-16", "2026-01-18"], ["2026-01-20", "2026-01-21"]], out, DURING)
    check("setback", `gap ${name}: ${cls}`, `${cls}, not kept`, `${p.gap}, ${p.wanted[0].ownEnd === undefined ? "not kept" : "kept"}`)
  }
  for (const [hours, cls] of [[24, "shallow"], [23.999, "hold"], [48, "deep"], [47.999, "shallow"], [0, "hold"], [-5, "hold"]] as [number, string][]) {
    check("setback", `classify ${hours} hours`, cls, classifyGap(hours * 3_600_000, { minGapHours: 24, shallowGapHours: 48 }))
  }
  check("setback", "classify: no next booking", "deep", classifyGap(null, { minGapHours: 24, shallowGapHours: 48 }))
  check("setback", "no next booking: deep, ends at check-out", "deep, 01-18T17:00", (() => { const p = plan([["2026-01-16", "2026-01-18"]], "11:00:00", DURING); return `${p.gap}, ${ends(p)}` })())
  check("setback", "back-to-back (same day): kept up to the warm-up", "hold, 01-18T18:58", (() => { const p = plan([["2026-01-16", "2026-01-18"], ["2026-01-18", "2026-01-20"]], "11:00:00", DURING); return `${p.gap}, ${ends(p).split(" ")[0]}` })())
  check("setback", "in the gap: the gap we are in counts, not the next one", "shallow", plan([["2026-01-10", "2026-01-15"], ["2026-01-16", "2026-01-18"], ["2026-01-18", "2026-01-20"]], "11:00:00", { now: Date.parse("2026-01-15T20:00:00Z") }).gap)
  check("setback", "check-out buffer does not change the gap", "shallow", plan([["2026-01-16", "2026-01-18"], ["2026-01-19", "2026-01-21"]], "13:00:00", { ...DURING, bufferMinutes: 120 }).gap)
  check("setback", "cold weather does not change the gap", "shallow, 01-19T17:00", (() => {
    const p = plan([["2026-01-16", "2026-01-18"], ["2026-01-19", "2026-01-21"]], "13:00:00", { now: Date.parse("2026-01-19T14:00:00Z"), near: { withinMs: 12 * 3_600_000, minutes: 300, longestMinutes: 300 } })
    return `${p.gap}, ${new Date(p.wanted[0].start).toISOString().slice(5, 16)}`
  })())

  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-18", "2026-01-20", "B")
    const x = await reconcileAt(w, T0)
    check("setback", "back-to-back stays: occupied through the gap", "create,create, 2026-01-16T19:00>2026-01-18T18:58 2026-01-18T19:00>2026-01-20T17:00", `${x.acts}, ${onDevice(w)}`)
    check("setback", "back-to-back stays: hourly to the end, no writes", "none", await hourly(w, T0, 24 * 7))
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-19", "2026-01-21", "B")   // 26 h
    await reconcileAt(w, T0)
    check("setback", "presets written: occupied, deep, shallow", "68/74 58/80 62/78, vacant", `${pairOf(w, "occupied")} ${pairOf(w, "vacant")} ${pairOf(w, "vacant_shallow")}, ${w.provider.fallbackOf(D)}`)
    // A starts 2026-01-16T19:00 (25 h after T0), B starts 2026-01-19T19:00 (97 h).
    check("setback", "26 h gap: fallback shallow during A, deep again during B, nothing else", "25h:setFallback 97h:setFallback", await hourly(w, T0, 24 * 8))
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-19", "2026-01-21", "B")
    await reconcileAt(w, T0); await reconcileAt(w, "2026-01-17T00:00:00Z")
    check("setback", "26 h gap: shallow while A is in house", "vacant_shallow", w.provider.fallbackOf(D))
    w.db.rows("bookings")[0].departure = "2026-01-17"   // early check-out: now 50 h
    await reconcileAt(w, "2026-01-17T18:00:00Z")
    check("setback", "early check-out makes it 50 h: deep, device on it", "vacant, vacant", `${w.provider.fallbackOf(D)}, ${await presetNow(w)}`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-21", "2026-01-23", "B")   // 74 h
    await reconcileAt(w, T0)
    check("setback", "74 h gap: deep, no fallback writes", "none", await hourly(w, T0, 24 * 9))
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A")
    await reconcileAt(w, T0); await reconcileAt(w, "2026-01-17T00:00:00Z")
    w.provider.setDevice(D, { active_climate_preset_key: "vacant" })
    await reconcileAt(w, "2026-01-18T18:00:00Z")   // open-ended, set back deep
    addBooking(w, "2026-01-19", "2026-01-21", "B")
    const x = await reconcileAt(w, "2026-01-18T19:00:00Z")
    check("setback", "booking shortens an open gap to 26 h: shallow at once", "setFallback,setPreset,ensurePresets,createSchedule, vacant_shallow", `${x.ops}, ${await presetNow(w)}`)
    check("setback", "…and then idle", "none", (await reconcileAt(w, "2026-01-18T19:05:00Z")).ops)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A")
    await reconcileAt(w, T0); await reconcileAt(w, "2026-01-17T00:00:00Z")
    w.provider.setDevice(D, { active_climate_preset_key: "Home" })   // somebody chose something else
    await reconcileAt(w, "2026-01-18T18:00:00Z"); addBooking(w, "2026-01-19", "2026-01-21", "B")
    const x = await reconcileAt(w, "2026-01-18T19:00:00Z")
    check("setback", "a preset chosen by hand is not overridden", "setFallback,ensurePresets,createSchedule, Home", `${x.ops}, ${await presetNow(w)}`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A")
    await reconcileAt(w, T0); await reconcileAt(w, "2026-01-17T00:00:00Z"); await reconcileAt(w, "2026-01-18T18:00:00Z")
    addBooking(w, "2026-01-18", "2026-01-20", "B")   // same-day booking after the unit was set back
    const x = await reconcileAt(w, "2026-01-18T18:05:00Z")
    check("setback", "late booking after set back: normal warm-up, not reheated early", "ensurePresets,createSchedule, 2026-01-16T19:00>2026-01-18T17:00 2026-01-18T19:00>2026-01-20T17:00", `${x.ops}, ${onDevice(w)}`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); const b = addBooking(w, "2026-01-18", "2026-01-20", "B")
    await reconcileAt(w, T0)
    b.status = "cancelled"
    const x = await reconcileAt(w, T0)
    check("setback", "next stay cancelled: kept gap given back", "2026-01-16T19:00>2026-01-18T17:00", `${onDevice(w)}${x.r.errors.length ? " errors" : ""}`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); const b = addBooking(w, "2026-01-18", "2026-01-20", "B")
    await reconcileAt(w, T0); await reconcileAt(w, "2026-01-17T00:00:00Z"); w.provider.setDevice(D, { active_climate_preset_key: "occupied" })
    b.status = "cancelled"
    const x = await reconcileAt(w, "2026-01-18T18:00:00Z")   // inside the kept gap
    check("setback", "next stay cancelled inside the kept gap: ended, deep setback", "end_now,", `${x.acts.split(",").filter(a => a === "end_now").join()},`)
    check("setback", "…device on the deep preset", "vacant", await presetNow(w))
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-27", "2026-01-29", "A"); addBooking(w, "2026-01-29", "2026-01-31", "B")   // B is past the 14 days
    const x = await reconcileAt(w, T0)
    check("setback", "a stay past the planning horizon counts for the gap only", "create, 2026-01-27T19:00>2026-01-29T18:58", `${x.acts}, ${onDevice(w)}`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-19", "2026-01-21", "B"); await reconcileAt(w, T0)
    const orig = w.provider.setFallback.bind(w.provider); let n = 0
    w.provider.setFallback = async () => { n++; throw new Error("no") }
    for (let m = 0; m < 50; m += 10) await reconcileAt(w, at("2026-01-17T00:00:00Z", m))
    check("setback", "fallback refused: one try, schedules untouched", "1, 2026-01-16T19:00>2026-01-18T17:00 2026-01-19T19:00>2026-01-21T17:00", `${n}, ${onDevice(w)}`)
    w.provider.setFallback = orig; await reconcileAt(w, at("2026-01-17T00:00:00Z", 60))
    check("setback", "fallback refused: works at the retry", "vacant_shallow", w.provider.fallbackOf(D))
  }
  {
    const w = policyWorld({ dry_run: true }); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-19", "2026-01-21", "B")
    for (let h = 0; h < 60; h += 10) await reconcileAt(w, at(T0, h * 60))
    const total = w.db.rows("thermostat_schedules").length
    check("setback", "dry run: nothing sent, nothing recorded as applied", "0 writes, 2 rows, 0 applied", `${w.provider.writes.length} writes, ${total} rows, ${w.db.rows("thermostat_events").filter(e => e.action === "presets_applied").length} applied`)
  }

  // ── 3: warm-up ──
  const defaults = setbackFrom({})
  for (const [f, min] of [[60, 180], [25.1, 180], [25, 240], [15, 240], [5, 240], [4.9, 300], [-20, 300], [null, 180]] as [number | null, number][]) {
    check("warm-up", `${f === null ? "unknown" : f + "F"} outside, saved 180`, min, warmupMinutes(180, f, defaults))
  }
  for (const [saved, f, min] of [[200, 40, 200], [200, 10, 240], [250, 10, 250], [360, -20, 360], [120, 40, 180], [120, null, 120], [0, null, 0]] as [number, number | null, number][]) {
    check("warm-up", `saved ${saved}, ${f === null ? "unknown" : f + "F"}: never less than saved`, min, warmupMinutes(saved, f, defaults))
  }
  check("warm-up", "not a number is unknown", 180, warmupMinutes(180, NaN, defaults))
  check("warm-up", "changed thresholds and minutes", "100 200 290", [31, 30, 9].map(f => warmupMinutes(60, f, setbackFrom({ warmup_cold_f: 30, warmup_very_cold_f: 10, warmup_mild_minutes: 100, warmup_cold_minutes: 200, warmup_very_cold_minutes: 290 }))).join(" "))
  const run = async (w: World, when: string, f: number | null) => { (w as any).outdoorF = f; return reconcileAt(w, when) }
  for (const [f, start] of [[40, "19:00"], [25, "18:00"], [4, "17:00"], [null, "19:00"]] as [number | null, string][]) {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    const x = await run(w, "2026-01-16T14:00:00Z", f)
    check("warm-up", `new schedule, ${f === null ? "unknown" : f + "F"} outside`, `create 2026-01-16T${start}>2026-01-20T17:00`, `${x.acts} ${onDevice(w)}`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A"); (w as any).outdoorCalls = 0
    await run(w, T0, -20)   // 28 hours before check-in
    check("warm-up", "check-in far away: saved warm-up, weather not asked", "2026-01-16T19:00>2026-01-20T17:00, 0 calls", `${onDevice(w)}, ${(w as any).outdoorCalls} calls`)
    const seen: string[] = []
    for (const [t, f] of [["12:00", 40], ["12:15", 24], ["12:30", 40], ["12:45", 24], ["13:00", null], ["13:15", 3], ["13:30", 60], ["13:45", 10]] as [string, number | null][]) {
      const x = await run(w, `2026-01-16T${t}:00Z`, f); seen.push(x.ops === "none" ? "-" : onDevice(w).slice(11, 16))
    }
    check("warm-up", "changing weather: only ever longer, at most two moves", "- 18:00 - - - 17:00 - -", seen.join(" "))
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A"); await run(w, T0, null)
    await run(w, "2026-01-16T12:00:00Z", 3)
    check("warm-up", "after it started: hourly with changing weather, no writes", "none", await (async () => {
      const out: string[] = []
      for (let h = 18; h < 40; h++) { const x = await run(w, at("2026-01-16T00:00:00Z", h * 60), h % 2 ? 60 : -10); if (x.ops !== "none") out.push(`${h}:${x.ops}`) }
      return out.join() || "none"
    })())
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-14", "2026-01-16", "A"); addBooking(w, "2026-01-16", "2026-01-18", "B")
    await run(w, "2026-01-14T10:00:00Z", null)
    const x = await run(w, "2026-01-16T10:00:00Z", 3)
    check("warm-up", "very cold same-day turnover: earlier one makes room", "update_end,move 2026-01-14T19:00>2026-01-16T16:58 2026-01-16T17:00>2026-01-18T17:00 0 errors", `${x.acts} ${onDevice(w)} ${x.r.errors.length} errors`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-20", "A")
    const [r] = await reconcileAll(false, { admin: w.admin, provider: w.provider, now: new Date("2026-01-16T14:00:00Z"), sleep: async () => {}, outdoor: async () => { throw new Error("weather down") } })
    check("warm-up", "weather lookup fails: saved warm-up, no error", "2026-01-16T19:00>2026-01-20T17:00, 0 errors", `${onDevice(w)}, ${r.errors.length} errors`)
  }

  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-22", "2026-01-24", "B"); await run(w, T0, null)
    await run(w, "2026-01-16T14:00:00Z", 3)
    check("warm-up", "cold now: only the close check-in moves, not the one next week", "2026-01-16T17:00>2026-01-18T17:00 2026-01-22T19:00>2026-01-24T17:00", onDevice(w))
  }
  {
    const w = policyWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20", "A"); addBooking(w, "2026-01-21", "2026-01-23", "B"); await reconcileAt(w, T0)
    await reconcileAt(w, "2026-01-17T00:00:00Z"); b.departure = "2026-01-19"
    const x = await reconcileAt(w, "2026-01-19T18:00:00Z")   // 11:00 check-out just passed, 50 h to B: deep; make it 26 h
    b.departure = "2026-01-20"
    check("setback", "early check-out, deep gap: confirmed on the deep preset", "0 errors, vacant", `${x.r.errors.length} errors, ${await presetNow(w)}`)
  }
  {
    const w = policyWorld(); const b = addBooking(w, "2026-01-16", "2026-01-20", "A"); addBooking(w, "2026-01-20", "2026-01-23", "B"); await reconcileAt(w, T0)
    await reconcileAt(w, "2026-01-17T00:00:00Z"); b.departure = "2026-01-19"   // 26 h before B's warm-up
    const x = await reconcileAt(w, "2026-01-19T18:00:00Z")
    check("setback", "early check-out, shallow gap: ended and confirmed on the shallow preset", "end_now, 0 errors, vacant_shallow", `${x.acts}, ${x.r.errors.length} errors, ${await presetNow(w)}`)
  }
  {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-19", "2026-01-21", "B")
    await reconcileAt(w, T0); await reconcileAt(w, "2026-01-18T20:00:00Z")
    const read = w.provider.getState.bind(w.provider); let n = 0
    w.provider.getState = async (id: string) => { n++; return read(id) }
    for (let m = 5; m < 60; m += 15) await reconcileAt(w, at("2026-01-18T20:00:00Z", m))
    check("setback", "in a shallow gap, nothing changed: the device is not even read", 0, n)
  }

  // ── 4: cooling cap, and both pairs inside every limit ──
  const full = { canHeat: true, canCool: true, canAuto: true, currentMode: "heat", heatRange: { min: 50, max: 90 }, coolRange: { min: 50, max: 95 }, minGapF: 0 }
  const input = { occupied_heat: 68, occupied_cool: 74, vacant_heat: 58, vacant_cool: 82, freeze_floor: 55, limits: LIMITS, min_gap_f: 3, shallow_heat: 62, shallow_cool: 78, vacant_cool_cap: 80 }
  const build = (caps: object = {}, inp: object = {}) => {
    try { const b = buildDevicePresets({ ...full, ...caps } as DeviceCapabilities, { ...input, ...inp } as any); return b.presets.map(p => `${p.heat ?? "-"}/${p.cool ?? "-"}`).join(" ") }
    catch (e) { return e instanceof DeviceRefusedError ? `refused ${e.code}` : "error" }
  }
  check("cool cap", "default: 82 becomes 80", "68/74 58/80 62/78", build())
  check("cool cap", "79.9 and 80 untouched, 80.1 capped", "58/79.9 58/80 58/80", [79.9, 80, 80.1].map(c => build({}, { vacant_cool: c }).split(" ")[1]).join(" "))
  check("cool cap", "cap 77 applies to shallow too", "68/74 58/77 62/77", build({}, { vacant_cool_cap: 77 }))
  check("cool cap", "occupied cool is not capped", "68/85 58/80 62/78", build({}, { occupied_cool: 85 }))
  check("cool cap", "never above what the device allows", "68/74 58/79 62/78", build({ coolRange: { min: 50, max: 79 } }))
  check("cool cap", "never under the cool limit", "68/74 58/68 62/68", build({}, { vacant_cool_cap: 60 }))
  check("cool cap", "gap would break the cap: heat gives way", "68/78 70/80 70/80", build({}, { vacant_heat: 72, min_gap_f: 10 }))
  check("cool cap", "heat gives way down to the freeze floor", "55/80 55/80", build({}, { min_gap_f: 25, occupied_heat: 60 }).split(" ").slice(1).join(" "))
  check("cool cap", "no room above the freeze floor: refused", "refused cool_cap", build({ coolRange: { min: 50, max: 110 } }, { min_gap_f: 26 }))
  check("cool cap", "cool-only unit", "-/74 -/80 -/78", build({ canHeat: false, canAuto: false, heatRange: null }))
  check("cool cap", "no auto, set to heat", "68/- 58/- 62/-", build({ canAuto: false }))
  check("shallow", "freeze floor 63 applies", "63/80 63/78", build({}, { freeze_floor: 63 }).split(" ").slice(1).join(" "))
  check("shallow", "heat limit 61 applies", "58/80 61/78", build({}, { limits: { heatMaxF: 61, coolMinF: 68 } }).split(" ").slice(1).join(" "))
  check("shallow", "cool limit 79 applies", "58/80 62/79", build({}, { limits: { heatMaxF: 72, coolMinF: 79 } }).split(" ").slice(1).join(" "))
  check("shallow", "minimum gap applies", "62/77", build({}, { shallow_cool: 70, min_gap_f: 15 }).split(" ")[2])
  check("shallow", "never deeper than the property's own vacant setpoints", "65/76 65/76", build({}, { vacant_heat: 65, vacant_cool: 76 }).split(" ").slice(1).join(" "))
  check("shallow", "shallow 40 raised to the floor", "55/78", build({}, { vacant_heat: 40, shallow_heat: 40 }).split(" ")[2])
  check("shallow", "device that cannot hold 78 is refused", "refused cool_range", build({ coolRange: { min: 50, max: 73 } }, { occupied_cool: 74 }))

  // ── Settings ──
  const changed = async (edit: (w: World) => void, when = "2026-01-15T18:05:00Z") => {
    const w = policyWorld(); addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-19", "2026-01-21", "B")
    await reconcileAt(w, T0); edit(w)
    const x = await reconcileAt(w, when), y = await reconcileAt(w, at(when, 5))
    return { w, text: `${x.acts}/${x.ops}, then ${y.acts}/${y.ops}` }
  }
  check("settings", "nothing changed", "none/none, then none/none", (await changed(() => {})).text)
  for (const [key, value, preset, pair] of [["setback_shallow_heat_f", 63, "vacant_shallow", "63/78"], ["setback_shallow_cool_f", 77, "vacant_shallow", "62/77"], ["vacant_cool_cap_f", 79, "vacant", "58/79"]] as [string, number, string, string][]) {
    const c = await changed(w => setting(w, key, value))
    check("settings", `${key} ${value}: presets once, no schedule touched`, `none/ensurePresets, then none/none, ${pair}`, `${c.text}, ${pairOf(c.w, preset)}`)
  }
  {
    const c = await changed(w => { w.db.rows("thermostat_settings")[0].vacant_heat = 57 })
    check("settings", "deep setpoints of the property: presets once", "none/ensurePresets, then none/none, 57/80", `${c.text}, ${pairOf(c.w, "vacant")}`)
  }
  {
    const c = await changed(w => setting(w, "setback_min_gap_hours", 30))
    check("settings", "minimum gap 30 h: the 26 h gap is kept, only stay 1's end changes", "update_end/updateSchedule, then none/none, 2026-01-16T19:00>2026-01-19T18:58 2026-01-19T19:00>2026-01-21T17:00", `${c.text}, ${onDevice(c.w)}`)
  }
  {
    const c = await changed(w => setting(w, "setback_shallow_gap_hours", 25), "2026-01-17T00:00:00Z")
    check("settings", "shallow limit 25 h: the 26 h gap is deep, nothing to send", "none/none, then none/none, vacant", `${c.text}, ${c.w.provider.fallbackOf(D)}`)
  }
  for (const key of ["warmup_cold_f", "warmup_very_cold_f", "warmup_mild_minutes", "warmup_cold_minutes", "warmup_very_cold_minutes"]) {
    check("settings", `${key} while no check-in is close: nothing`, "none/none, then none/none", (await changed(w => setting(w, key, SETBACK_FIELDS[SETBACK_KEYS.find(k => SETBACK_FIELDS[k].setting === key)!].fallback + 1))).text)
  }
  {
    const w = policyWorld(); setting(w, "setback_shallow_heat_f", 64)
    check("settings", "device the app never set up, no bookings: nothing sent", "none", (await reconcileAt(w, T0)).ops)
  }
  check("settings", "defaults", "24 48 62 78 80 25 5 180 240 300", SETBACK_KEYS.map(k => defaults[k]).join(" "))
  check("settings", "bad stored values are pulled into range", "168 55 24", (() => { const x = setbackFrom({ setback_shallow_gap_hours: 9999, setback_shallow_heat_f: 40, setback_min_gap_hours: "abc" }); return `${x.shallowGapHours} ${x.shallowHeatF} ${x.minGapHours}` })())
  for (const [name, patch, ok] of [
    ["defaults", {}, true], ["shallow limit under the minimum gap", { setback_shallow_gap_hours: 20 }, false], ["shallow heat over the heat limit", { setback_shallow_heat_f: 73 }, false],
    ["shallow heat at the heat limit", { setback_shallow_heat_f: 72 }, true], ["shallow cool under the cool limit", { setback_shallow_cool_f: 67 }, false], ["cap under the cool limit", { vacant_cool_cap_f: 67 }, false],
    ["shallow pair closer than the gap", { setback_shallow_heat_f: 70, setback_shallow_cool_f: 72 }, false], ["very cold warmer than cold", { warmup_very_cold_f: 30 }, false], ["shorter warm-up when colder", { warmup_cold_minutes: 170 }, false],
  ] as [string, Record<string, number>, boolean][]) check("settings", `validate: ${name}`, ok ? "ok" : "rejected", validateSetback(patch) ? "rejected" : "ok")
  for (const [key, value, ok] of [["setback_shallow_heat_f", "54", false], ["setback_shallow_heat_f", "55", true], ["vacant_cool_cap_f", "91", false], ["vacant_cool_cap_f", "90", true], ["setback_min_gap_hours", "-1", false], ["warmup_cold_minutes", "", false]] as [string, string, boolean][]) {
    const r = await writeAppSettings(newWorld().admin, { [key]: value })
    check("settings", `saving ${key}=${value || "empty"}`, ok ? "ok" : "rejected", r.error ? "rejected" : "ok")
  }

  // ── Alerts know which setback the device was given ──
  for (const [name, fallback, expected] of [["shallow was applied", "vacant_shallow", "none"], ["deep was applied", "vacant", "warning"]] as [string, string, string][]) {
    const w = policyWorld()
    w.db.add("thermostat_events", { thermostat_id: "t1", property_id: "p1", action: "presets_applied", occurred_at: at(NOW.toISOString(), -600), response: { fallback } })
    await feed(w, "t1", [{ ago: 30, heat: 62, cool: 78 }, { ago: 0, heat: 62, cool: 78 }])
    await evaluate(w)
    check("alerts", `62/78 on the device, ${name}`, expected, sev(w, "schedule_drift") === "none" ? "none" : "warning")
  }
}

// ── Presets in use are not changed ───────────────────────────────────────────
async function activePresets() {
  const D  = "dev-t1"
  const at = (base: string, min: number) => new Date(Date.parse(base) + min * MIN).toISOString()
  const pairOf  = (w: World, key: string) => { const p = w.provider.presetOf(D, key); return p ? `${p.heat}/${p.cool}` : "none" }
  const events  = (w: World, action: string) => w.db.rows("thermostat_events").filter(e => e.action === action)
  const defer   = (w: World) => events(w, "presets_deferred").map(e => e.response.presets.join("+")).join(" ") || "none"
  const changes = (w: World) => { const c = w.provider.presetWrites.splice(0).join(", "); return c || "none" }
  const MID = "2026-01-17T18:00:00Z"
  /** One stay, 16 to 20 January, already in house at MID, its presets written. Defaults for the policy. */
  const inHouseWorld = async (second = false) => {
    const w = stayWorld()
    for (const k of ["setback_min_gap_hours", "setback_shallow_gap_hours", "vacant_cool_cap_f"]) w.db.tables.app_settings = w.db.rows("app_settings").filter(r => r.key !== k)
    addBooking(w, "2026-01-16", "2026-01-20", "A")
    if (second) addBooking(w, "2026-01-21", "2026-01-23", "B")
    await reconcileAt(w, T0); w.provider.clock = Date.parse(MID)
    w.provider.setDevice(D, { active_climate_preset_key: "occupied" })
    await reconcileAt(w, MID); changes(w)
    return w
  }
  const own = (w: World, patch: Record<string, unknown>) => Object.assign(w.db.rows("thermostat_settings")[0], patch)

  {
    const w = await inHouseWorld(); own(w, { occupied_heat: 70 })
    const x = await reconcileAt(w, at(MID, 5))
    check("in use", "occupied, occupied preset active, owner changes it: left alone", "none, 68/74, occupied, 0 errors", `${changes(w)}, ${pairOf(w, "occupied")}, ${defer(w)}, ${x.r.errors.length} errors`)
    const ops: string[] = []
    for (let m = 20; m < 24 * 60; m += 15) ops.push((await reconcileAt(w, at(MID, m))).ops)
    check("in use", "…95 more runs: no writes at all, logged once, device not asked", "0, none, 1", `${ops.filter(o => o !== "none").length}, ${changes(w)}, ${events(w, "presets_deferred").length}`)
    await reconcileAt(w, "2026-01-20T17:05:00Z")   // check-out was at 17:00
    check("in use", "…applied once the stay is over", "update occupied, 70/74", `${changes(w)}, ${pairOf(w, "occupied")}`)
    const after: string[] = []
    for (let m = 20; m < 300; m += 15) after.push((await reconcileAt(w, at("2026-01-20T17:05:00Z", m))).ops)
    check("in use", "…and then nothing more", "0, none, 1", `${after.filter(o => o !== "none").length}, ${changes(w)}, ${events(w, "presets_deferred").length}`)
  }
  {
    const w = await inHouseWorld(); own(w, { occupied_heat: 70, vacant_heat: 57 })
    await reconcileAt(w, at(MID, 5))
    check("in use", "occupied: the vacant preset is not in use and is updated", "update vacant, 68/74 57/80, occupied", `${changes(w)}, ${pairOf(w, "occupied")} ${pairOf(w, "vacant")}, ${defer(w)}`)
  }
  for (const [key, value, changed] of [["setback_shallow_heat_f", 63, "update vacant_shallow"], ["vacant_cool_cap_f", 79, "update vacant"], ["setback_min_gap_hours", 30, "none"], ["warmup_cold_minutes", 250, "none"], ["thermostat_limit_heat_max_f", 71, "none"]] as [string, number, string][]) {
    const w = await inHouseWorld(); setting(w, key, value)
    await reconcileAt(w, at(MID, 5))
    check("in use", `schedule running, ${key} changes: occupied preset untouched`, `${changed}, 68/74, none`, `${changes(w)}, ${pairOf(w, "occupied")}, ${defer(w)}`)
  }
  {
    const w = await inHouseWorld(); setting(w, "thermostat_limit_heat_max_f", 66)   // would pull 68 down to 66
    await reconcileAt(w, at(MID, 5))
    check("in use", "schedule running, limit lowered under the active setpoint: still deferred", "none, 68/74, occupied", `${changes(w)}, ${pairOf(w, "occupied")}, ${defer(w)}`)
  }
  {
    const w = await inHouseWorld(); w.provider.setDevice(D, { active_climate_preset_key: null })   // guest turned the dial
    own(w, { occupied_heat: 70 }); await reconcileAt(w, at(MID, 5))
    check("in use", "guest override: the running schedule still protects its preset", "none, 68/74, occupied", `${changes(w)}, ${pairOf(w, "occupied")}, ${defer(w)}`)
  }
  {
    const w = await inHouseWorld(); w.provider.schedules.clear(); w.db.tables.thermostat_schedules = []
    w.provider.createSchedule = async () => { throw new Error("no") }
    w.provider.setDevice(D, { active_climate_preset_key: "vacant" }); own(w, { vacant_heat: 57 })
    await reconcileAt(w, at(MID, 5))
    check("in use", "guest in house without a schedule, on vacant: vacant is protected too", "none, 58/80, vacant", `${changes(w)}, ${pairOf(w, "vacant")}, ${defer(w)}`)
  }
  {
    const w = await inHouseWorld(); await reconcileAt(w, "2026-01-20T17:05:00Z")
    w.provider.setDevice(D, { active_climate_preset_key: "vacant" }); changes(w); own(w, { vacant_heat: 57 })
    await reconcileAt(w, "2026-01-20T17:20:00Z")
    check("in use", "vacant unit on the vacant preset: updated at once", "update vacant, 57/80, none", `${changes(w)}, ${pairOf(w, "vacant")}, ${defer(w)}`)
    const ops: string[] = []
    for (let m = 15; m < 300; m += 15) ops.push((await reconcileAt(w, at("2026-01-20T17:20:00Z", m))).ops)
    check("in use", "…once", "0, none", `${ops.filter(o => o !== "none").length}, ${changes(w)}`)
  }
  {
    const w = await inHouseWorld(); own(w, { occupied_heat: 70 }); await reconcileAt(w, at(MID, 5))
    own(w, { occupied_heat: 68 }); await reconcileAt(w, at(MID, 20))
    check("in use", "change taken back while waiting: nothing is ever written", "none", changes(w))
    await reconcileAt(w, "2026-01-20T17:05:00Z")
    check("in use", "…also not after the stay", "none, 68/74", `${changes(w)}, ${pairOf(w, "occupied")}`)
  }
  {
    const w = await inHouseWorld(); own(w, { occupied_heat: 70 }); await reconcileAt(w, at(MID, 5))
    own(w, { occupied_heat: 71 }); await reconcileAt(w, at(MID, 20)); await reconcileAt(w, at(MID, 35))
    check("in use", "a second change while waiting is logged once more", 2, events(w, "presets_deferred").length)
    await reconcileAt(w, "2026-01-20T17:05:00Z")
    check("in use", "…and the last value is the one applied", "update occupied, 71/74", `${changes(w)}, ${pairOf(w, "occupied")}`)
  }
  {
    const w = await inHouseWorld(); own(w, { occupied_heat: 70 }); await reconcileAt(w, at(MID, 5))
    addBooking(w, "2026-01-24", "2026-01-26", "C")
    const x = await reconcileAt(w, at(MID, 20))
    check("in use", "new booking while waiting: schedule created, preset still untouched", "create, none, 68/74, 1 log", `${x.acts}, ${changes(w)}, ${pairOf(w, "occupied")}, ${events(w, "presets_deferred").length} log`)
  }
  {
    const w = await inHouseWorld(true); own(w, { occupied_heat: 70 }); await reconcileAt(w, at(MID, 5))
    await reconcileAt(w, "2026-01-20T17:05:00Z")
    check("in use", "two stays with a gap: applied in the gap, before the next stay starts", "update occupied, 70/74", `${changes(w)}, ${pairOf(w, "occupied")}`)
  }
  {
    const w = await inHouseWorld(); changes(w); const ops: string[] = []
    for (let m = 5; m < 600; m += 15) ops.push((await reconcileAt(w, at(MID, m))).ops)
    check("in use", "no settings change: never a write", "0, none, none", `${ops.filter(o => o !== "none").length}, ${changes(w)}, ${defer(w)}`)
  }
  {
    const w = await inHouseWorld(); addBooking(w, "2026-01-24", "2026-01-26", "C"); await reconcileAt(w, at(MID, 5))
    check("in use", "a new schedule during a stay does not rewrite unchanged presets", "none", changes(w))
  }
  {
    const w = await inHouseWorld(); own(w, { occupied_heat: 70, dry_run: true }); await reconcileAt(w, at(MID, 5))
    check("in use", "dry run: nothing written or logged as deferred", "none, none", `${changes(w)}, ${defer(w)}`)
  }

  {
    const w = stayWorld()
    for (const k of ["setback_min_gap_hours", "setback_shallow_gap_hours", "vacant_cool_cap_f"]) w.db.tables.app_settings = w.db.rows("app_settings").filter(r => r.key !== k)
    addBooking(w, "2026-01-16", "2026-01-18", "A"); addBooking(w, "2026-01-18", "2026-01-20", "B")
    await reconcileAt(w, T0); await reconcileAt(w, "2026-01-17T18:00:00Z"); changes(w); own(w, { occupied_heat: 70 }); await reconcileAt(w, "2026-01-17T18:05:00Z")
    const ops: string[] = []
    for (let m = 5; m < 110; m += 15) ops.push((await reconcileAt(w, at("2026-01-18T17:00:00Z", m))).ops)   // between the guests, schedule still running
    check("in use", "kept gap between two stays: schedule running, so nothing is tried", "0, none, 68/74", `${ops.filter(o => o !== "none").length}, ${changes(w)}, ${pairOf(w, "occupied")}`)
    await reconcileAt(w, "2026-01-20T17:05:00Z")
    check("in use", "…applied after the last of them", "update occupied, 70/74", `${changes(w)}, ${pairOf(w, "occupied")}`)
  }

  // seam.ts itself, with a fake client.
  const run = async (o: { active?: string | null; running?: string | null; occupied?: boolean; ours?: string | null; fallback?: string; stored?: object[] }) => {
    const sent: string[] = []
    const props: any = {
      available_hvac_mode_settings: ["off", "heat", "cool"], current_climate_setting: { hvac_mode_setting: "heat", climate_preset_key: o.active ?? null },
      min_heating_set_point_fahrenheit: 50, max_heating_set_point_fahrenheit: 72, min_cooling_set_point_fahrenheit: 68, max_cooling_set_point_fahrenheit: 90,
      active_thermostat_schedule: o.running ? { climate_preset_key: o.running } : null, fallback_climate_preset_key: o.fallback ?? "vacant",
      available_climate_presets: o.stored ?? [
        { climate_preset_key: "occupied", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 68 },
        { climate_preset_key: "vacant", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 58 },
      ],
    }
    const put = (op: string) => async (b: any) => { sent.push(`${op} ${b.climate_preset_key}`) }
    const seam = new SeamThermostatProvider("fake", { devices: { get: async () => ({ can_hvac_heat: true, can_hvac_cool: true, properties: props }) },
      thermostats: { createClimatePreset: put("create"), updateClimatePreset: put("update"), setFallbackClimatePreset: put("fallback") } } as any)
    const r = await seam.ensurePresets({ device_id: "d", occupied_heat: 70, occupied_cool: 74, vacant_heat: 57, vacant_cool: 82, freeze_floor: 55, limits: LIMITS, min_gap_f: 3, occupied: o.occupied, runningPreset: o.ours })
    return `${sent.join(", ") || "nothing"} | deferred ${r.deferred.join("+") || "none"}`
  }
  check("in use", "seam.ts: empty unit, vacant active", "update occupied, update vacant | deferred none", await run({ active: "vacant" }))
  check("in use", "seam.ts: occupied unit, occupied active", "update vacant | deferred occupied", await run({ active: "occupied", occupied: true }))
  check("in use", "seam.ts: occupied unit, vacant active", "update occupied | deferred vacant", await run({ active: "vacant", occupied: true }))
  check("in use", "seam.ts: a schedule of ours is running", "update vacant | deferred occupied", await run({ active: null, ours: "occupied" }))
  check("in use", "seam.ts: the device says a schedule is running", "update occupied | deferred vacant", await run({ active: null, running: "vacant" }))
  check("in use", "seam.ts: nothing differs, nothing sent", "nothing | deferred none", await run({ stored: [
    { climate_preset_key: "occupied", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 70, cooling_set_point_fahrenheit: 99 },
    { climate_preset_key: "vacant", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 57.04 },
  ] }))
  check("in use", "seam.ts: other mode or a half degree differs", "update occupied, update vacant | deferred none", await run({ stored: [
    { climate_preset_key: "occupied", hvac_mode_setting: "heat_cool", heating_set_point_fahrenheit: 70, cooling_set_point_fahrenheit: 74 },
    { climate_preset_key: "vacant", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 57.5 },
  ] }))
  check("in use", "seam.ts: missing presets are created, fallback set only if it differs", "create occupied, create vacant, fallback vacant | deferred none", await run({ stored: [], occupied: true, active: "occupied", fallback: "other" }))
}

async function masterSwitch() {
  const run = async (stored: unknown, viaSave: boolean) => {
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addSettings(w, "p1")
    addStay(w, "p1", { checkInAgo: -1440, checkOutIn: 3 * 1440 })
    setting(w, "thermostat_automation_enabled", false)
    // Same writer the Settings page's server action uses.
    if (viaSave) await writeAppSettings(w.admin, { seam_api_key: "", seam_workspace_mode: "sandbox", thermostat_automation_enabled: stored as boolean })
    else setting(w, "thermostat_automation_enabled", stored)
    const value = w.db.rows("app_settings").find(s => s.key === "thermostat_automation_enabled")!.value
    await reconcileAll(false, { admin: w.admin, provider: w.provider, now: NOW })
    return `${typeof value} ${value}, page ${isAutomationEnabled(value) ? "on" : "off"}, ${w.provider.writes.length} writes`
  }
  check("master switch", "saved on from Settings", "boolean true, page on, 2 writes", await run(true, true))
  check("master switch", "saved off from Settings", "boolean false, page off, 0 writes", await run(false, true))
  check("master switch", 'string "true" is saved as a boolean', "boolean true, page on, 2 writes", await run("true", true))
  check("master switch", 'string "false" is saved as a boolean', "boolean false, page off, 0 writes", await run("false", true))
  check("master switch", "nonsense value saves as off", "boolean false, page off, 0 writes", await run("yes", true))
  check("master switch", 'leftover "true" string in the DB stays off', "string true, page off, 0 writes", await run("true", false))
  const w = newWorld()
  const bad = await writeAppSettings(w.admin, { report_email: "a@b.c", thermostat_vacant_min_heat_f: "40" })
  check("master switch", "a rejected save writes nothing at all", "rejected, 0 rows", `${bad.error ? "rejected" : "saved"}, ${w.db.rows("app_settings").filter(s => s.key === "report_email").length} rows`)
}

function freezeFloor() {
  check("freeze floor", "override 40 read back as", 55, effectiveClimate({}, { vacant_min_heat_f: 40 }).vacant_min_heat_f.value)
  check("freeze floor", "default 40 read back as", 55, effectiveClimate({ thermostat_vacant_min_heat_f: 40 }, {}).vacant_min_heat_f.value)
  check("freeze floor", "null override is not 0", 72, effectiveClimate({}, { thermostat_limit_heat_max_f: null }).thermostat_limit_heat_max_f.value)
  const base = Object.fromEntries(LIMIT_KEYS.map(k => [k, effectiveClimate({}, {})[k].value])) as any
  check("freeze floor", "validate: defaults", "ok", validateClimate(base) ?? "ok")
  check("freeze floor", "validate: vacant min 54.9", "rejected", validateClimate({ ...base, vacant_min_heat_f: 54.9 }) ? "rejected" : "ok")
  check("freeze floor", "generic settings save of 40", "rejected", guardSettingEntry("thermostat_vacant_min_heat_f", "40") ? "rejected" : "ok")
  check("freeze floor", "generic settings save of 55", "ok", guardSettingEntry("thermostat_vacant_min_heat_f", "55") ?? "ok")
  check("guest changes", "guest_override_action=revert", "rejected", guardSettingEntry("guest_override_action", "revert") ? "rejected" : "ok")
}

// ── Ingestion ────────────────────────────────────────────────────────────────
async function ingestion() {
  const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1")
  addProperty(w, "ph", { is_hidden: true }); addThermostat(w, "th", "ph")
  const deps = { now: NOW, outdoor: async () => 33 }
  const ev = (id: string, type: string, extra: Record<string, unknown> = {}) =>
    ingestSeamEvent(w.admin, { event_id: id, event_type: type, device_id: "dev-t1", occurred_at: at(5).toISOString(), ...extra }, deps)
  const readings = () => w.db.rows("thermostat_readings")

  check("webhook", "manually_adjusted", "stored", await ev("a", "thermostat.manually_adjusted", { method: "external", heating_set_point_celsius: 20, hvac_mode_setting: "heat" }))
  check("webhook", "Celsius converted, outdoor stored", "68 / 33", `${readings()[0].heat_set_f} / ${readings()[0].outdoor_temp_f}`)
  check("webhook", "same event id again", "duplicate", await ev("a", "thermostat.manually_adjusted", { method: "external" }))
  check("webhook", "rows after duplicate", "1 reading, 1 event", `${readings().length} reading, ${w.db.rows("thermostat_events").length} event`)
  w.db.tables.thermostat_events = []   // reading stored, event row lost: Seam retries
  check("webhook", "retry after a half-finished delivery", "stored", await ev("a", "thermostat.manually_adjusted", { method: "external" }))
  check("webhook", "retry did not duplicate the reading", 1, readings().length)
  check("webhook", "temperature_changed", "stored", await ev("b", "thermostat.temperature_changed", { temperature_fahrenheit: 61 }))
  check("webhook", "climate_preset_activated", "stored", await ev("c", "thermostat.climate_preset_activated", { climate_preset_key: "vacant" }))
  check("webhook", "device.disconnected", "stored", await ev("d", "device.disconnected"))
  check("webhook", "disconnected reading is offline", false, readings()[readings().length - 1].online)
  check("webhook", "device.connected", "stored", await ev("e", "device.connected"))
  check("webhook", "unhandled type", "ignored", await ev("f", "lock.locked"))
  check("webhook", "unknown device", "ignored", await ev("g", "device.connected", { device_id: "nope" }))
  check("webhook", "hidden property's device", "ignored", await ev("h", "device.connected", { device_id: "dev-th" }))
  await ev("i", "thermostat.temperature_changed", { temperature_fahrenheit: 60, occurred_at: "2030-01-01T00:00:00Z" })
  check("webhook", "future timestamp capped at now", NOW.toISOString(), readings()[readings().length - 1].recorded_at)

  // Signature verification, as the route does it
  const secret  = "whsec_" + Buffer.from("thermostat-sim-secret-123").toString("base64")
  const payload = JSON.stringify({ event_id: "x", event_type: "device.connected", device_id: "d" })
  const ts      = new Date()
  const headers = { "Svix-Id": "m1", "Svix-Timestamp": String(Math.floor(ts.getTime() / 1000)), "Svix-Signature": new Webhook(secret).sign("m1", ts, payload) }
  const verify  = (p: string, h: Record<string, string>) => rejects(() => new SeamWebhook(secret).verify(p, h))
  check("signature", "valid", "allowed", await verify(payload, headers))
  check("signature", "tampered body", "refused", await verify(payload.replace("device_id", "device_iX"), headers))
  check("signature", "missing headers", "refused", await verify(payload, {}))
  check("signature", "wrong secret", "refused", await rejects(() => new SeamWebhook("whsec_" + Buffer.from("another-secret-entirely").toString("base64")).verify(payload, headers)))
}

async function weather() {
  let calls = 0
  const ok = (async () => { calls++; return new Response(JSON.stringify({ current: { temperature_2m: 12.5 } })) }) as unknown as typeof fetch
  const t0 = 1_000_000_000
  check("weather", "no coordinates", null, await getOutdoorTempF(null, null, { fetchImpl: ok }))
  check("weather", "coordinates missing: no request made", 0, calls)
  check("weather", "success", 12.5, await getOutdoorTempF(44.26, -88.41, { fetchImpl: ok, now: () => t0 }))
  await getOutdoorTempF(44.26, -88.41, { fetchImpl: ok, now: () => t0 + 29 * MIN })
  check("weather", "cached at 29 min", 1, calls)
  await getOutdoorTempF(44.26, -88.41, { fetchImpl: ok, now: () => t0 + 30 * MIN })
  check("weather", "refetched at 30 min", 2, calls)
  check("weather", "network failure", null, await getOutdoorTempF(10, 10, { fetchImpl: (async () => { throw new Error("down") }) as unknown as typeof fetch }))
  check("weather", "HTTP 500", null, await getOutdoorTempF(11, 11, { fetchImpl: (async () => new Response("", { status: 500 })) as unknown as typeof fetch }))
  check("weather", "bad payload", null, await getOutdoorTempF(12, 12, { fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch }))
}

async function notifications() {
  const on   = { alerts_notifications_enabled: true, alerts_email: "ops@example.com", alerts_quiet_hours_start: "22:00", alerts_quiet_hours_end: "07:00" }
  const crit = { type: "device_offline", severity: "critical" as const, notified_at: null, acknowledged_at: null }
  const ct   = (hhmm: string) => new Date(localToUtc("2026-01-15", hhmm, "America/Chicago"))
  check("notify", "default settings", "disabled", decideNotification(crit, {}, NOW))
  check("notify", "critical, enabled, noon", "send", decideNotification(crit, on, NOW))
  check("notify", "warning", "not_critical", decideNotification({ ...crit, severity: "warning" }, on, NOW))
  check("notify", "info (schedule_drift)", "not_critical", decideNotification({ ...crit, severity: "info" }, on, NOW))
  check("notify", "already sent", "already_sent", decideNotification({ ...crit, notified_at: "x" }, on, NOW))
  for (const type of ALERT_TYPES) {
    const exempt = type === "freeze_risk" || type === "system_off"
    check("notify", `critical ${type} at 02:00`, exempt ? "send" : "quiet_hours", decideNotification({ ...crit, type }, on, ct("02:00")))
  }
  for (const type of ["freeze_risk", "system_off"]) {
    check("notify", `warning ${type} at 02:00`, "not_critical", decideNotification({ ...crit, type, severity: "warning" }, on, ct("02:00")))
    check("notify", `critical ${type} at 02:00, email off`, "disabled", decideNotification({ ...crit, type }, { ...on, alerts_notifications_enabled: false }, ct("02:00")))
    check("notify", `critical ${type} at 02:00, acknowledged`, "acknowledged", decideNotification({ ...crit, type, acknowledged_at: "x" }, on, ct("02:00")))
  }
  for (const [t, quiet] of [["21:59", false], ["22:00", true], ["06:59", true], ["07:00", false]] as [string, boolean][]) {
    check("notify", `quiet hours at ${t}`, quiet, inQuietHours(on, ct(t)))
  }
  const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1")
  await feed(w, "t1", [{ ago: 0, indoor: 40 }])
  const r = await evaluate(w)
  check("notify", "engine run with defaults", "0 sent, 0 errors", `${r.emailsSent} sent, ${r.emailErrors.length} errors`)

  check("time", "check-in 16:00 CST", "2026-01-15T22:00:00.000Z", localToUtc("2026-01-15", "16:00", "America/Chicago"))
  check("time", "check-in 16:00 on spring DST day", "2026-03-08T21:00:00.000Z", localToUtc("2026-03-08", "16:00", "America/Chicago"))
  check("time", "midnight local", "2026-01-15T06:00:00.000Z", localToUtc("2026-01-15", "00:00", "America/Chicago"))
}

// ── Endpoint signatures ──────────────────────────────────────────────────────
async function endpointAuth() {
  const keep = { ...process.env }
  const SECRET = "a1".repeat(32), LEGACY = "legacy-sync-secret", PATH = "/api/thermostats/reconcile"
  process.env.THERMOSTAT_CRON_SECRET = SECRET
  process.env.SYNC_SECRET = LEGACY
  delete process.env.CRON_SECRET
  const now = Date.now(), ts = (ago = 0) => String(Math.floor(now / 1000) - ago)
  const req = (path: string, headers: Record<string, string> = {}, method = "POST") => new Request(`https://fcch-str.vercel.app${path}`, { method, headers })
  const signed = (o: { path?: string; signPath?: string; ago?: number; secret?: string; patch?: Record<string, string> } = {}) => {
    const t = ts(o.ago), path = o.path ?? PATH
    return req(path, { "x-thermostat-timestamp": t, "x-thermostat-signature": signRequest(o.secret ?? SECRET, t, o.signPath ?? path), ...o.patch })
  }
  const auth = (r: Request) => String(authorizeCaller(r, { now }))
  check("auth", "valid signature", "signature", auth(signed()))
  check("auth", "tampered path", "null", auth(signed({ path: "/api/thermostats/poll", signPath: PATH })))
  check("auth", "query added after signing", "null", auth(signed({ path: PATH + "?dry=true", signPath: PATH })))
  check("auth", "119 seconds old", "signature", auth(signed({ ago: 119 })))
  check("auth", "125 seconds old", "null", auth(signed({ ago: 125 })))
  check("auth", "30 seconds ahead (clock difference)", "signature", auth(signed({ ago: -30 })))
  check("auth", "5 minutes ahead", "null", auth(signed({ ago: -300 })))
  check("auth", "timestamp changed after signing", "null", auth(signed({ patch: { "x-thermostat-timestamp": ts(1) } })))
  check("auth", "wrong secret", "null", auth(signed({ secret: "b2".repeat(32) })))
  check("auth", "one character changed", "null", (() => { const r = signed(); const v = r.headers.get("x-thermostat-signature")!; r.headers.set("x-thermostat-signature", (v[0] === "0" ? "1" : "0") + v.slice(1)); return auth(r) })())
  check("auth", "missing headers", "null", auth(req(PATH)))
  check("auth", "missing signature", "null", auth(req(PATH, { "x-thermostat-timestamp": ts() })))
  check("auth", "missing timestamp", "null", auth(req(PATH, { "x-thermostat-signature": signRequest(SECRET, ts(), PATH) })))
  check("auth", "signature of the wrong shape", "null", auth(signed({ patch: { "x-thermostat-signature": "zz" } })))
  check("auth", "timestamp that is not a number", "null", auth(signed({ patch: { "x-thermostat-timestamp": "now" } })))
  check("auth", "legacy secret still works", "secret", auth(req(PATH, { authorization: `Bearer ${LEGACY}` })))
  check("auth", "wrong legacy secret", "null", auth(req(PATH, { authorization: "Bearer nope" })))
  check("auth", "signing secret is not accepted as a bearer token", "null", auth(req(PATH, { authorization: `Bearer ${SECRET}` })))
  process.env.THERMOSTAT_CRON_SECRET = SECRET + "\n"
  check("auth", "trailing newline in the environment variable", "signature", auth(signed()))
  process.env.THERMOSTAT_CRON_SECRET = "short"
  check("auth", "signing secret too short: never accepted", "null", auth(signed({ secret: "short" })))
  delete process.env.THERMOSTAT_CRON_SECRET
  check("auth", "signing secret not set: never accepted", "null", auth(signed({ secret: "x" })))
  delete process.env.SYNC_SECRET
  check("auth", "no secrets at all: bearer 'undefined' refused", "null", auth(req(PATH, { authorization: "Bearer undefined" })))
  check("auth", "no secrets at all: empty bearer refused", "null", auth(req(PATH, { authorization: "Bearer " })))

  // The routes themselves. No database is configured here, so "let in" shows up as a 500.
  for (const k of ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]) delete process.env[k]
  process.env.THERMOSTAT_CRON_SECRET = SECRET; process.env.SYNC_SECRET = LEGACY
  const err = console.error; console.error = () => {}
  for (const [name, post] of [["reconcile", postReconcile], ["poll", postPoll], ["alerts-evaluate", postAlerts], ["cleanup", postCleanup]] as [string, (r: Request) => Promise<Response>][]) {
    const path = `/api/thermostats/${name}`
    const bad  = await post(req(path)), old = await post(signed({ path, ago: 300 })), other = await post(signed({ path, signPath: "/api/thermostats/other" }))
    const sig  = await post(signed({ path })), legacy = await post(req(path, { authorization: `Bearer ${LEGACY}` }))
    check("auth", `${name}: none / old / other path / signed / legacy`, "401 401 401 500 500", [bad, old, other, sig, legacy].map(r => r.status).join(" "))
    check("auth", `${name}: scheduled failures carry no details`, "failed, see logs", (await sig.json()).error)
    check("auth", `${name}: manual failures do`, false, (await legacy.json()).error === "failed, see logs")
  }
  console.error = err
  check("auth", "reconcile GET without CRON_SECRET is refused", 401, (await getReconcile(req(PATH, { authorization: "Bearer undefined" }, "GET"))).status)
  check("auth", "reconcile GET does not take signed calls", 401, (await getReconcile(signed())).status)
  for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]
  Object.assign(process.env, keep)
}

// ── Fixed temperature (monitor only) ─────────────────────────────────────────
const FIXED = { control_mode: "fixed", fixed_heat_f: 68, fixed_hvac_mode: "heat" }
/** Details as the engine writes them, for alerts planted as leftovers. */
const leftover = (message: string) => ({ message, guest_action: "log", setpoint: { heat_f: null, cool_f: null }, indoor_temp_f: null, outdoor_temp_f: null, band: null, limits: null, scheduled_setpoint: null })

/** A live, enabled world (master on, dry-run off) with a booking ahead, so automatic mode would write. */
function liveWorld(props: Record<string, Record<string, unknown>>) {
  const w = newWorld(); setting(w, "thermostat_automation_enabled", true); setting(w, "seam_workspace_mode", "production")
  for (const [p, patch] of Object.entries(props)) {
    addProperty(w, p); addThermostat(w, `t-${p}`, p); addSettings(w, p, patch)
    w.db.add("property_operational_info", { property_id: p, check_in_time: "16:00:00", check_out_time: "11:00:00" })
    w.db.add("bookings", { id: `b-${p}`, property_id: p, arrival: "2026-01-16", departure: "2026-01-20", status: "confirmed", is_block: false })
  }
  return w
}
async function runReconcile(w: World, dry = false) {
  w.provider.writes.length = 0
  w.provider.clock = NOW.getTime()
  const results = await reconcileAll(dry, { admin: w.admin, provider: w.provider, now: NOW, sleep: async () => {}, outdoor: async () => null })
  const writesFor = (p: string) => w.provider.writes.filter(x => x.device_id === `dev-t-${p}`).map(x => x.op).join(",") || "none"
  return { results, writesFor }
}
const rowsFor = (w: World, table: string, p: string) =>
  w.db.rows(table).filter(r => r.property_id === p || r.metadata?.thermostat_id === `t-${p}`).length

async function fixedMode() {
  // 1. Reconcile never touches a fixed thermostat: no presets, fallback, schedules or setpoints.
  {
    const w = liveWorld({ fixed: FIXED })
    const live = await runReconcile(w)
    check("fixed mode", "live run: device writes", "none", live.writesFor("fixed"))
    check("fixed mode", "live run: not in the results", 0, live.results.filter(r => r.property_id === "fixed").length)
    check("fixed mode", "live run: no schedule rows, events or sync_log", "0/0/0",
      `${rowsFor(w, "thermostat_schedules", "fixed")}/${rowsFor(w, "thermostat_events", "fixed")}/${rowsFor(w, "sync_log", "fixed")}`)
    const preview = await runReconcile(w, true)
    check("fixed mode", "Preview (forced dry run) does not list it", 0, preview.results.filter(r => r.property_id === "fixed").length)
    check("fixed mode", "Preview: no writes, no rows", "none, 0", `${preview.writesFor("fixed")}, ${rowsFor(w, "thermostat_events", "fixed")}`)
    // A schedule the app made before the switch is left exactly as it is: no delete, no end, no fallback change.
    w.provider.schedules.set("old", { seam_schedule_id: "old", device_id: "dev-t-fixed", name: "Booking b-fixed", preset: "occupied",
      starts_at: "2026-01-16T22:00:00.000Z", ends_at: "2026-01-20T17:00:00.000Z" } as any)
    const again = await runReconcile(w)
    check("fixed mode", "schedule left from automatic mode is not touched", "none, 1 on device", `${again.writesFor("fixed")}, ${[...w.provider.schedules.values()].filter((s: any) => s.device_id === "dev-t-fixed").length} on device`)
  }

  // 2. Automatic is unchanged: no mode, "automatic", or a typo all behave exactly like before.
  {
    const ops = async (patch: Record<string, unknown>) => {
      const w = liveWorld({ p: patch }); const r = await runReconcile(w)
      return `${r.writesFor("p")} | ${r.results[0]?.actions.map(a => `${a.type} ${a.starts_at}>${a.ends_at}`).join(",")}`
    }
    const before = await ops({})   // the settings row as it is today, without the new columns
    check("fixed mode", "automatic (no column yet) still writes presets and the schedule", true, /ensurePresets/.test(before) && /createSchedule/.test(before))
    check("fixed mode", "control_mode automatic = same writes as before", before, await ops({ control_mode: "automatic", fixed_heat_f: 68, fixed_hvac_mode: "heat" }))
    check("fixed mode", "unknown control_mode is treated as automatic", before, await ops({ control_mode: "Fixed " }))
    // A fixed property next door changes nothing for the others.
    const mixed = liveWorld({ a: {}, fixed: FIXED, b: { control_mode: "automatic" } })
    const m = await runReconcile(mixed)
    check("fixed mode", "mixed: automatic neighbours written as before", `${before.split(" | ")[0]} ${before.split(" | ")[0]} none`,
      `${m.writesFor("a")} ${m.writesFor("b")} ${m.writesFor("fixed")}`)
  }

  // 3. Alerts. Fixed at 68 heat: quiet when right, critical at once when changed, clears when back.
  {
    const w = newWorld(); addProperty(w, "p1", { internal_name: "309 Morrison (Unit 1) - Weekly" })
    w.db.add("thermostats", { id: "t1", property_id: "p1", seam_device_id: "dev-t1", label: "Basement" }); w.provider.setDevice("dev-t1")
    addSettings(w, "p1", FIXED)
    // Leftovers from automatic mode: wrong-vs-plan alerts that must not keep being raised.
    for (const type of ["schedule_drift", "setpoint_out_of_band", "vacant_drift"]) {
      w.db.add("alerts", { type, severity: "info", property_id: "p1", thermostat_id: "t1", dedupe_key: `${type}:thermostat:t1`,
        details: leftover("left over"), opened_at: at(120).toISOString(), resolved_at: null, acknowledged_at: null, notified_at: null })
    }
    await feed(w, "t1", steady(60, { heat: 68, mode: "heat", indoor: 68 }).filter(s => s.ago >= 10))
    await evaluate(w, 20)
    check("fixed alert", "at 68 heat: no fixed alert", "none", sev(w, "fixed_setpoint_changed"))
    check("fixed alert", "leftover schedule-drift / plan alerts resolved", "none", open(w).map(a => a.type).join(",") || "none")

    // Someone turns it down at the thermostat: the webhook stores it and the evaluation fires.
    const ev = (id: string, ago: number, extra: Record<string, unknown>) =>
      ingestSeamEvent(w.admin, { event_id: id, event_type: "thermostat.manually_adjusted", device_id: "dev-t1", occurred_at: at(ago).toISOString(), method: "external", ...extra }, { now: at(ago), outdoor: async () => 20 })
    await ev("adj-1", 5, { heating_set_point_fahrenheit: 64, hvac_mode_setting: "heat" })
    await evaluate(w, 20)
    const a = open(w, "fixed_setpoint_changed")[0]
    check("fixed alert", "webhook change to 64: critical", "critical", sev(w, "fixed_setpoint_changed"))
    check("fixed alert", "message says what, target, who and when",
      `309 Morrison (Unit 1) - Weekly "Basement" thermostat (runs the whole building) was changed to 64°F, should be 68°F heat. Changed at the thermostat or in the Honeywell app on Jan 15, 11:55 AM.`,
      a?.details.message)
    check("fixed alert", "only the fixed alert is open (no schedule drift, no plan alerts)", "fixed_setpoint_changed", open(w).map(x => x.type).join(","))
    check("fixed alert", "critical alert is due for email when email is on", "send",
      decideNotification(a as any, { alerts_notifications_enabled: true, alerts_email: "ops@example.com" }, NOW))

    // Mode switched off: still the same alert, now naming the mode.
    await ev("adj-2", 3, { hvac_mode_setting: "off" })
    await evaluate(w, 20)
    check("fixed alert", "mode off: same alert, updated text", "1, off mode",
      `${open(w, "fixed_setpoint_changed").length}, ${/changed to off mode/.test(open(w, "fixed_setpoint_changed")[0]?.details.message) ? "off mode" : open(w, "fixed_setpoint_changed")[0]?.details.message}`)

    // Back to 68 heat on the next poll: clears by itself.
    await feed(w, "t1", [{ ago: 0, heat: 68, mode: "heat", indoor: 66 }])
    await evaluate(w, 20)
    check("fixed alert", "back at 68 heat: resolved by itself", "none, 1 resolved",
      `${sev(w, "fixed_setpoint_changed")}, ${w.db.rows("alerts").filter(x => x.type === "fixed_setpoint_changed" && x.resolved_at).length} resolved`)
  }
  {
    // Changed with no webhook (seen only by the 30-minute poll): who and when unknown.
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addSettings(w, "p1", FIXED)
    await feed(w, "t1", [...steady(90, { heat: 68, mode: "heat" }).filter(s => s.ago >= 30), { ago: 0, heat: 72, mode: "heat" }])
    await evaluate(w)
    check("fixed alert", "poll sees 72: critical", "critical", sev(w, "fixed_setpoint_changed"))
    check("fixed alert", "no event: says who and when are unknown", true, /changed to 72°F, should be 68°F heat\. Who and when unknown: .*Jan 15, 12:00 PM/.test(open(w, "fixed_setpoint_changed")[0]?.details.message))
  }
  {
    // heat_cool at 68 is still the wrong mode; cool mode too.
    for (const mode of ["heat_cool", "cool"]) {
      const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addSettings(w, "p1", FIXED)
      await feed(w, "t1", [{ ago: 0, heat: 68, mode }])
      await evaluate(w)
      check("fixed alert", `mode ${mode} at 68: critical`, "critical", sev(w, "fixed_setpoint_changed"))
    }
    // A different target is honoured.
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addSettings(w, "p1", { ...FIXED, fixed_heat_f: 70 })
    await feed(w, "t1", [{ ago: 0, heat: 70, mode: "heat" }])
    await evaluate(w)
    check("fixed alert", "target 70, at 70 heat: no alert", "none", sev(w, "fixed_setpoint_changed"))
  }
  {
    // Offline still alerts in fixed mode; stale data neither opens nor clears the fixed alert.
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addSettings(w, "p1", FIXED)
    await feed(w, "t1", [{ ago: 400, heat: 64, mode: "heat" }])
    await evaluate(w)
    check("fixed alert", "no contact for 6h+: device_offline critical", "critical", sev(w, "device_offline"))
    check("fixed alert", "stale reading: fixed alert not opened", "none", sev(w, "fixed_setpoint_changed"))
  }
  {
    // Automatic properties never get the fixed alert, whatever the setpoint.
    const w = newWorld(); addProperty(w, "p1"); addThermostat(w, "t1", "p1"); addSettings(w, "p1")
    await feed(w, "t1", [{ ago: 0, heat: 60, mode: "off" }])
    await evaluate(w)
    check("fixed alert", "automatic property at 60 / off: no fixed alert", "none", sev(w, "fixed_setpoint_changed"))
    // Switching back to automatic resolves a leftover fixed alert.
    w.db.add("alerts", { type: "fixed_setpoint_changed", severity: "critical", property_id: "p1", thermostat_id: "t1", dedupe_key: "fixed_setpoint_changed:thermostat:t1",
      details: leftover("x"), opened_at: at(30).toISOString(), resolved_at: null, acknowledged_at: null, notified_at: null })
    await evaluate(w)
    check("fixed alert", "back to automatic: leftover fixed alert resolved", "none", sev(w, "fixed_setpoint_changed"))
  }

  // 4. Settings validation.
  const ok = { control_mode: "fixed", fixed_heat_f: 68, fixed_hvac_mode: "heat" }
  check("fixed settings", "fixed 68 heat is valid", "null", String(validateControlMode(ok)))
  check("fixed settings", "automatic is valid", "null", String(validateControlMode({ ...ok, control_mode: "automatic" })))
  check("fixed settings", "unknown mode refused", true, validateControlMode({ ...ok, control_mode: "manual" }) !== null)
  check("fixed settings", "setpoint 90 refused", true, validateControlMode({ ...ok, fixed_heat_f: 90 }) !== null)
  check("fixed settings", "setpoint 68.5 refused", true, validateControlMode({ ...ok, fixed_heat_f: 68.5 }) !== null)
  check("fixed settings", "cool mode refused", true, validateControlMode({ ...ok, fixed_hvac_mode: "cool" }) !== null)
  check("fixed settings", "missing columns read as automatic 68 heat", "automatic 68 heat", `${controlModeOf({})} ${fixedTargetOf({}).heatF} ${fixedTargetOf({}).mode}`)
}

// ── Run ──────────────────────────────────────────────────────────────────────
async function main() {
  await rules()
  await scope()
  await lifecycle()
  await clamping()
  await stayChanges()
  await matching()
  await capabilities()
  await setbackPolicy()
  await activePresets()
  await masterSwitch()
  freezeFloor()
  await ingestion()
  await weather()
  await notifications()
  await endpointAuth()
  await fixedMode()

  check("coverage", "every rule opened at least once", ALERT_TYPES.length, ALERT_TYPES.filter(t => typesOpened.has(t)).length)
  check("coverage", `complete, log-only details (${alertsChecked} checks)`, 0, detailsMissing)
  check("safety", "network calls attempted", 0, networkCalls)

  const cols = ["area", "scenario", "expected", "actual"] as const
  const width = Object.fromEntries(cols.map(c => [c, Math.max(c.length, ...lines.map(l => l[c].length))]))
  const row = (l: Record<(typeof cols)[number], string>, res: string) => `| ${cols.map(c => l[c].padEnd(width[c])).join(" | ")} | ${res} |`
  console.log(row({ area: "area", scenario: "scenario", expected: "expected", actual: "actual" }, "res "))
  console.log(`|${cols.map(c => "-".repeat(width[c] + 2)).join("|")}|------|`)
  for (const l of lines) console.log(row(l, l.ok ? "PASS" : "FAIL"))

  const failed = lines.filter(l => !l.ok).length
  console.log(`\n${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
