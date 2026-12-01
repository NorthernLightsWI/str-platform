import { Seam } from "seam"
import { assertPresetFitsDevice, buildDevicePresets, parseSeamCapabilities, presetProtected, samePreset, type PresetKey } from "./capabilities"
import { assertPresetWithinLimits, toNumOrNull, type Limits } from "./limits"
import type { VacantKey } from "./setback"
import {
  pollWithGetState,
  ScheduleMissingError,
  type ThermostatProvider,
  type SeamDevice,
  type DeviceState,
  type CreateScheduleParams,
  type EnsurePresetsParams,
  type EnsurePresetsResult,
  type PollResult,
  type DeviceSchedule,
  type ScheduleChange,
} from "./provider"

const PRESET_NAMES = { occupied: "Occupied", vacant: "Vacant", vacant_shallow: "Vacant (shallow)" }

/** HTTP status of a Seam API error; null for network failures and anything else. */
function statusOf(err: unknown): number | null {
  return toNumOrNull((err as any)?.statusCode)
}

export class SeamThermostatProvider implements ThermostatProvider {
  private client: Seam

  // The client is injectable so clamping can be exercised without any network call.
  constructor(apiKey: string, client?: Seam) {
    this.client = client ?? new Seam(apiKey)
  }

  async listDevices(): Promise<SeamDevice[]> {
    const devices = await this.client.thermostats.list()
    return devices.map(d => ({
      seam_device_id: d.device_id,
      display_name  : d.display_name ?? d.device_type,
      device_type   : d.device_type,
      online        : (d.properties as any)?.online ?? false,
      capabilities  : {
        can_hvac_cool      : (d as any).can_hvac_cool       ?? false,
        can_hvac_heat      : (d as any).can_hvac_heat       ?? false,
        can_hvac_heat_cool : (d as any).can_hvac_heat_cool  ?? false,
        available_presets  : (d.properties as any)?.available_climate_presets ?? [],
      },
    }))
  }

  async getState(deviceId: string): Promise<DeviceState> {
    const d = await this.client.devices.get({ device_id: deviceId })
    const props = d.properties as any
    return {
      seam_device_id              : d.device_id,
      online                      : props?.online ?? false,
      hvac_mode_setting           : props?.current_climate_setting?.hvac_mode_setting ?? null,
      heating_set_point_fahrenheit: props?.current_climate_setting?.heating_set_point_fahrenheit ?? null,
      cooling_set_point_fahrenheit: props?.current_climate_setting?.cooling_set_point_fahrenheit ?? null,
      active_climate_preset_key   : props?.current_climate_setting?.climate_preset_key ?? null,
      indoor_temp_fahrenheit      : toNumOrNull(props?.temperature_fahrenheit),
      // Seam reports relative humidity as a 0–1 fraction.
      relative_humidity_pct       : typeof props?.relative_humidity === "number" ? props.relative_humidity * 100 : null,
      is_heating                  : props?.is_heating ?? null,
      is_cooling                  : props?.is_cooling ?? null,
    }
  }

  async poll(deviceIds: string[]): Promise<PollResult[]> {
    return pollWithGetState(this, deviceIds)
  }

  /** Last gate before a preset reaches a device: its stored setpoints must be inside the limits and the device's range. */
  private async checkPreset(deviceId: string, presetKey: string, limits: Limits): Promise<void> {
    const device  = await this.client.devices.get({ device_id: deviceId })
    const presets = ((device.properties as any)?.available_climate_presets ?? []) as any[]
    const preset  = presets.find(p => p.climate_preset_key === presetKey)
    const stored  = preset
      ? {
          key : presetKey,
          mode: (preset.hvac_mode_setting ?? null) as string | null,
          heat: toNumOrNull(preset.heating_set_point_fahrenheit),
          cool: toNumOrNull(preset.cooling_set_point_fahrenheit),
        }
      : null
    assertPresetWithinLimits(stored, limits)
    assertPresetFitsDevice(stored!, parseSeamCapabilities(device))
  }

  async setPreset(deviceId: string, presetKey: string, limits: Limits): Promise<void> {
    await this.checkPreset(deviceId, presetKey, limits)
    await this.client.thermostats.activateClimatePreset({
      device_id         : deviceId,
      climate_preset_key: presetKey,
    })
  }

