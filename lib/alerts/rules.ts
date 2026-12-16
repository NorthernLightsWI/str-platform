// Thermostat alert rules. Pure: no DB, no network, no thermostat writes.
//
// Guest changes are LOG ONLY. Nothing here reverts or clamps what a guest does.

import {
  bandOf,
  clampSetpoints,
  FREEZE_FLOOR_F,
  limitsOf,
  type Band,
  type Limits,
} from "@/lib/thermostat/limits"
import { targetPairs } from "@/lib/thermostat/capabilities"
import { fixedTargetOf, isFixedMode } from "@/lib/thermostat/control-mode"
import { occupancyAt, type Occupancy } from "./occupancy"
import { ALERT_TYPES } from "./types"
import type {
  AlertDetails,
  EvaluatedAlert,
  Reading,
  RuleResult,
  Severity,
  ThermostatAlertType,
  ThermostatContext,
} from "./types"

const MIN_MS  = 60_000
const HOUR_MS = 3_600_000

/**
 * Setpoints and mode are event-driven: a webhook fires when they change, so the last
 * value holds for up to a day while the device is still reporting.
 */
const SETPOINT_CARRY_MS = 24 * HOUR_MS

type Sample = {
  at     : number
  indoor : number | null
  heat   : number | null
  cool   : number | null
  mode   : string | null
  outdoor: number | null
  cooling: boolean | null
}

/** Forward-fill partial readings into full samples, dropping values that are too old. */
function fillSamples(readings: Reading[], staleMs: number): Sample[] {
  const held = new Map<string, { value: number | string | boolean; at: number }>()
  const take = <T extends number | string | boolean>(key: string, value: T | null, at: number, maxAge: number): T | null => {
    if (value !== null) held.set(key, { value, at })
    const h = held.get(key)
    return h && at - h.at <= maxAge ? (h.value as T) : null
  }
  return readings.map(r => {
    const at = Date.parse(r.recorded_at)
    return {
      at,
      indoor : take("indoor",  r.indoor_temp_f,  at, staleMs),
      heat   : take("heat",    r.heat_set_f,     at, SETPOINT_CARRY_MS),
      cool   : take("cool",    r.cool_set_f,     at, SETPOINT_CARRY_MS),
      mode   : take("mode",    r.mode,           at, SETPOINT_CARRY_MS),
      outdoor: take("outdoor", r.outdoor_temp_f, at, staleMs),
      cooling: take("cooling", r.is_cooling,     at, staleMs),
    }
  })
}

/**
 * Start of the unbroken run of samples, ending at the newest, where pred is true.
 * Unknown samples (null) are skipped. A gap longer than maxGapMs ends the run.
 */
function streakStart(samples: Sample[], pred: (s: Sample) => boolean | null, maxGapMs: number): number | null {
  let start: number | null = null
  let prev : number | null = null
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]
    if (prev !== null && prev - s.at > maxGapMs) break
    prev = s.at
    const v = pred(s)
    if (v === null) continue
    if (!v) break
    start = s.at
  }
  return start
}

type Env = {
  ctx      : ThermostatContext
  nowMs    : number
  samples  : Sample[]
  fresh    : boolean
  indoor   : number | null
  heat     : number | null
  cool     : number | null
  mode     : string | null
  outdoor  : number | null
  occ      : Occupancy   // check-in to check-out
  preOcc   : Occupancy   // also the lead time before check-in; system_off only
  band     : Band
  limits   : Limits
  scheduled: AlertDetails["scheduled_setpoint"]
}

/** The vacant setpoints the device was given: shallow or deep, with the cool cap. */
function vacantTarget(ctx: ThermostatContext, s: NonNullable<ThermostatContext["settings"]>, limits: Limits) {
  const pairs = targetPairs(
    {
      occupied_heat: s.occupied_heat, occupied_cool: s.occupied_cool, vacant_heat: s.vacant_heat, vacant_cool: s.vacant_cool,
      freeze_floor: s.freeze_floor, limits, min_gap_f: ctx.minGapF,
      shallow_heat: ctx.setback?.shallowHeatF, shallow_cool: ctx.setback?.shallowCoolF, vacant_cool_cap: ctx.setback?.coolCapF,
    },
    { minGapF: ctx.minGapF, floor: Math.max(FREEZE_FLOOR_F, s.freeze_floor) },
  )
  return pairs.find(p => p.key === (ctx.vacantPreset ?? "vacant")) ?? pairs.find(p => p.key === "vacant")!
}

