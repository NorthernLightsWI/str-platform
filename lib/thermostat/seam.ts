import { Seam } from "seam"
import { assertPresetWithinLimits, toNum, toNumOrNull, type Limits } from "./limits"
import {
  clampPresets,
  pollWithGetState,
  type ThermostatProvider,
  type SeamDevice,
  type DeviceState,
  type CreateScheduleParams,
  type EnsurePresetsParams,
  type PollResult,
  type PresetClamp,
} from "./provider"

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

  /** Last gate before a preset reaches a device: its stored setpoints must be inside the limits. */
  private async checkPreset(deviceId: string, presetKey: string, limits: Limits): Promise<void> {
    const device  = await this.client.devices.get({ device_id: deviceId })
    const presets = ((device.properties as any)?.available_climate_presets ?? []) as any[]
    const preset  = presets.find(p => p.climate_preset_key === presetKey)
    assertPresetWithinLimits(
      preset
        ? {
            key : presetKey,
            heat: toNumOrNull(preset.heating_set_point_fahrenheit),
            cool: toNumOrNull(preset.cooling_set_point_fahrenheit),
          }
        : null,
      limits,
    )
  }

  async setPreset(deviceId: string, presetKey: string, limits: Limits): Promise<void> {
    await this.checkPreset(deviceId, presetKey, limits)
    await this.client.thermostats.activateClimatePreset({
      device_id         : deviceId,
      climate_preset_key: presetKey,
    })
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

  async deleteSchedule(seamScheduleId: string): Promise<void> {
    await this.client.thermostats.schedules.delete({
      thermostat_schedule_id: seamScheduleId,
    })
  }

  // Ensure both climate presets exist on the device, creating/updating as needed.
  // Setpoints are always clamped to the property's limits, the freeze floor and the
  // larger of the configured gap and the gap the device itself requires.
  async ensurePresets(params: EnsurePresetsParams): Promise<PresetClamp[]> {
    const { device_id } = params
    const device    = await this.client.devices.get({ device_id })
    const deviceGap = toNum((device.properties as any)?.min_heating_cooling_delta_fahrenheit, 0)
    const { occupied, vacant, clamps } = clampPresets({
      ...params,
      min_gap_f: Math.max(params.min_gap_f, deviceGap),
    })

    for (const c of clamps) {
      console.warn(`[thermostat] clamped ${c.preset} ${c.field} ${c.from}°F → ${c.to}°F (${c.reason}) device=${device_id}`)
    }

    const existing: string[] = ((device.properties as any)?.available_climate_presets ?? [])
      .map((p: any) => p.climate_preset_key as string)

    const presets = [
      {
        key : "occupied",
        heat: occupied.heat,
        cool: occupied.cool,
      },
      {
        key : "vacant",
        heat: vacant.heat,
        cool: vacant.cool,
      },
    ]

    for (const preset of presets) {
      const body = {
        device_id         : device_id,
        climate_preset_key: preset.key,
        name              : preset.key === "occupied" ? "Occupied" : "Vacant",
        hvac_mode_setting : "heat_cool" as const,
        heating_set_point_fahrenheit: preset.heat,
        cooling_set_point_fahrenheit: preset.cool,
      }
      if (existing.includes(preset.key)) {
        await this.client.thermostats.updateClimatePreset(body)
      } else {
        await this.client.thermostats.createClimatePreset(body)
      }
    }

    // Set vacant as the fallback so the device stays in energy-save mode between schedules.
    await this.client.thermostats.setFallbackClimatePreset({
      device_id         : device_id,
      climate_preset_key: "vacant",
    })

    return clamps
  }
}

export function createSeamProvider(apiKey: string): ThermostatProvider {
  return new SeamThermostatProvider(apiKey)
}
