// Per-property control mode. Pure and client-safe.
//
// automatic: today's behaviour — presets, fallback and booking schedules are written to the device.
// fixed    : monitor only. The app never writes to the thermostat; it alerts when the setpoint or
//            mode is not the fixed target (for a thermostat that runs a whole building's furnace).

export const CONTROL_MODES = ["automatic", "fixed"] as const
export type ControlMode = (typeof CONTROL_MODES)[number]

export const FIXED_DEFAULT_HEAT_F = 68
export const FIXED_MIN_HEAT_F     = 55
export const FIXED_MAX_HEAT_F     = 80
export const FIXED_HVAC_MODES     = ["heat"] as const
export type FixedHvacMode = (typeof FIXED_HVAC_MODES)[number]

type ModeFields = { control_mode?: unknown; fixed_heat_f?: unknown; fixed_hvac_mode?: unknown } | null | undefined

/** Anything other than an explicit "fixed" (missing column, null, typo) is automatic. */
export function controlModeOf(s: ModeFields): ControlMode {
  return s?.control_mode === "fixed" ? "fixed" : "automatic"
}

export const isFixedMode = (s: ModeFields): boolean => controlModeOf(s) === "fixed"

export function fixedTargetOf(s: ModeFields): { heatF: number; mode: FixedHvacMode } {
  const n = Number(s?.fixed_heat_f)
  const heatF = Number.isFinite(n) && n >= FIXED_MIN_HEAT_F && n <= FIXED_MAX_HEAT_F ? n : FIXED_DEFAULT_HEAT_F
  return { heatF, mode: "heat" }
}

/** Validation for the Settings save. Returns an error message or null. */
export function validateControlMode(s: { control_mode: unknown; fixed_heat_f: unknown; fixed_hvac_mode: unknown }): string | null {
  if (!(CONTROL_MODES as readonly unknown[]).includes(s.control_mode)) return "Mode must be Automatic or Fixed"
  const n = Number(s.fixed_heat_f)
  if (!Number.isInteger(n) || n < FIXED_MIN_HEAT_F || n > FIXED_MAX_HEAT_F) {
    return `Fixed setpoint must be a whole number from ${FIXED_MIN_HEAT_F} to ${FIXED_MAX_HEAT_F}°F`
  }
  if (!(FIXED_HVAC_MODES as readonly unknown[]).includes(s.fixed_hvac_mode)) return "Fixed mode must be heat"
  return null
}