function buildEnv(ctx: ThermostatContext, now: Date): Env {
  const nowMs   = now.getTime()
  const staleMs = ctx.thresholds.staleMinutes * MIN_MS
  const samples = fillSamples(ctx.readings.filter(r => Date.parse(r.recorded_at) <= nowMs), staleMs)

  const lastMeasured = [...ctx.readings].reverse().find(r => Date.parse(r.recorded_at) <= nowMs)
  const last  = samples[samples.length - 1]
  const fresh = !!last && !!lastMeasured && lastMeasured.online !== false && nowMs - last.at <= staleMs

  // The last sample's indoor value may have been carried; require its own age to be fresh too.
  const lastIndoor = [...ctx.readings].reverse().find(r => r.indoor_temp_f !== null && Date.parse(r.recorded_at) <= nowMs)
  const indoorFresh = fresh && !!lastIndoor && nowMs - Date.parse(lastIndoor.recorded_at) <= staleMs

  const occ    = occupancyAt(ctx.stays, nowMs, 0)
  const preOcc = occupancyAt(ctx.stays, nowMs, ctx.thresholds.occupiedLeadHours)
  const band   = bandOf(ctx.climate, occ.occupied)
  const limits = limitsOf(ctx.climate)

  let scheduled: Env["scheduled"] = null
  if (ctx.settings) {
    const s      = ctx.settings
    const active = ctx.activeSchedules.some(a => Date.parse(a.starts_at) <= nowMs && nowMs < Date.parse(a.ends_at))
    const pair   = active
      ? clampSetpoints({ heat: s.occupied_heat, cool: s.occupied_cool }, limits, { minGapF: ctx.minGapF, freezeFloorF: s.freeze_floor })
      : vacantTarget(ctx, s, limits)
    scheduled = {
      climate   : active ? "occupied" : "vacant",
      heat_f    : pair.heat,
      cool_f    : pair.cool,
      programmed: s.enabled && !s.dry_run,   // false: the app has not written it to the device
    }
  }

  return {
    ctx, nowMs, samples, fresh, occ, preOcc, band, limits, scheduled,
    indoor : indoorFresh ? last.indoor : null,
    heat   : fresh ? last.heat : null,
    cool   : fresh ? last.cool : null,
    mode   : fresh ? last.mode : null,
    outdoor: ctx.outdoorTempF,
  }
}

const result = (type: ThermostatAlertType, status: RuleResult["status"], severity: Severity, message: string, extra?: Record<string, unknown>): RuleResult =>
  ({ type, status, severity, message, extra })

const clear   = (type: ThermostatAlertType) => result(type, "clear", "info", "")
const unknown = (type: ThermostatAlertType, why: string) => result(type, "unknown", "info", why)

const minutes = (ms: number) => Math.floor(ms / MIN_MS)

// ── Rules ────────────────────────────────────────────────────────────────────

/** Heat above heat max, or cool below cool min: the installer lock was reset, removed or factory reset. */
function limitBreach(e: Env): RuleResult {
  const type = "limit_breach"
  if (e.heat === null && e.cool === null) return unknown(type, "No current setpoints")
  const parts: string[] = []
  if (e.heat !== null && e.heat > e.limits.heatMaxF) parts.push(`heat setpoint ${e.heat}°F is above the ${e.limits.heatMaxF}°F limit`)
  if (e.cool !== null && e.cool < e.limits.coolMinF) parts.push(`cool setpoint ${e.cool}°F is below the ${e.limits.coolMinF}°F limit`)
  if (parts.length === 0) return clear(type)
  return result(type, "firing", "warning", `${parts.join(" and ")} — the installer lock was reset, removed or factory reset`, {
    heat_set_f: e.heat, heat_max_f: e.limits.heatMaxF, cool_set_f: e.cool, cool_min_f: e.limits.coolMinF,
  })
}

/**
 * Setpoints the mode is acting on: heat → heat, cool → cool, off → neither, everything else
 * (heat_cool, auto, eco, not reported) → both.
 */
function activeSetpoints(mode: string | null, heat: number | null, cool: number | null) {
  return {
    heat: mode === "cool" || mode === "off" ? null : heat,
    cool: mode === "heat" || mode === "off" ? null : cool,
  }
}