  async setFallback(deviceId: string, presetKey: VacantKey, limits: Limits): Promise<void> {
    await this.checkPreset(deviceId, presetKey, limits)
    await this.client.thermostats.setFallbackClimatePreset({ device_id: deviceId, climate_preset_key: presetKey })
  }

  async createSchedule(params: CreateScheduleParams): Promise<string> {
    await this.checkPreset(params.device_id, params.climate_preset_key, params.limits)
    const schedule = await this.client.thermostats.schedules.create({
      device_id         : params.device_id,
      climate_preset_key: params.climate_preset_key,
      starts_at         : params.starts_at,
      ends_at           : params.ends_at,
      name              : params.name,
      is_override_allowed      : true,
      max_override_period_minutes: null,  // unlimited manual override
    })
    return schedule.thermostat_schedule_id
  }

  async listSchedules(deviceId: string): Promise<DeviceSchedule[]> {
    const list = await this.client.thermostats.schedules.list({ device_id: deviceId })
    return list.map(s => ({
      seam_schedule_id: s.thermostat_schedule_id,
      name            : s.name ?? null,
      preset          : s.climate_preset_key,
      starts_at       : s.starts_at,
      ends_at         : s.ends_at,
    }))
  }

  async updateSchedule(seamScheduleId: string, change: ScheduleChange): Promise<void> {
    try {
      await this.client.thermostats.schedules.update({ thermostat_schedule_id: seamScheduleId, ...change })
    } catch (err) {
      if (statusOf(err) === 404) throw new ScheduleMissingError(err instanceof Error ? err.message : String(err))
      throw err
    }
  }

  async deleteSchedule(seamScheduleId: string): Promise<void> {
    try {
      await this.client.thermostats.schedules.delete({
        thermostat_schedule_id: seamScheduleId,
      })
    } catch (err) {
      if (statusOf(err) !== 404) throw err
    }
  }

  // Ensure both climate presets exist on the device, creating/updating as needed.
  // Built from the device's own capabilities; refused before any write if they cannot fit.
  async ensurePresets(params: EnsurePresetsParams): Promise<EnsurePresetsResult> {
    const { device_id } = params
    const device = await this.client.devices.get({ device_id })
    const props  = device.properties as any
    const { presets, clamps } = buildDevicePresets(parseSeamCapabilities(device), params)

    for (const c of clamps) {
      console.warn(`[thermostat] clamped ${c.preset} ${c.field} ${c.from}°F → ${c.to}°F (${c.reason}) device=${device_id}`)
    }

    const inUse = {
      occupied      : params.occupied ?? false,
      activePreset  : props?.current_climate_setting?.climate_preset_key ?? null,
      runningPresets: [params.runningPreset, props?.active_thermostat_schedule?.climate_preset_key],
    }
    const deferred: PresetKey[] = []

    for (const preset of presets) {
      const body = {
        device_id         : device_id,
        climate_preset_key: preset.key,
        name              : PRESET_NAMES[preset.key],
        hvac_mode_setting : preset.mode,
        ...(preset.heat !== null && { heating_set_point_fahrenheit: preset.heat }),
        ...(preset.cool !== null && { cooling_set_point_fahrenheit: preset.cool }),
      }
      const stored = (props?.available_climate_presets ?? []).find((p: any) => p.climate_preset_key === preset.key)
      if (!stored) {
        await this.client.thermostats.createClimatePreset(body)
        continue
      }
      const now = {
        mode: (stored.hvac_mode_setting ?? null) as string | null,
        heat: toNumOrNull(stored.heating_set_point_fahrenheit),
        cool: toNumOrNull(stored.cooling_set_point_fahrenheit),
      }
      if (samePreset(now, preset)) continue
      if (presetProtected(preset.key, inUse)) { deferred.push(preset.key); continue }
      await this.client.thermostats.updateClimatePreset(body)
    }

    // The fallback keeps the device in energy-save mode between schedules.
    const fallback = params.fallback ?? "vacant"
    if (props?.fallback_climate_preset_key !== fallback) {
      await this.client.thermostats.setFallbackClimatePreset({ device_id: device_id, climate_preset_key: fallback })
    }

    return { clamps, deferred }
  }
}

export function createSeamProvider(apiKey: string): ThermostatProvider {
  return new SeamThermostatProvider(apiKey)
}
