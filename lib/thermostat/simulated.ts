// In-memory provider for simulation. Never touches the network or a real device.

import { assertPresetWithinLimits, type Limits } from "./limits"
import {
  clampPresets,
  pollWithGetState,
  type CreateScheduleParams,
  type DeviceState,
  type EnsurePresetsParams,
  type PollResult,
  type PresetClamp,
  type SeamDevice,
  type ThermostatProvider,
} from "./provider"

type SimDevice = { state: DeviceState; presets: Map<string, { heat: number; cool: number }> }
export type SimWrite = { op: string; device_id: string; detail: Record<string, unknown> }

export class SimulatedThermostatProvider implements ThermostatProvider {
  private devices = new Map<string, SimDevice>()
  private nextId  = 1
  /** Everything that would have been written to a device. */
  readonly writes: SimWrite[] = []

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
    this.devices.set(id, { state: { ...base, ...patch }, presets: existing?.presets ?? new Map() })
  }

  /** Simulates a preset edited outside the app. */
  setRawPreset(id: string, key: string, setpoints: { heat: number; cool: number }) {
    this.device(id).presets.set(key, setpoints)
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

  async ensurePresets(params: EnsurePresetsParams): Promise<PresetClamp[]> {
    const { occupied, vacant, clamps } = clampPresets(params)
    const d = this.device(params.device_id)
    d.presets.set("occupied", occupied)
    d.presets.set("vacant", vacant)
    this.writes.push({ op: "ensurePresets", device_id: params.device_id, detail: { occupied, vacant } })
    return clamps
  }

  private checkPreset(deviceId: string, key: string, limits: Limits) {
    const p = this.device(deviceId).presets.get(key)
    assertPresetWithinLimits(p ? { key, heat: p.heat, cool: p.cool } : null, limits)
  }

  async setPreset(deviceId: string, presetKey: string, limits: Limits): Promise<void> {
    this.checkPreset(deviceId, presetKey, limits)
    this.writes.push({ op: "setPreset", device_id: deviceId, detail: { presetKey } })
  }

  async createSchedule(params: CreateScheduleParams): Promise<string> {
    this.checkPreset(params.device_id, params.climate_preset_key, params.limits)
    this.writes.push({
      op: "createSchedule", device_id: params.device_id,
      detail: { preset: params.climate_preset_key, starts_at: params.starts_at, ends_at: params.ends_at },
    })
    return `sim-schedule-${this.nextId++}`
  }

  async deleteSchedule(seamScheduleId: string): Promise<void> {
    this.writes.push({ op: "deleteSchedule", device_id: "", detail: { seamScheduleId } })
  }
}