function setpointOutOfBand(e: Env): RuleResult {
  const type = "setpoint_out_of_band"
  if (e.mode === "off") return clear(type)   // system_off covers this
  const { heat, cool } = activeSetpoints(e.mode, e.heat, e.cool)
  if (heat === null && cool === null) return unknown(type, "No current setpoint for the active mode")

  if (heat !== null && heat < FREEZE_FLOOR_F) {
    return result(type, "firing", "warning", `Heat setpoint ${heat}°F is under the ${FREEZE_FLOOR_F}°F freeze floor`, {
      immediate: true, freeze_floor_f: FREEZE_FLOOR_F,
    })
  }

  const out = (h: number | null, c: number | null, mode: string | null): boolean | null => {
    if (mode === "off") return false
    const a = activeSetpoints(mode, h, c)
    if (a.heat === null && a.cool === null) return null
    return (a.heat !== null && a.heat < e.band.minHeatF) || (a.cool !== null && a.cool > e.band.maxCoolF)
  }
  if (!out(e.heat, e.cool, e.mode)) return clear(type)

  // Judge the run against the current band, and never count time before that band applied.
  const run   = streakStart(e.samples, s => out(s.heat, s.cool, s.mode), SETPOINT_CARRY_MS)
  const start = Math.max(run ?? e.nowMs, e.occ.sinceMs)
  const held  = minutes(e.nowMs - start)
  if (held < e.ctx.thresholds.outOfBandMinutes) return clear(type)

  const parts: string[] = []
  if (heat !== null && heat < e.band.minHeatF) parts.push(`heat ${heat}°F is below the ${e.band.name} minimum ${e.band.minHeatF}°F`)
  if (cool !== null && cool > e.band.maxCoolF) parts.push(`cool ${cool}°F is above the ${e.band.name} maximum ${e.band.maxCoolF}°F`)
  return result(type, "firing", "warning", `${parts.join(" and ")} for ${held} min`, {
    immediate: false, held_minutes: held, threshold_minutes: e.ctx.thresholds.outOfBandMinutes,
  })
}

function systemOff(e: Env): RuleResult {
  const type = "system_off"
  const t = e.ctx.thresholds
  if (e.mode === null) return unknown(type, "Mode not reported")
  if (e.mode !== "off") return clear(type)

  const cold = e.outdoor === null ? null : e.outdoor < t.systemOffOutdoorF
  const { preOcc } = e
  if (!preOcc.occupied && cold === null) return unknown(type, "Vacant and outdoor temperature unknown")
  if (!preOcc.occupied && !cold) return clear(type)

  // The 30 minutes start when the mode is off AND a reason to care applies.
  const offStart  = streakStart(e.samples, s => (s.mode === null ? null : s.mode === "off"), SETPOINT_CARRY_MS) ?? e.nowMs
  const coldStart = streakStart(e.samples, s => (s.outdoor === null ? null : s.outdoor < t.systemOffOutdoorF), SETPOINT_CARRY_MS) ?? offStart
  const careStart = Math.min(preOcc.occupied ? preOcc.sinceMs : Infinity, cold ? coldStart : Infinity)
  const held      = minutes(e.nowMs - Math.max(offStart, careStart))

  const critical = e.indoor !== null && e.indoor < t.systemOffCriticalF
  if (!critical && held < t.systemOffMinutes) return clear(type)

  const why = [preOcc.reason === "active_booking" ? "the unit is occupied" : preOcc.occupied ? `check-in is within ${t.occupiedLeadHours} hours` : null, cold ? `it is ${e.outdoor}°F outside` : null].filter(Boolean).join(" and ")
  return result(type, "firing", critical ? "critical" : "warning",
    `System is off while ${why} (${held} min)${critical ? `, indoor ${e.indoor}°F` : ""}`, {
      held_minutes: held, threshold_minutes: t.systemOffMinutes, occupancy: preOcc.reason, cold_outdoors: cold,
    })
}

