// What one device can actually hold, and the presets built for it. Pure module: no DB, no network.
//
// Every check happens before anything is written. If the freeze floor, the property limits or a
// final setpoint does not fit the device's own range, the device is refused rather than
// written with a value it would reject or silently change.

import { clampSetpoints, FREEZE_FLOOR_F, toNum, toNumOrNull, type ClampRecord, type Limits } from "./limits"
import { shallowPair, type VacantKey } from "./setback"

export type PresetMode = "heat_cool" | "heat" | "cool"
export type Range      = { min: number; max: number }

export type DeviceCapabilities = {
  canHeat    : boolean
  canCool    : boolean
  canAuto    : boolean            // heat_cool, and the unit really has both sides
  currentMode: string | null
  heatRange  : Range | null       // null = not fully reported
  coolRange  : Range | null
  minGapF    : number
}

export type PresetKey = "occupied" | VacantKey

export type DevicePreset = {
  key : PresetKey
  mode: PresetMode
  heat: number | null             // null = this mode has no heat setpoint
  cool: number | null
}

export type PresetClamp = ClampRecord & { preset: PresetKey }

export type PresetInput = {
  occupied_heat: number
  occupied_cool: number
  vacant_heat  : number
  vacant_cool  : number
  freeze_floor : number
  limits       : Limits
  min_gap_f    : number
  shallow_heat     ?: number   // both set: the shallow vacant preset is built too
  shallow_cool     ?: number
  vacant_cool_cap  ?: number   // highest cool setpoint of any vacant preset
}

/**
 * The setpoints to build, fitted to the limits. Vacant cool is capped; if the gap would push it over
 * the cap, vacant heat gives way instead, never below the freeze floor.
 */
export function targetPairs(p: PresetInput, o: { minGapF: number; floor: number; coolMaxF?: number }) {
  const vacant = { heat: p.vacant_heat, cool: p.vacant_cool }
  const raw: { key: PresetKey; heat: number; cool: number }[] = [
    { key: "occupied", heat: p.occupied_heat, cool: p.occupied_cool },
    { key: "vacant", ...vacant },
  ]
  if (p.shallow_heat !== undefined && p.shallow_cool !== undefined) {
    raw.push({ key: "vacant_shallow", ...shallowPair(vacant, { shallowHeatF: p.shallow_heat, shallowCoolF: p.shallow_cool }) })
  }
  return raw.map(({ key, heat, cool }) => {
    const cap = key === "occupied" || p.vacant_cool_cap === undefined
      ? Infinity
      : Math.max(p.limits.coolMinF, Math.min(p.vacant_cool_cap, o.coolMaxF ?? Infinity))
    const clamps: ClampRecord[] = cool > cap ? [{ field: "cool", from: cool, to: cap, reason: "cool_cap" }] : []
    const fit    = clampSetpoints({ heat, cool: Math.min(cool, cap) }, p.limits, { minGapF: o.minGapF, freezeFloorF: o.floor })
    clamps.push(...fit.clamps)
    if (fit.cool > cap) {
      const heatTo = Math.max(o.floor, cap - o.minGapF), coolTo = heatTo + o.minGapF
      clamps.push({ field: "heat", from: fit.heat, to: heatTo, reason: "min_gap" }, { field: "cool", from: fit.cool, to: coolTo, reason: "cool_cap" })
      fit.heat = heatTo; fit.cool = coolTo
    }
    return { key, cap, rawCool: Math.min(cool, cap), capClamp: clamps.find(c => c.reason === "cool_cap") ?? null, heat: fit.heat, cool: fit.cool, clamps }
  })
}

/** The device cannot safely hold what we want. Nothing was written. */
export class DeviceRefusedError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`Refusing: ${message}`)
    this.name = "DeviceRefusedError"
  }
}

function range(min: unknown, max: unknown): Range | null {
  const lo = toNumOrNull(min), hi = toNumOrNull(max)
  return lo === null || hi === null || lo > hi ? null : { min: lo, max: hi }
}

/** Reads a Seam device object. Anything not reported counts as not supported. */
export function parseSeamCapabilities(device: any): DeviceCapabilities {
  const p       = device?.properties ?? {}
  const modes   = Array.isArray(p.available_hvac_mode_settings) ? (p.available_hvac_mode_settings as string[]) : []
  // Heat-only and cool-only units can still list heat_cool, so both sides must be real.
  const canHeat = device?.can_hvac_heat === true && modes.includes("heat")
  const canCool = device?.can_hvac_cool === true && modes.includes("cool")
  return {
    canHeat,
    canCool,
    canAuto    : canHeat && canCool && device?.can_hvac_heat_cool === true && modes.includes("heat_cool"),
    currentMode: p.current_climate_setting?.hvac_mode_setting ?? null,
    heatRange  : range(p.min_heating_set_point_fahrenheit, p.max_heating_set_point_fahrenheit),
    coolRange  : range(p.min_cooling_set_point_fahrenheit, p.max_cooling_set_point_fahrenheit),
    minGapF    : Math.max(0, toNum(p.min_heating_cooling_delta_fahrenheit, 0)),
  }
}

/** heat_cool when supported, else the side the unit has, else the mode it is set to. */
export function presetModeFor(caps: DeviceCapabilities): PresetMode {
  if (caps.canAuto) return "heat_cool"
  if (caps.canHeat && caps.canCool) {
    if (caps.currentMode === "heat" || caps.currentMode === "cool") return caps.currentMode
    throw new DeviceRefusedError("no_mode", `the device has no auto mode and is set to "${caps.currentMode ?? "unknown"}", so heat or cool cannot be chosen for it`)
  }
  if (caps.canHeat) return "heat"
  if (caps.canCool) return "cool"
  throw new DeviceRefusedError("no_capabilities", "the device does not report that it can heat or cool")
}

