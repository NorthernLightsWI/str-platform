import type { SetbackSettings, VacantKey } from "@/lib/thermostat/setback"
// Shared types and thresholds for the alerts engine. Pure and client-safe.

import { toNum, type Band, type EffectiveClimate, type SettingsMap } from "@/lib/thermostat/limits"

export type Severity = "info" | "warning" | "critical"

export const ALERT_TYPES = [
  "limit_breach",
  "setpoint_out_of_band",
  "system_off",
  "schedule_drift",
  "repeated_adjustments",
  "freeze_risk",
  "not_reaching_setpoint",
  "fast_drop",
  "vacant_drift",
  "device_offline",
  "fixed_setpoint_changed",
] as const
export type ThermostatAlertType = (typeof ALERT_TYPES)[number]

export const ALERT_LABELS: Record<ThermostatAlertType, string> = {
  limit_breach         : "Installer limit breached",
  setpoint_out_of_band : "Setpoint out of band",
  system_off           : "System off",
  schedule_drift       : "Differs from schedule",
  repeated_adjustments : "Repeated adjustments",
  freeze_risk          : "Freeze risk",
  not_reaching_setpoint: "Not reaching setpoint",
  fast_drop            : "Fast temperature drop",
  vacant_drift         : "Vacant unit too cold",
  device_offline       : "Device offline",
  fixed_setpoint_changed: "Fixed thermostat changed",
}

export const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 }

/** One telemetry sample. Webhooks carry only some fields; null means "not reported". */
export type Reading = {
  recorded_at   : string
  indoor_temp_f : number | null
  heat_set_f    : number | null
  cool_set_f    : number | null
  mode          : string | null
  is_heating    : boolean | null
  is_cooling    : boolean | null
  humidity      : number | null
  online        : boolean | null
  outdoor_temp_f: number | null
  source        : "webhook" | "poll" | "sim"
}

/** A guest stay in epoch ms: check-in to check-out. */
export type Stay = { checkInMs: number; checkOutMs: number }

export type ThermostatPropertySettings = {
  enabled       : boolean
  dry_run       : boolean
  occupied_heat : number
  occupied_cool : number
  vacant_heat   : number
  vacant_cool   : number
  freeze_floor  : number
  control_mode   ?: string | null   // "fixed" = monitor only; anything else is automatic
  fixed_heat_f   ?: number | null
  fixed_hvac_mode?: string | null
}

/** Everything the rules need for one thermostat. Built from the DB or from the simulator. */
export type ThermostatContext = {
  thermostat     : { id: string; label: string }
  property       : { id: string; name: string; is_active: boolean; is_hidden: boolean }
  unitId         : string           // group root, or the property itself
  grouped        : boolean
  readings       : Reading[]        // ascending by recorded_at
  lastOnlineAt   : string | null    // newest reading with online = true, however old
  adjustments    : string[]         // manual adjustments made outside the app
  /** Newest thermostat.manually_adjusted event of any method: who and when, for the fixed-mode alert. */
  lastAdjustment?: { at: string; method: string | null; heat_f: number | null; mode: string | null } | null
  timezone      ?: string
  outdoorTempF   : number | null    // current weather, null when unknown
  stays          : Stay[]           // whole unit
  activeSchedules: { starts_at: string; ends_at: string }[]
  settings       : ThermostatPropertySettings | null
  climate        : EffectiveClimate
  setback     ?: SetbackSettings
  vacantPreset?: VacantKey       // the setback the device was last given
  minGapF        : number
  thresholds     : Thresholds
}

/**
 * "unknown" means the data needed is missing or stale. An unknown rule neither opens nor
 * resolves an alert, so losing telemetry can never silently clear a freeze alert.
 */
export type RuleResult = {
  type     : ThermostatAlertType
  status   : "firing" | "clear" | "unknown"
  severity : Severity
  message  : string
  extra   ?: Record<string, unknown>
}

export type AlertDetails = {
  message      : string
  thermostat   : string
  property     : string
  setpoint     : { heat_f: number | null; cool_f: number | null }
  mode         : string | null
  indoor_temp_f: number | null
  outdoor_temp_f: number | null
  band         : Band
  occupied     : boolean
  limits       : { heat_max_f: number; cool_min_f: number; heat_max_overridden: boolean; cool_min_overridden: boolean }
  scheduled_setpoint: { climate: "occupied" | "vacant"; heat_f: number; cool_f: number; programmed: boolean } | null
  reading_at   : string | null
  evaluated_at : string
  guest_action : "log"
  rule         : Record<string, unknown>
  affected    ?: { thermostat_id: string; thermostat: string; property: string; severity: Severity; message: string }[]
}

export type EvaluatedAlert = RuleResult & {
  dedupe_key   : string
  property_id  : string
  thermostat_id: string
  details      : AlertDetails
}