function scheduleDrift(e: Env): RuleResult {
  const type = "schedule_drift"
  if (!e.scheduled?.programmed) return clear(type)   // nothing on the device to drift from
  if (e.heat === null && e.cool === null) return unknown(type, "No current setpoints")
  const heatDiff = e.heat === null ? 0 : Math.abs(e.heat - e.scheduled.heat_f)
  const coolDiff = e.cool === null ? 0 : Math.abs(e.cool - e.scheduled.cool_f)
  if (Math.max(heatDiff, coolDiff) < e.ctx.thresholds.scheduleDriftF) return clear(type)
  return result(type, "firing", "info",
    `Setpoints ${e.heat ?? "—"}/${e.cool ?? "—"}°F differ from the ${e.scheduled.climate} schedule ${e.scheduled.heat_f}/${e.scheduled.cool_f}°F`, {
      heat_diff_f: heatDiff, cool_diff_f: coolDiff, threshold_f: e.ctx.thresholds.scheduleDriftF,
    })
}

function repeatedAdjustments(e: Env): RuleResult {
  const type = "repeated_adjustments"
  const t    = e.ctx.thresholds
  const from = e.nowMs - t.repeatedAdjustmentsHours * HOUR_MS
  const hits = e.ctx.adjustments.filter(a => Date.parse(a) >= from && Date.parse(a) <= e.nowMs)
  if (hits.length < t.repeatedAdjustmentsCount) return clear(type)
  return result(type, "firing", "warning", `${hits.length} manual adjustments in ${t.repeatedAdjustmentsHours} hours`, {
    count: hits.length, window_hours: t.repeatedAdjustmentsHours, adjustments: hits.slice(-10),
  })
}

function freezeRisk(e: Env): RuleResult {
  const type = "freeze_risk"
  const t    = e.ctx.thresholds
  if (e.indoor === null) return unknown(type, "No current indoor temperature")
  if (e.indoor >= t.freezeWarningF) return clear(type)
  const critical = e.indoor < t.freezeCriticalF
  return result(type, "firing", critical ? "critical" : "warning",
    `Indoor ${e.indoor}°F is below ${critical ? t.freezeCriticalF : t.freezeWarningF}°F`, {
      warning_f: t.freezeWarningF, critical_f: t.freezeCriticalF,
    })
}

/** Gap between setpoint and indoor temperature on whichever side the current mode is working. */
function reachGap(mode: string | null, indoor: number | null, heat: number | null, cool: number | null) {
  if (indoor === null || mode === "off") return null
  const heatGap = mode !== "cool" && heat !== null ? heat - indoor : -Infinity
  const coolGap = mode !== "heat" && cool !== null ? indoor - cool : -Infinity
  if (heatGap === -Infinity && coolGap === -Infinity) return null
  return heatGap >= coolGap ? { side: "heat", gap: heatGap } : { side: "cool", gap: coolGap }
}

/** Only for occupied units: the warm-up deadline is the check-in time of the current stay. */
function notReachingSetpoint(e: Env): RuleResult {
  const type = "not_reaching_setpoint"
  const t    = e.ctx.thresholds
  if (!e.occ.occupied || e.occ.checkInMs === null) return clear(type)
  if (e.mode === "off") return clear(type)   // system_off covers this
  const now = reachGap(e.mode, e.indoor, e.heat, e.cool)
  if (!now) return unknown(type, "Indoor temperature or setpoint missing")
  if (now.gap < t.notReachingGapF) return clear(type)

  const run = streakStart(e.samples, s => {
    const g = reachGap(s.mode, s.indoor, s.heat, s.cool)
    return g === null ? (s.mode === "off" ? false : null) : g.gap >= t.notReachingGapF
  }, t.staleMinutes * MIN_MS)
  const held = minutes(e.nowMs - Math.max(run ?? e.nowMs, e.occ.checkInMs))
  if (held < t.notReachingMinutes) return clear(type)

  return result(type, "firing", "warning",
    `Indoor ${e.indoor}°F is ${now.gap.toFixed(1)}°F short of the ${now.side} setpoint for ${held} min past warm-up`, {
      side: now.side, gap_f: now.gap, held_minutes: held,
      warmup_deadline: new Date(e.occ.checkInMs).toISOString(), outdoor_temp_f: e.outdoor,
    })
}

