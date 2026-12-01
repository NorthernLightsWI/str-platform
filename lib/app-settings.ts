// One writer for app_settings, so every save path applies the same guards and value types.

import { guardSettingEntry } from "@/lib/thermostat/limits"
import { guardSetbackEntry } from "@/lib/thermostat/setback"
import type { Admin } from "@/lib/thermostat/load"

/** Always stored as a JSON boolean, never the string "true"/"false". */
const BOOLEAN_SETTINGS = new Set([
  "thermostat_automation_enabled",
  "alerts_notifications_enabled",
  "thermostat_polling_enabled",
])

export function normalizeSetting(key: string, value: string | boolean): string | boolean | null {
  if (BOOLEAN_SETTINGS.has(key)) return value === true || value === "true"
  return value || null
}

/**
 * Master switch for thermostat writes. Strict on purpose: earlier versions of the Settings page
 * saved the string "true", which never enabled anything. Such a leftover must stay OFF until an
 * admin turns the switch on again, rather than starting writes when this code is deployed.
 */
export function isAutomationEnabled(raw: unknown): boolean {
  return raw === true
}

/** Validates every entry before writing any of them. */
export async function writeAppSettings(
  admin  : Admin,
  entries: Record<string, string | boolean>,
): Promise<{ ok?: boolean; error?: string }> {
  for (const [key, value] of Object.entries(entries)) {
    const guard = guardSettingEntry(key, value) ?? guardSetbackEntry(key, value)
    if (guard) return { error: guard }
  }
  for (const [key, value] of Object.entries(entries)) {
    const { error } = await admin
      .from("app_settings")
      .upsert({ key, value: normalizeSetting(key, value) }, { onConflict: "key" })
    if (error) return { error: error.message }
  }
  return { ok: true }
}
