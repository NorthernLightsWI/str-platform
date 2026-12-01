// Vendor-neutral thermostat adapter interface.
// All reconcile and polling logic talks only to this — swap the implementation by changing the factory.

import { targetPairs, type PresetClamp, type PresetInput, type PresetKey } from "./capabilities"
import { FREEZE_FLOOR_F, toNum, type Limits } from "./limits"
import type { VacantKey } from "./setback"

export interface SeamDevice {
  seam_device_id: string
  display_name   : string
  device_type    : string
  online         : boolean
  capabilities   : Record<string, unknown>
}

export interface DeviceState {
  seam_device_id              : string
  online                      : boolean
  hvac_mode_setting           : string | null
  heating_set_point_fahrenheit: number | null
  cooling_set_point_fahrenheit: number | null
  active_climate_preset_key   : string | null
  indoor_temp_fahrenheit      : number | null
  relative_humidity_pct       : number | null   // 0–100
  is_heating                  : boolean | null
  is_cooling                  : boolean | null
}

export type PollResult =
  | { seam_device_id: string; ok: true;  state: DeviceState }
  | { seam_device_id: string; ok: false; error: string }

export interface CreateScheduleParams {
  device_id         : string
  climate_preset_key: string
  starts_at         : string   // ISO 8601
  ends_at           : string   // ISO 8601
  name             ?: string
  limits            : Limits   // the preset's setpoints are checked against these before writing
}

export type EnsurePresetsParams = PresetInput & {
  device_id     : string
  fallback     ?: VacantKey       // default "vacant"
  occupied     ?: boolean         // somebody is, or is about to be, in the unit
  runningPreset?: string | null   // preset of a schedule of ours that is running
}

export type EnsurePresetsResult = {
  clamps  : PresetClamp[]
  deferred: PresetKey[]           // in use, so left as they are for now
}

export type { PresetClamp }

/** The vendor has no such schedule (any more). */
export class ScheduleMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ScheduleMissingError"
  }
}

export type ScheduleChange = { starts_at?: string; ends_at: string }   // ISO 8601

export type DeviceSchedule = {
  seam_schedule_id: string
  name            : string | null
  preset          : string
  starts_at       : string
  ends_at         : string
}

/** Names what we create, so a schedule whose id was never recorded can be recognised. */
export const scheduleName = (bookingId: string | null) => `Booking ${bookingId ?? ""}`
/** The booking id in one of our schedule names ("" = none), or null if it is not ours. */
export function bookingOfSchedule(s: DeviceSchedule): string | null {
  return s.preset === "occupied" && s.name?.startsWith("Booking ") ? s.name.slice("Booking ".length) : null
}

export interface ThermostatProvider {
  listDevices(): Promise<SeamDevice[]>
  getState(deviceId: string): Promise<DeviceState>
  /** Read-only. One failing device does not fail the others. */
  poll(deviceIds: string[]): Promise<PollResult[]>
  /**
   * Writes the presets the device can hold, always clamped to limits: only those that differ, and
   * never one that is in use (see presetProtected). Throws DeviceRefusedError, writing nothing, when
   * they cannot fit the device.
   */
  ensurePresets(params: EnsurePresetsParams): Promise<EnsurePresetsResult>
  setPreset(deviceId: string, presetKey: string, limits: Limits): Promise<void>
  /** What the device falls back to when a schedule ends. The preset must exist. */
  setFallback(deviceId: string, presetKey: VacantKey, limits: Limits): Promise<void>
  createSchedule(params: CreateScheduleParams): Promise<string>   // returns seam_schedule_id
  /** Read-only: every schedule on the device. */
  listSchedules(deviceId: string): Promise<DeviceSchedule[]>
  /** Changes a schedule in place. Throws ScheduleMissingError if it does not exist. */
  updateSchedule(seamScheduleId: string, change: ScheduleChange): Promise<void>
  /**
   * Only for schedules that have not started: deleting a running one leaves the device on its
   * settings. A schedule that is already gone counts as deleted.
   */
  deleteSchedule(seamScheduleId: string): Promise<void>
}

/** Planned setpoints before device capabilities are known (dry runs). Device writes use buildDevicePresets. */
export function clampPresets(p: Omit<EnsurePresetsParams, "device_id">) {
  const floor  = Math.max(FREEZE_FLOOR_F, toNum(p.freeze_floor, FREEZE_FLOOR_F))
  const pairs  = targetPairs(p, { minGapF: p.min_gap_f, floor })
  const pick   = (key: string) => { const t = pairs.find(x => x.key === key); return t ? { heat: t.heat, cool: t.cool } : null }
  const clamps: PresetClamp[] = pairs.flatMap(t => t.clamps.map(c => ({ ...c, preset: t.key })))
  return { occupied: pick("occupied")!, vacant: pick("vacant")!, shallow: pick("vacant_shallow"), clamps }
}

/** Sequential poll built on getState; used by both providers. */
export async function pollWithGetState(
  provider : Pick<ThermostatProvider, "getState">,
  deviceIds: string[],
): Promise<PollResult[]> {
  const out: PollResult[] = []
  for (const id of deviceIds) {
    try {
      out.push({ seam_device_id: id, ok: true, state: await provider.getState(id) })
    } catch (e) {
      out.push({ seam_device_id: id, ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }
  return out
}
