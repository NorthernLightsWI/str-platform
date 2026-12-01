// Installer limits, comfort bands and the freeze floor.
//
// The installer limits were set by hand on the physical thermostats. Seam is not
// assumed to expose them, so the app stores its own copy (app_settings defaults plus
// nullable per-property overrides). Pure module: no DB, no network, client-safe.

/** Hard floor. Not configurable: every path that reads or writes a heat value applies it. */
export const FREEZE_FLOOR_F = 55

export type Limits = { heatMaxF: number; coolMinF: number }
export type Band   = { name: "occupied" | "vacant"; minHeatF: number; maxCoolF: number }

export type OverrideKey =
  | "thermostat_limit_heat_max_f"
  | "thermostat_limit_cool_min_f"
  | "occupied_min_heat_f"
  | "occupied_max_cool_f"
  | "vacant_min_heat_f"
  | "vacant_max_cool_f"

export type PropertyOverrides = Partial<Record<OverrideKey, number | string | null>>

/** Override column → app_settings default key, fallback, and allowed range. */
export const LIMIT_FIELDS: Record<OverrideKey, {
  setting: string; fallback: number; min: number; max: number; label: string
}> = {
  thermostat_limit_heat_max_f: { setting: "thermostat_limit_heat_max_f",    fallback: 72, min: FREEZE_FLOOR_F, max: 95, label: "Heat max" },
  thermostat_limit_cool_min_f: { setting: "thermostat_limit_cool_min_f",    fallback: 68, min: FREEZE_FLOOR_F, max: 95, label: "Cool min" },
  occupied_min_heat_f        : { setting: "thermostat_occupied_min_heat_f", fallback: 64, min: FREEZE_FLOOR_F, max: 95, label: "Occupied min heat" },
  occupied_max_cool_f        : { setting: "thermostat_occupied_max_cool_f", fallback: 78, min: FREEZE_FLOOR_F, max: 99, label: "Occupied max cool" },
  vacant_min_heat_f          : { setting: "thermostat_vacant_min_heat_f",   fallback: 55, min: FREEZE_FLOOR_F, max: 95, label: "Vacant min heat" },
  vacant_max_cool_f          : { setting: "thermostat_vacant_max_cool_f",   fallback: 85, min: FREEZE_FLOOR_F, max: 99, label: "Vacant max cool" },
}
export const LIMIT_KEYS = Object.keys(LIMIT_FIELDS) as OverrideKey[]

export const MIN_GAP_SETTING   = "thermostat_min_heat_cool_gap_f"
export const DEFAULT_MIN_GAP_F = 3

export type SettingsMap = Record<string, unknown>