export type OpenAlert = {
  id             : string
  type           : string
  severity       : Severity
  property_id    : string
  thermostat_id  : string | null
  dedupe_key     : string
  details        : AlertDetails
  opened_at      : string
  acknowledged_at: string | null
  notified_at    : string | null
}

// ── Thresholds ───────────────────────────────────────────────────────────────

export type Thresholds = {
  occupiedLeadHours        : number
  staleMinutes             : number
  outOfBandMinutes         : number
  systemOffMinutes         : number
  systemOffOutdoorF        : number
  systemOffCriticalF       : number
  scheduleDriftF           : number
  repeatedAdjustmentsCount : number
  repeatedAdjustmentsHours : number
  freezeWarningF           : number
  freezeCriticalF          : number
  notReachingGapF          : number
  notReachingMinutes       : number
  fastDropF                : number
  fastDropMinutes          : number
  vacantDriftF             : number
  offlineWarningMinutes    : number
  offlineCriticalMinutes   : number
}

export const THRESHOLD_FIELDS: Record<keyof Thresholds, {
  setting: string; fallback: number; min: number; max: number; label: string; unit: string
}> = {
  occupiedLeadHours       : { setting: "alert_occupied_lead_hours",        fallback: 3,   min: 0,  max: 24,   label: "System off: occupied before check-in",      unit: "hours" },
  staleMinutes            : { setting: "alert_reading_stale_minutes",      fallback: 120, min: 10, max: 1440, label: "Reading goes stale after",      unit: "min" },
  outOfBandMinutes        : { setting: "alert_out_of_band_minutes",        fallback: 20,  min: 0,  max: 1440, label: "Out of band after",             unit: "min" },
  systemOffMinutes        : { setting: "alert_system_off_minutes",         fallback: 30,  min: 0,  max: 1440, label: "System off after",              unit: "min" },
  systemOffOutdoorF       : { setting: "alert_system_off_outdoor_f",       fallback: 50,  min: 0,  max: 80,   label: "System off: cold outdoors below", unit: "°F" },
  systemOffCriticalF      : { setting: "alert_system_off_critical_f",      fallback: 50,  min: 32, max: 70,   label: "System off: critical indoors below", unit: "°F" },
  scheduleDriftF          : { setting: "alert_schedule_drift_f",           fallback: 3,   min: 1,  max: 20,   label: "Schedule drift",                unit: "°F" },
  repeatedAdjustmentsCount: { setting: "alert_repeated_adjustments_count", fallback: 3,   min: 1,  max: 50,   label: "Repeated adjustments",          unit: "count" },
  repeatedAdjustmentsHours: { setting: "alert_repeated_adjustments_hours", fallback: 24,  min: 1,  max: 24,   label: "Repeated adjustments window",   unit: "hours" },
  freezeWarningF          : { setting: "alert_freeze_warning_f",           fallback: 50,  min: 40, max: 65,   label: "Freeze warning below",          unit: "°F" },
  freezeCriticalF         : { setting: "alert_freeze_critical_f",          fallback: 45,  min: 35, max: 60,   label: "Freeze critical below",         unit: "°F" },
  notReachingGapF         : { setting: "alert_not_reaching_gap_f",         fallback: 4,   min: 1,  max: 20,   label: "Not reaching setpoint gap",     unit: "°F" },
  notReachingMinutes      : { setting: "alert_not_reaching_minutes",       fallback: 90,  min: 0,  max: 720,  label: "Not reaching setpoint after",   unit: "min" },
  fastDropF               : { setting: "alert_fast_drop_f",                fallback: 6,   min: 1,  max: 30,   label: "Fast drop",                     unit: "°F" },
  fastDropMinutes         : { setting: "alert_fast_drop_minutes",          fallback: 60,  min: 5,  max: 720,  label: "Fast drop window",              unit: "min" },
  vacantDriftF            : { setting: "alert_vacant_drift_f",             fallback: 3,   min: 0,  max: 20,   label: "Vacant drift",                  unit: "°F" },
  offlineWarningMinutes   : { setting: "alert_offline_warning_minutes",    fallback: 120, min: 5,  max: 2880, label: "Offline warning after",         unit: "min" },
  offlineCriticalMinutes  : { setting: "alert_offline_critical_minutes",   fallback: 360, min: 5,  max: 5760, label: "Offline critical after",        unit: "min" },
}
export const THRESHOLD_KEYS = Object.keys(THRESHOLD_FIELDS) as (keyof Thresholds)[]

export function thresholdsFrom(settings: SettingsMap): Thresholds {
  const out = {} as Thresholds
  for (const key of THRESHOLD_KEYS) {
    const f = THRESHOLD_FIELDS[key]
    out[key] = Math.min(f.max, Math.max(f.min, toNum(settings[f.setting], f.fallback)))
  }
  return out
}
