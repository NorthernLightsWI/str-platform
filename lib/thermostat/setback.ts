// Setback policy: when an empty unit is set back, how far, and how long the warm-up is.
// Pure module: no DB, no network, client-safe. Values live in app_settings; nothing has to be saved
// for the defaults to apply.

import { FREEZE_FLOOR_F, MIN_GAP_SETTING, limitsOf, effectiveClimate, toNum, toNumOrNull, type SettingsMap } from "./limits"

export type SetbackSettings = {
  minGapHours    : number
  shallowGapHours: number
  shallowHeatF   : number
  shallowCoolF   : number
  coolCapF       : number
  coldF          : number
  veryColdF      : number
  mildMinutes    : number
  coldMinutes    : number
  veryColdMinutes: number
}

/** Warm-ups this long can make an earlier stay give up part of its schedule; see the Settings note. */
export const LONG_WARMUP_MINUTES = 300

export const SETBACK_FIELDS: Record<keyof SetbackSettings, {
  setting: string; fallback: number; min: number; max: number; label: string; unit: string
}> = {
  minGapHours    : { setting: "setback_min_gap_hours",      fallback: 24,  min: 0,              max: 168, label: "Set back only if empty for at least", unit: "hours" },
  shallowGapHours: { setting: "setback_shallow_gap_hours",  fallback: 48,  min: 0,              max: 168, label: "Shallow setback if empty for less than", unit: "hours" },
  shallowHeatF   : { setting: "setback_shallow_heat_f",     fallback: 62,  min: FREEZE_FLOOR_F, max: 80,  label: "Shallow setback heat", unit: "°F" },
  shallowCoolF   : { setting: "setback_shallow_cool_f",     fallback: 78,  min: 60,             max: 90,  label: "Shallow setback cool", unit: "°F" },
  coolCapF       : { setting: "vacant_cool_cap_f",          fallback: 80,  min: 60,             max: 90,  label: "Vacant cool never above", unit: "°F" },
  coldF          : { setting: "warmup_cold_f",              fallback: 25,  min: -60,            max: 70,  label: "Cold at or below", unit: "°F outside" },
  veryColdF      : { setting: "warmup_very_cold_f",         fallback: 5,   min: -60,            max: 70,  label: "Very cold below", unit: "°F outside" },
  mildMinutes    : { setting: "warmup_mild_minutes",        fallback: 180, min: 0,              max: 720, label: "Warm-up above that", unit: "min" },
  coldMinutes    : { setting: "warmup_cold_minutes",        fallback: 240, min: 0,              max: 720, label: "Warm-up when cold", unit: "min" },
  veryColdMinutes: { setting: "warmup_very_cold_minutes",   fallback: 300, min: 0,              max: 720, label: "Warm-up when very cold", unit: "min" },
}
export const SETBACK_KEYS = Object.keys(SETBACK_FIELDS) as (keyof SetbackSettings)[]

/** Values outside the allowed range are pulled into it. */
export function setbackFrom(settings: SettingsMap): SetbackSettings {
  const out = {} as SetbackSettings
  for (const key of SETBACK_KEYS) {
    const f = SETBACK_FIELDS[key]
    out[key] = Math.min(f.max, Math.max(f.min, toNum(settings[f.setting], f.fallback)))
  }
  return out
}

/** Guard for every writer of a single setting. */
export function guardSetbackEntry(key: string, value: unknown): string | null {
  const f = SETBACK_KEYS.map(k => SETBACK_FIELDS[k]).find(x => x.setting === key)
  if (!f) return null
  const n = toNumOrNull(value)
  return n === null || n < f.min || n > f.max ? `${f.label} must be between ${f.min} and ${f.max} ${f.unit}` : null
}

/** Checks the whole set against itself and against the default limits. Error message or null. */
export function validateSetback(settings: SettingsMap): string | null {
  const s      = setbackFrom(settings)
  const limits = limitsOf(effectiveClimate(settings, null))
  const gap    = Math.max(0, toNum(settings[MIN_GAP_SETTING], 3))
  if (s.shallowGapHours < s.minGapHours) return "The shallow limit cannot be shorter than the minimum gap"
  if (s.shallowHeatF > limits.heatMaxF) return `Shallow setback heat cannot be above the ${limits.heatMaxF}°F heat limit`
  if (s.shallowCoolF < limits.coolMinF) return `Shallow setback cool cannot be below the ${limits.coolMinF}°F cool limit`
  if (s.coolCapF < limits.coolMinF) return `The vacant cool cap cannot be below the ${limits.coolMinF}°F cool limit`
  if (Math.min(s.shallowCoolF, s.coolCapF) - s.shallowHeatF < gap) return `Shallow heat and cool must be at least ${gap}°F apart`
  if (s.coolCapF < FREEZE_FLOOR_F + gap) return "The vacant cool cap leaves no room above the freeze floor"
  if (s.veryColdF > s.coldF) return "Very cold cannot be warmer than cold"
  if (s.coldMinutes < s.mildMinutes || s.veryColdMinutes < s.coldMinutes) return "Warm-up cannot get shorter as it gets colder"
  return null
}

// ── Gaps ─────────────────────────────────────────────────────────────────────

/** hold = keep the occupied setpoints; shallow / deep = which setback. null = no next booking. */
export type GapClass = "hold" | "shallow" | "deep"
export function classifyGap(gapMs: number | null, s: Pick<SetbackSettings, "minGapHours" | "shallowGapHours">): GapClass {
  if (gapMs === null) return "deep"
  if (gapMs < s.minGapHours * 3_600_000) return "hold"
  return gapMs < s.shallowGapHours * 3_600_000 ? "shallow" : "deep"
}

// ── Setpoints ────────────────────────────────────────────────────────────────

export type VacantKey = "vacant" | "vacant_shallow"
export const VACANT_KEYS: readonly string[] = ["vacant", "vacant_shallow"]

/** Shallow is never deeper than the property's own vacant setpoints. */
export function shallowPair(
  vacant: { heat: number; cool: number },
  s     : Pick<SetbackSettings, "shallowHeatF" | "shallowCoolF">,
): { heat: number; cool: number } {
  return { heat: Math.max(vacant.heat, s.shallowHeatF), cool: Math.min(vacant.cool, s.shallowCoolF) }
}

// ── Warm-up ──────────────────────────────────────────────────────────────────

/**
 * Weather now says nothing about a check-in days away, so only close check-ins are scaled.
 * Inside this time a warm-up can only get longer, so a changing temperature never moves a
 * schedule back and forth.
 */
export function weatherWindowMs(s: SetbackSettings, savedMinutes: number): number {
  return Math.max(12 * 60, longestWarmup(s, savedMinutes) + 120) * 60_000
}

export function longestWarmup(s: SetbackSettings, savedMinutes: number): number {
  return Math.max(savedMinutes, s.mildMinutes, s.coldMinutes, s.veryColdMinutes)
}

/** Never shorter than the saved setting. Unknown weather = the saved setting. */
export function warmupMinutes(savedMinutes: number, outdoorF: number | null, s: SetbackSettings): number {
  if (outdoorF === null || !Number.isFinite(outdoorF)) return savedMinutes
  const band = outdoorF > s.coldF ? s.mildMinutes : outdoorF >= s.veryColdF ? s.coldMinutes : s.veryColdMinutes
  return Math.max(savedMinutes, band)
}
