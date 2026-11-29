// DB loader for limits/bands, shared by reconcile and the alerts engine.
// Throws on failure so callers never proceed with guessed limits.

import type { createAdminClient } from "@/lib/supabase/admin"
import {
  effectiveClimate,
  LIMIT_KEYS,
  type EffectiveClimate,
  type PropertyOverrides,
  type SettingsMap,
} from "./limits"

export type Admin = ReturnType<typeof createAdminClient>

export type ClimateConfig = {
  settings  : SettingsMap
  climateFor: (propertyId: string) => EffectiveClimate
}

export async function loadSettingsMap(admin: Admin): Promise<SettingsMap> {
  const { data, error } = await admin.from("app_settings").select("key, value")
  if (error) throw new Error(`Could not load app_settings: ${error.message}`)
  const map: SettingsMap = {}
  for (const row of data ?? []) map[row.key] = row.value
  return map
}

export async function loadClimateConfig(admin: Admin, propertyIds: string[]): Promise<ClimateConfig> {
  const settings = await loadSettingsMap(admin)
  const { data, error } = await (admin as any)
    .from("visible_properties")
    .select(["id", ...LIMIT_KEYS].join(", "))
    .in("id", propertyIds)
  if (error) throw new Error(`Could not load thermostat limits: ${error.message}`)
  const byId = new Map<string, PropertyOverrides>((data ?? []).map((r: any) => [r.id, r]))
  return {
    settings,
    climateFor: id => {
      const overrides = byId.get(id)
      if (!overrides) throw new Error(`No thermostat limits loaded for property ${id}`)
      return effectiveClimate(settings, overrides)
    },
  }
}