/** Finite number or null. null and "" are "not set", never 0. */
export function toNumOrNull(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null
  if (typeof raw !== "string" || raw.trim() === "") return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

export function toNum(raw: unknown, fallback: number): number {
  return toNumOrNull(raw) ?? fallback
}

/** Settings may be stored as a JSON boolean or the string "true". */
export function toBool(raw: unknown): boolean {
  return raw === true || raw === "true"
}

export type EffectiveValue   = { value: number; defaultValue: number; overridden: boolean }
export type EffectiveClimate = Record<OverrideKey, EffectiveValue>

/** Defaults + per-property overrides. Values outside the allowed range are pulled into it. */
export function effectiveClimate(
  settings : SettingsMap,
  overrides: PropertyOverrides | null | undefined,
): EffectiveClimate {
  const out = {} as EffectiveClimate
  for (const key of LIMIT_KEYS) {
    const f        = LIMIT_FIELDS[key]
    const fit      = (n: number) => Math.min(f.max, Math.max(f.min, n))
    const def      = fit(toNum(settings[f.setting], f.fallback))
    const override = toNumOrNull(overrides?.[key])
    out[key] = { value: override === null ? def : fit(override), defaultValue: def, overridden: override !== null }
  }
  return out
}

export function limitsOf(c: EffectiveClimate): Limits {
  return { heatMaxF: c.thermostat_limit_heat_max_f.value, coolMinF: c.thermostat_limit_cool_min_f.value }
}

export function bandOf(c: EffectiveClimate, occupied: boolean): Band {
  return occupied
    ? { name: "occupied", minHeatF: c.occupied_min_heat_f.value, maxCoolF: c.occupied_max_cool_f.value }
    : { name: "vacant",   minHeatF: c.vacant_min_heat_f.value,   maxCoolF: c.vacant_max_cool_f.value }
}

export function minGapOf(settings: SettingsMap): number {
  return Math.max(0, toNum(settings[MIN_GAP_SETTING], DEFAULT_MIN_GAP_F))
}

// ── Clamping ─────────────────────────────────────────────────────────────────

export type ClampRecord = {
  field : "heat" | "cool"
  from  : number
  to    : number
  reason: "heat_limit_max" | "freeze_floor" | "cool_limit_min" | "min_gap" | "cool_cap"
}

export type ClampResult = { heat: number; cool: number; clamps: ClampRecord[] }

/**
 * Fit a heat/cool pair to the installer limits, the freeze floor and the minimum gap.
 * The freeze floor wins over the heat limit. A gap that is too small is fixed by raising
 * cool, which can never break either limit.
 */
export function clampSetpoints(
  input : { heat: number; cool: number },
  limits: Limits,
  opts  : { minGapF?: number; freezeFloorF?: number } = {},
): ClampResult {
  const numbers = [input.heat, input.cool, limits.heatMaxF, limits.coolMinF]
  if (!numbers.every(Number.isFinite)) {
    throw new Error(`Refusing to write non-numeric setpoints or limits: ${JSON.stringify({ input, limits })}`)
  }
  const floor  = Math.max(FREEZE_FLOOR_F, toNum(opts.freezeFloorF, FREEZE_FLOOR_F))
  const gap    = Math.max(0, toNum(opts.minGapF, DEFAULT_MIN_GAP_F))
  const clamps : ClampRecord[] = []
  let { heat, cool } = input

  if (heat > limits.heatMaxF) {
    clamps.push({ field: "heat", from: heat, to: limits.heatMaxF, reason: "heat_limit_max" })
    heat = limits.heatMaxF
  }
  if (heat < floor) {
    clamps.push({ field: "heat", from: heat, to: floor, reason: "freeze_floor" })
    heat = floor
  }
  if (cool < limits.coolMinF) {
    clamps.push({ field: "cool", from: cool, to: limits.coolMinF, reason: "cool_limit_min" })
    cool = limits.coolMinF
  }
  if (cool - heat < gap) {
    clamps.push({ field: "cool", from: cool, to: heat + gap, reason: "min_gap" })
    cool = heat + gap
  }

  return { heat, cool, clamps }
}

/** Final gate used by providers: may a preset already on the device be activated or scheduled? */
export function assertPresetWithinLimits(
  preset: { key: string; heat: number | null; cool: number | null } | null,
  limits: Limits,
): void {
  if (!preset) throw new Error("Refusing: climate preset does not exist on the device, so its setpoints cannot be checked")
  if (preset.heat === null && preset.cool === null) {
    throw new Error(`Refusing: preset "${preset.key}" has no setpoints to check against the limits`)
  }
  // The per-property freeze floor can exceed a low heat limit, so never reject a heat value at the floor.
  if (preset.heat !== null && (preset.heat > Math.max(limits.heatMaxF, FREEZE_FLOOR_F) || preset.heat < FREEZE_FLOOR_F)) {
    throw new Error(`Refusing: preset "${preset.key}" heat ${preset.heat}°F is outside ${FREEZE_FLOOR_F}–${limits.heatMaxF}°F`)
  }
  const coolFloor = Math.max(limits.coolMinF, FREEZE_FLOOR_F)
  if (preset.cool !== null && preset.cool < coolFloor) {
    throw new Error(`Refusing: preset "${preset.key}" cool ${preset.cool}°F is below ${coolFloor}°F`)
  }
}

// ── Validation (shared by UI and server actions) ─────────────────────────────

/** Validate a full set of climate values. Returns an error message or null. */
export function validateClimate(values: Record<OverrideKey, number>): string | null {
  for (const key of LIMIT_KEYS) {
    const f = LIMIT_FIELDS[key]
    const v = values[key]
    if (!Number.isFinite(v)) return `${f.label} must be a number`
    if (v < f.min) return `${f.label} cannot be below ${f.min}°F (freeze floor)`
    if (v > f.max) return `${f.label} cannot be above ${f.max}°F`
  }
  for (const b of ["occupied", "vacant"] as const) {
    const minHeat = values[`${b}_min_heat_f`]
    const maxCool = values[`${b}_max_cool_f`]
    if (minHeat > values.thermostat_limit_heat_max_f) return `${b} min heat is above the heat limit max`
    if (maxCool < values.thermostat_limit_cool_min_f) return `${b} max cool is below the cool limit min`
    if (minHeat >= maxCool) return `${b} min heat must be below ${b} max cool`
  }
  return null
}

/** Guard for generic app_settings writers, so no save path can go under the freeze floor. */
export function guardSettingEntry(key: string, value: unknown): string | null {
  if (key === "guest_override_action" && value !== "log") return 'guest_override_action only supports "log"'
  const field = Object.values(LIMIT_FIELDS).find(f => f.setting === key)
  if (field) {
    const n = toNumOrNull(value)
    if (n === null) return `${field.label} must be a number`
    if (n < field.min || n > field.max) return `${field.label} must be between ${field.min} and ${field.max}°F`
  }
  if (key === MIN_GAP_SETTING) {
    const n = toNumOrNull(value)
    if (n === null || n < 0 || n > 15) return "Minimum heat/cool gap must be between 0 and 15°F"
  }
  return null
}