function fastDrop(e: Env): RuleResult {
  const type = "fast_drop"
  const t    = e.ctx.thresholds
  if (e.indoor === null) return unknown(type, "No current indoor temperature")
  const from   = e.nowMs - t.fastDropMinutes * MIN_MS
  const window = e.ctx.readings.filter(r => {
    const at = Date.parse(r.recorded_at)
    return r.indoor_temp_f !== null && at >= from && at <= e.nowMs
  })
  if (window.length === 0) return unknown(type, "No indoor readings in the window")
  const peak = window.reduce((a, b) => (b.indoor_temp_f! > a.indoor_temp_f! ? b : a))
  const drop = peak.indoor_temp_f! - e.indoor
  if (drop < t.fastDropF) return clear(type)

  // Ignore a drop the air conditioning made, including a cycle that ended before this reading.
  const peakMs = Date.parse(peak.recorded_at)
  if (e.samples.some(s => s.at >= peakMs && (s.cooling === true || s.mode === "cool"))) return clear(type)
  return result(type, "firing", "warning",
    `Indoor fell ${drop.toFixed(1)}°F (${peak.indoor_temp_f}→${e.indoor}°F) within ${t.fastDropMinutes} min`, {
      drop_f: drop, from_f: peak.indoor_temp_f, peak_at: peak.recorded_at, window_minutes: t.fastDropMinutes,
    })
}

function vacantDrift(e: Env): RuleResult {
  const type = "vacant_drift"
  if (e.occ.occupied) return clear(type)
  if (e.indoor === null) return unknown(type, "No current indoor temperature")
  const s = e.ctx.settings
  const target = s
    ? vacantTarget(e.ctx, s, e.limits).heat
    : e.heat
  if (target === null) return unknown(type, "No vacant heat setpoint")
  const below = target - e.indoor
  if (below <= e.ctx.thresholds.vacantDriftF) return clear(type)
  return result(type, "firing", "warning",
    `Vacant unit is ${below.toFixed(1)}°F below its ${target}°F vacant heat setpoint`, {
      vacant_heat_f: target, below_f: below, threshold_f: e.ctx.thresholds.vacantDriftF,
      target_source: s ? "thermostat_settings" : "device_setpoint",
    })
}

function deviceOffline(e: Env): RuleResult {
  const type = "device_offline"
  const t    = e.ctx.thresholds
  const past = e.ctx.readings.filter(r => Date.parse(r.recorded_at) <= e.nowMs)
  const lastOnlineMs = e.ctx.lastOnlineAt ? Date.parse(e.ctx.lastOnlineAt) : null

  // Offline since the first "offline" report after last contact, else since last contact.
  const firstOffline = past.find(r => r.online === false && (lastOnlineMs === null || Date.parse(r.recorded_at) > lastOnlineMs))
  const sinceMs      = firstOffline ? Date.parse(firstOffline.recorded_at) : lastOnlineMs
  if (sinceMs === null) return unknown(type, "Device has never reported")

  const held = minutes(e.nowMs - sinceMs)
  if (held < t.offlineWarningMinutes) return clear(type)
  const critical = held >= t.offlineCriticalMinutes
  return result(type, "firing", critical ? "critical" : "warning",
    `${firstOffline ? "Device reported offline" : "No contact from device"} for ${Math.floor(held / 60)}h ${held % 60}m`, {
      offline_since: new Date(sinceMs).toISOString(), held_minutes: held,
      reason: firstOffline ? "reported_offline" : "no_telemetry",
    })
}

// ── Fixed temperature (monitor only) ─────────────────────────────────────────

const fmtWhen = (ms: number, tz: string) =>
  new Date(ms).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

const whoChanged = (method: string | null) =>
  method === "external" ? "at the thermostat or in the Honeywell app"
  : method === "seam"   ? "through Seam by another app or person (this app never writes to it)"
  : "by an unknown method"

/**
 * Fixed mode: the setpoint must be the target and the mode must be heat. Fires at once (critical)
 * and clears by itself when the thermostat is back at the target. Unknown when there is no fresh
 * reading: device_offline covers that, and losing telemetry never clears the alert.
 */
