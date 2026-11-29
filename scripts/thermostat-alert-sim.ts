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
import { getOutdoorTempF } from "../lib/weather"
import { ingestSeamEvent, pollThermostats } from "../lib/thermostat/ingest"
import { clampSetpoints, effectiveClimate, guardSettingEntry, validateClimate, LIMIT_KEYS } from "../lib/thermostat/limits"
import { reconcileAll } from "../lib/thermostat/reconcile"
import { SeamThermostatProvider } from "../lib/thermostat/seam"
import { SimulatedThermostatProvider } from "../lib/thermostat/simulated"
import { localToUtc } from "../lib/thermostat/time"
import type { DeviceState } from "../lib/thermostat/provider"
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
    devices: { get: async () => ({ properties: { available_climate_presets: devicePresets, min_heating_cooling_delta_fahrenheit: 5 } }) },
    thermostats: {
      createClimatePreset: async (b: any) => { sent.push(b) }, updateClimatePreset: async (b: any) => { sent.push(b) },
      setFallbackClimatePreset: async () => {}, activateClimatePreset: async (b: any) => { sent.push(b) },
      schedules: { create: async (b: any) => { sent.push(b); return { thermostat_schedule_id: "s" } } },
    },
  }
  const seam   = new SeamThermostatProvider("fake", fake)
  const clamps = await seam.ensurePresets({ device_id: "d", occupied_heat: 78, occupied_cool: 66, vacant_heat: 50, vacant_cool: 82, freeze_floor: 55, limits: LIMITS, min_gap_f: 3 })
  const body = (k: string) => { const b = sent.find(x => x.climate_preset_key === k); return `${b.heating_set_point_fahrenheit}/${b.cooling_set_point_fahrenheit}` }
  check("clamp", "seam.ts occupied 78/66, device gap 5", "72/77", body("occupied"))
  check("clamp", "seam.ts vacant 50/82", "55/82", body("vacant"))
  check("clamp", "seam.ts reports the clamps", "heat_limit_max,cool_limit_min,min_gap,freeze_floor", clamps.map(x => x.reason).join(","))
  sent.length = 0
  devicePresets = [{ climate_preset_key: "occupied", heating_set_point_fahrenheit: 80, cooling_set_point_fahrenheit: 82 }]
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

// ── Run ──────────────────────────────────────────────────────────────────────
async function main() {
  await rules()
  await scope()
  await lifecycle()
  await clamping()
  await masterSwitch()
  freezeFloor()
  await ingestion()
  await weather()
  await notifications()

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
