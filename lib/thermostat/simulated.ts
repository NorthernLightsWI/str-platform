// In-memory provider for simulation. Never touches the network or a real device.

import { assertPresetFitsDevice, buildDevicePresets, presetProtected, samePreset, type DeviceCapabilities, type PresetKey, type PresetMode } from "./capabilities"
import { assertPresetWithinLimits, type Limits } from "./limits"
import type { VacantKey } from "./setback"
import {
  pollWithGetState,
  ScheduleMissingError,
  type CreateScheduleParams,
  type DeviceState,
  type EnsurePresetsParams,
  type PollResult,
  type EnsurePresetsResult,
  type DeviceSchedule,
  type ScheduleChange,
  type SeamDevice,
  type ThermostatProvider,
} from "./provider"

type SimPreset = { mode: PresetMode; heat: number | null; cool: number | null }
type SimCaps   = Omit<DeviceCapabilities, "currentMode">
type SimDevice = { state: DeviceState; presets: Map<string, SimPreset>; caps: SimCaps; fallback: string }

const FULL_CAPS: SimCaps = {
  canHeat: true, canCool: true, canAuto: true,
  heatRange: { min: 45, max: 95 }, coolRange: { min: 45, max: 99 }, minGapF: 0,
}
export type SimSchedule = { name: string | null; device_id: string; preset: string; starts_at: string; ends_at: string }
export type SimWrite = { op: string; device_id: string; detail: Record<string, unknown> }

export class SimulatedThermostatProvider implements ThermostatProvider {
  private devices = new Map<string, SimDevice>()
  private nextId  = 1
  /** Everything that would have been written to a device. */
  readonly writes: SimWrite[] = []
  /** Presets really created or changed, e.g. "create vacant", "update occupied". */
  readonly presetWrites: string[] = []
  /** Schedules currently on the simulated devices. */
  readonly schedules = new Map<string, SimSchedule>()
  /** Simulated time. Schedules take effect against it. */
  clock = 0
  /** False simulates a device that does not follow when a schedule ends. */
  fallsBack = true

  /** Seam's behaviour: touching counts as overlapping, finished schedules included. */
  private assertFree(deviceId: string, starts: string, ends: string, except?: string) {
    const s = Date.parse(starts), e = Date.parse(ends)
    if (!(s < e)) throw new Error("Internal server error")
    for (const [id, x] of this.schedules) {
      if (id === except || x.device_id !== deviceId) continue
      if (s <= Date.parse(x.ends_at) && Date.parse(x.starts_at) <= e) throw new Error("Thermostat schedules cannot overlap.")
    }
  }

  /** Put the device on the running schedule's preset, or on the fallback when one was just ended. */
  private follow(deviceId: string, ended: boolean) {
    const running = [...this.schedules.values()].find(s =>
      s.device_id === deviceId && Date.parse(s.starts_at) <= this.clock && this.clock < Date.parse(s.ends_at))
    const d = this.device(deviceId)
    if (running) d.state.active_climate_preset_key = running.preset
    else if (ended && this.fallsBack) d.state.active_climate_preset_key = d.fallback
  }

  /** The preset the device falls back to, and the stored setpoints of one of its presets. */
  fallbackOf(id: string) { return this.device(id).fallback }
  presetOf(id: string, key: string) { return this.device(id).presets.get(key) ?? null }

  setDevice(id: string, patch: Partial<DeviceState> = {}) {
    const existing = this.devices.get(id)
    const base: DeviceState = existing?.state ?? {
      seam_device_id              : id,
      online                      : true,
      hvac_mode_setting           : "heat_cool",
      heating_set_point_fahrenheit: 68,
      cooling_set_point_fahrenheit: 74,
      active_climate_preset_key   : null,
      indoor_temp_fahrenheit      : 68,
      relative_humidity_pct       : 40,
      is_heating                  : false,
      is_cooling                  : false,
    }
    this.devices.set(id, { state: { ...base, ...patch }, presets: existing?.presets ?? new Map(), caps: existing?.caps ?? FULL_CAPS, fallback: existing?.fallback ?? "vacant" })
  }

  setCapabilities(id: string, patch: Partial<SimCaps>) {
    this.device(id).caps = { ...FULL_CAPS, ...patch }
  }

  private caps(id: string): DeviceCapabilities {
    const d = this.device(id)
    return { ...d.caps, currentMode: d.state.hvac_mode_setting }
  }

  /** Simulates a preset edited outside the app. */
  setRawPreset(id: string, key: string, setpoints: { heat: number; cool: number }) {
    this.device(id).presets.set(key, { mode: "heat_cool", ...setpoints })
  }