function fixedSetpointChanged(e: Env): RuleResult {
  const type   = "fixed_setpoint_changed"
  const target = fixedTargetOf(e.ctx.settings)
  const wrongHeat = (heat: number | null, mode: string | null) =>
    mode !== null && mode !== target.mode ? true : heat === null ? null : Math.abs(heat - target.heatF) >= 0.5
  if (!e.fresh) return unknown(type, "No current reading")

  const wrongMode = e.mode !== null && e.mode !== target.mode
  const wrong     = wrongHeat(e.heat, e.mode)
  if (wrong === null) return unknown(type, "Setpoint not reported")
  if (!wrong) return clear(type)

  const tz    = e.ctx.timezone ?? "America/Chicago"
  const now   = wrongMode
    ? `${e.mode} mode${e.heat !== null && e.mode !== "off" && e.mode !== "cool" ? ` at ${e.heat}°F` : ""}`
    : `${e.heat}°F`
  const since = streakStart(e.samples, s => wrongHeat(s.heat, s.mode), SETPOINT_CARRY_MS) ?? e.nowMs
  // Only an adjustment from around the time it went wrong explains it.
  const last  = e.ctx.lastAdjustment
  const adj   = last && Date.parse(last.at) >= since - 30 * MIN_MS && Date.parse(last.at) <= e.nowMs ? last : null
  const who  = adj
    ? `Changed ${whoChanged(adj.method)} on ${fmtWhen(Date.parse(adj.at), tz)}.`
    : `Who and when unknown: no change event was received; first seen in the reading of ${fmtWhen(since, tz)}.`
  const name  = `${e.ctx.property.name} "${e.ctx.thermostat.label}" thermostat (runs the whole building)`

  return result(type, "firing", "critical", `${name} was changed to ${now}, should be ${target.heatF}°F ${target.mode}. ${who}`, {
    target_heat_f: target.heatF, target_mode: target.mode, heat_set_f: e.heat, mode: e.mode,
    wrong_since: new Date(since).toISOString(),
    changed_at: adj?.at ?? null, changed_by: adj ? whoChanged(adj.method) : null, method: adj?.method ?? null,
  })
}

const RULES = [
  limitBreach, setpointOutOfBand, systemOff, scheduleDrift, repeatedAdjustments,
  freezeRisk, notReachingSetpoint, fastDrop, vacantDrift, deviceOffline,
]

/** In fixed mode only these run; every other type is reported clear, so leftover alerts resolve. */
const FIXED_RULES = [fixedSetpointChanged, deviceOffline, freezeRisk]

// ── Evaluation ───────────────────────────────────────────────────────────────

/** Visible, active properties only. */
export function isEligible(p: { is_active: boolean; is_hidden: boolean }): boolean {
  return p.is_active && !p.is_hidden
}

/** Grouped listings share one alert per type; otherwise one per thermostat and type. */
export function dedupeKey(type: string, ctx: Pick<ThermostatContext, "grouped" | "unitId" | "thermostat">): string {
  return ctx.grouped ? `${type}:unit:${ctx.unitId}` : `${type}:thermostat:${ctx.thermostat.id}`
}

export function evaluateThermostat(ctx: ThermostatContext, now: Date): EvaluatedAlert[] {
  if (!isEligible(ctx.property)) return []
  const env  = buildEnv(ctx, now)
  // Explain with the last known values even when they are too old to open an alert.
  const last = env.samples[env.samples.length - 1]
  const base: Omit<AlertDetails, "message" | "rule"> = {
    thermostat    : ctx.thermostat.label,
    property      : ctx.property.name,
    setpoint      : { heat_f: last?.heat ?? null, cool_f: last?.cool ?? null },
    mode          : last?.mode ?? null,
    indoor_temp_f : env.indoor ?? last?.indoor ?? null,
    outdoor_temp_f: env.outdoor,
    band          : env.band,
    occupied      : env.occ.occupied,
    limits        : {
      heat_max_f: env.limits.heatMaxF,
      cool_min_f: env.limits.coolMinF,
      heat_max_overridden: ctx.climate.thermostat_limit_heat_max_f.overridden,
      cool_min_overridden: ctx.climate.thermostat_limit_cool_min_f.overridden,
    },
    scheduled_setpoint: env.scheduled,
    reading_at    : last ? new Date(last.at).toISOString() : null,
    evaluated_at  : now.toISOString(),
    guest_action  : "log",
  }

  // Automatic: the usual rules, plus fixed_setpoint_changed reported clear so a leftover one resolves.
  const results: RuleResult[] = isFixedMode(ctx.settings)
    ? (() => {
        const ran = FIXED_RULES.map(rule => rule(env))
        return [...ran, ...ALERT_TYPES.filter(t => !ran.some(r => r.type === t)).map(clear)]
      })()
    : [...RULES.map(rule => rule(env)), clear("fixed_setpoint_changed")]

  return results.map(r => {
    return {
      ...r,
      dedupe_key   : dedupeKey(r.type, ctx),
      property_id  : ctx.property.id,
      thermostat_id: ctx.thermostat.id,
      details      : { ...base, message: r.message, rule: r.extra ?? {} },
    }
  })
}