function requireFit(what: string, value: number, r: Range, side: "heat" | "cool", code: string) {
  if (value < r.min || value > r.max) {
    throw new DeviceRefusedError(code, `${what} ${value}°F does not fit the device's ${side} range ${r.min}–${r.max}°F`)
  }
}

/** Presets for one device, or DeviceRefusedError. */
export function buildDevicePresets(caps: DeviceCapabilities, p: PresetInput): {
  mode: PresetMode; presets: DevicePreset[]; clamps: PresetClamp[]
} {
  const floor = Math.max(FREEZE_FLOOR_F, toNum(p.freeze_floor, FREEZE_FLOOR_F))

  // Ranges are checked for every side the unit has, not only the side used right now, so a
  // unit that cannot hold the freeze floor is refused even while it is set to cool.
  if (caps.canHeat) {
    if (!caps.heatRange) throw new DeviceRefusedError("no_heat_range", "the device does not report its heat setpoint range")
    requireFit("freeze floor", floor, caps.heatRange, "heat", "freeze_floor")
    requireFit("heat limit", p.limits.heatMaxF, caps.heatRange, "heat", "heat_limit")
  }
  if (caps.canCool) {
    if (!caps.coolRange) throw new DeviceRefusedError("no_cool_range", "the device does not report its cool setpoint range")
    requireFit("cool limit", p.limits.coolMinF, caps.coolRange, "cool", "cool_limit")
  }

  const mode   = presetModeFor(caps)
  const clamps : PresetClamp[]  = []
  const presets: DevicePreset[] = []

  // A single-side preset has no gap to keep.
  const gap = mode === "heat_cool" ? Math.max(p.min_gap_f, caps.minGapF) : 0
  for (const t of targetPairs(p, { minGapF: gap, floor, coolMaxF: caps.coolRange?.max })) {   // throws on non-numbers
    if (mode === "heat_cool" && t.cool > t.cap) {
      throw new DeviceRefusedError("cool_cap", `preset "${t.key}" cannot keep ${gap}°F between heat and cool under the ${t.cap}°F cool cap`)
    }
    const preset: DevicePreset = { key: t.key, mode, heat: null, cool: null }
    if (mode !== "cool") preset.heat = t.heat
    if (mode === "heat_cool") preset.cool = t.cool
    if (mode === "cool") {
      // Not taken from the pair: the unused heat value must not move it. The floor still applies.
      const limited = Math.max(t.rawCool, p.limits.coolMinF)
      preset.cool   = Math.max(limited, floor)
      if (t.capClamp)              clamps.push({ ...t.capClamp, preset: t.key })
      if (limited !== t.rawCool)   clamps.push({ preset: t.key, field: "cool", from: t.rawCool, to: limited, reason: "cool_limit_min" })
      if (preset.cool !== limited) clamps.push({ preset: t.key, field: "cool", from: limited, to: preset.cool, reason: "freeze_floor" })
    }

    clamps.push(...t.clamps
      .filter(c => mode === "heat_cool" || (mode === "heat" && c.field === "heat"))
      .map(c => ({ ...c, preset: t.key })))
    presets.push(preset)
  }

  for (const preset of presets) assertPresetFitsDevice(preset, caps)
  return { mode, presets, clamps }
}

/** Also the gate before a preset already on the device is activated or scheduled. */
export function assertPresetFitsDevice(
  preset: { key: string; mode: string | null; heat: number | null; cool: number | null },
  caps  : DeviceCapabilities,
): void {
  const { key, mode, heat, cool } = preset
  const supported = mode === "heat_cool" ? caps.canAuto : mode === "heat" ? caps.canHeat : mode === "cool" ? caps.canCool : false
  if (!supported) throw new DeviceRefusedError("mode", `preset "${key}" uses mode "${mode}", which the device does not support`)

  if (mode !== "cool") {
    if (heat === null || !caps.heatRange) throw new DeviceRefusedError("no_heat_range", `preset "${key}" heat cannot be checked against the device's range`)
    if (heat < FREEZE_FLOOR_F) throw new DeviceRefusedError("freeze_floor", `preset "${key}" heat ${heat}°F is below the ${FREEZE_FLOOR_F}°F freeze floor`)
    requireFit(`preset "${key}" heat`, heat, caps.heatRange, "heat", "heat_range")
  }
  if (mode !== "heat") {
    if (cool === null || !caps.coolRange) throw new DeviceRefusedError("no_cool_range", `preset "${key}" cool cannot be checked against the device's range`)
    if (cool < FREEZE_FLOOR_F) throw new DeviceRefusedError("freeze_floor", `preset "${key}" cool ${cool}°F is below the ${FREEZE_FLOOR_F}°F freeze floor`)
    requireFit(`preset "${key}" cool`, cool, caps.coolRange, "cool", "cool_range")
  }
}

/** Same mode and setpoints, looking only at the sides the mode uses. */
export function samePreset(
  a: { mode: string | null; heat: number | null; cool: number | null } | null,
  b: { mode: string | null; heat: number | null; cool: number | null },
): boolean {
  if (!a || a.mode !== b.mode) return false
  const near = (x: number | null, y: number | null) => x !== null && y !== null && Math.abs(x - y) < 0.1
  return (b.mode === "cool" || near(a.heat, b.heat)) && (b.mode === "heat" || near(a.cool, b.cool))
}

/**
 * A preset somebody is living with is not changed under them: one a running schedule uses, or the
 * active one while the unit is occupied.
 */
export function presetProtected(
  key: string,
  o  : { occupied: boolean; activePreset: string | null; runningPresets: (string | null | undefined)[] },
): boolean {
  return o.runningPresets.includes(key) || (o.occupied && o.activePreset === key)
}