  private device(id: string): SimDevice {
    const d = this.devices.get(id)
    if (!d) throw new Error(`Simulated device not found: ${id}`)
    return d
  }

  async listDevices(): Promise<SeamDevice[]> {
    return [...this.devices.entries()].map(([id, d]) => ({
      seam_device_id: id, display_name: id, device_type: "simulated", online: d.state.online, capabilities: {},
    }))
  }

  async getState(deviceId: string): Promise<DeviceState> {
    return { ...this.device(deviceId).state }
  }

  async poll(deviceIds: string[]): Promise<PollResult[]> {
    return pollWithGetState(this, deviceIds)
  }

  async ensurePresets(params: EnsurePresetsParams): Promise<EnsurePresetsResult> {
    const { presets, clamps } = buildDevicePresets(this.caps(params.device_id), params)
    const d = this.device(params.device_id)
    const detail: Record<string, unknown> = {}
    const deferred: PresetKey[] = []
    const inUse = { occupied: params.occupied ?? false, activePreset: d.state.active_climate_preset_key, runningPresets: [params.runningPreset] }
    for (const { key, mode, heat, cool } of presets) {
      const stored = d.presets.get(key) ?? null
      if (stored && !samePreset(stored, { mode, heat, cool }) && presetProtected(key, inUse)) { deferred.push(key); continue }
      if (!samePreset(stored, { mode, heat, cool })) this.presetWrites.push(`${stored ? "update" : "create"} ${key}`)
      d.presets.set(key, { mode, heat, cool })
      detail[key] = { mode, heat, cool }
    }
    d.fallback = params.fallback ?? "vacant"
    this.writes.push({ op: "ensurePresets", device_id: params.device_id, detail: { ...detail, fallback: d.fallback } })
    return { clamps, deferred }
  }

  private checkPreset(deviceId: string, key: string, limits: Limits) {
    const p = this.device(deviceId).presets.get(key)
    assertPresetWithinLimits(p ? { key, heat: p.heat, cool: p.cool } : null, limits)
    assertPresetFitsDevice({ key, ...p! }, this.caps(deviceId))
  }

  async setPreset(deviceId: string, presetKey: string, limits: Limits): Promise<void> {
    this.checkPreset(deviceId, presetKey, limits)
    this.device(deviceId).state.active_climate_preset_key = presetKey
    this.writes.push({ op: "setPreset", device_id: deviceId, detail: { presetKey } })
  }

  async setFallback(deviceId: string, presetKey: VacantKey, limits: Limits): Promise<void> {
    this.checkPreset(deviceId, presetKey, limits)
    this.device(deviceId).fallback = presetKey
    this.writes.push({ op: "setFallback", device_id: deviceId, detail: { presetKey } })
  }

  async createSchedule(params: CreateScheduleParams): Promise<string> {
    this.checkPreset(params.device_id, params.climate_preset_key, params.limits)
    this.writes.push({
      op: "createSchedule", device_id: params.device_id,
      detail: { preset: params.climate_preset_key, starts_at: params.starts_at, ends_at: params.ends_at },
    })
    this.assertFree(params.device_id, params.starts_at, params.ends_at)
    const id = `sim-schedule-${this.nextId++}`
    this.schedules.set(id, { name: params.name ?? null, device_id: params.device_id, preset: params.climate_preset_key, starts_at: params.starts_at, ends_at: params.ends_at })
    this.follow(params.device_id, false)
    return id
  }

  async listSchedules(deviceId: string): Promise<DeviceSchedule[]> {
    return [...this.schedules].filter(([, s]) => s.device_id === deviceId).map(([id, s]) => ({
      seam_schedule_id: id, name: s.name, preset: s.preset, starts_at: s.starts_at, ends_at: s.ends_at,
    }))
  }

  async updateSchedule(seamScheduleId: string, change: ScheduleChange): Promise<void> {
    const s = this.schedules.get(seamScheduleId)
    if (!s) throw new ScheduleMissingError("Thermostat schedule not found")
    this.assertFree(s.device_id, change.starts_at ?? s.starts_at, change.ends_at, seamScheduleId)
    const wasRunning = Date.parse(s.starts_at) <= this.clock && this.clock < Date.parse(s.ends_at)
    Object.assign(s, change)
    this.writes.push({ op: "updateSchedule", device_id: s.device_id, detail: { seamScheduleId, ...change } })
    this.follow(s.device_id, wasRunning)
  }

  async deleteSchedule(seamScheduleId: string): Promise<void> {
    this.schedules.delete(seamScheduleId)
    this.writes.push({ op: "deleteSchedule", device_id: "", detail: { seamScheduleId } })
  }
}
