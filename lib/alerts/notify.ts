// Email for CRITICAL alerts only, behind alerts_notifications_enabled (default false).

import { Resend } from "resend"
import { toBool, type SettingsMap } from "@/lib/thermostat/limits"
import { localMinutes } from "@/lib/thermostat/time"
import type { Admin } from "@/lib/thermostat/load"
import { ALERT_LABELS, type OpenAlert, type ThermostatAlertType } from "./types"

export type NotifyDecision =
  | "send" | "disabled" | "not_critical" | "already_sent" | "acknowledged" | "no_recipient" | "quiet_hours"

function parseHm(raw: unknown): number | null {
  const m = typeof raw === "string" ? /^(\d{1,2}):(\d{2})/.exec(raw) : null
  if (!m) return null
  const n = Number(m[1]) * 60 + Number(m[2])
  return n >= 0 && n < 1440 ? n : null
}

/** Start inclusive, end exclusive. Handles windows that cross midnight. Equal times = no quiet hours. */
export function inQuietHours(settings: SettingsMap, now: Date): boolean {
  const start = parseHm(settings.alerts_quiet_hours_start)
  const end   = parseHm(settings.alerts_quiet_hours_end)
  if (start === null || end === null || start === end) return false
  const tz  = typeof settings.thermostat_timezone === "string" && settings.thermostat_timezone ? settings.thermostat_timezone : "America/Chicago"
  const cur = localMinutes(now, tz)
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

export function recipientOf(settings: SettingsMap): string {
  for (const key of ["alerts_email", "report_email"]) {
    const v = settings[key]
    if (typeof v === "string" && v.includes("@")) return v.trim()
  }
  return ""
}

/** Critical alerts of these types can mean burst pipes, so they are emailed at any hour. */
const IGNORES_QUIET_HOURS = new Set<string>(["freeze_risk", "system_off"] satisfies ThermostatAlertType[])

export function decideNotification(
  alert   : Pick<OpenAlert, "type" | "severity" | "notified_at" | "acknowledged_at">,
  settings: SettingsMap,
  now     : Date,
): NotifyDecision {
  if (!toBool(settings.alerts_notifications_enabled)) return "disabled"
  if (alert.severity !== "critical") return "not_critical"
  if (alert.notified_at) return "already_sent"
  if (alert.acknowledged_at) return "acknowledged"
  if (!recipientOf(settings)) return "no_recipient"
  if (!IGNORES_QUIET_HOURS.has(alert.type) && inQuietHours(settings, now)) return "quiet_hours"   // re-checked on the next evaluation
  return "send"
}

const esc = (v: unknown) =>
  String(v ?? "—").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function emailHtml(a: OpenAlert): string {
  const d = a.details
  const rows: [string, unknown][] = [
    ["Property", d.property],
    ["Thermostat", d.thermostat],
    ["What happened", d.message],
    ["Indoor / outdoor", `${d.indoor_temp_f ?? "—"}°F / ${d.outdoor_temp_f ?? "—"}°F`],
    ["Setpoint (heat / cool)", `${d.setpoint.heat_f ?? "—"}°F / ${d.setpoint.cool_f ?? "—"}°F (mode ${d.mode ?? "—"})`],
    ["Band", `${d.band.name}: ${d.band.minHeatF}–${d.band.maxCoolF}°F`],
    ["Limits", `heat max ${d.limits.heat_max_f}°F, cool min ${d.limits.cool_min_f}°F`],
    ["Scheduled", d.scheduled_setpoint ? `${d.scheduled_setpoint.heat_f}/${d.scheduled_setpoint.cool_f}°F (${d.scheduled_setpoint.climate})` : "—"],
  ]
  return `<table cellpadding="6" style="font-family:sans-serif;font-size:14px">${rows
    .map(([k, v]) => `<tr><td><strong>${esc(k)}</strong></td><td>${esc(v)}</td></tr>`).join("")}</table>`
}

export async function notifyCriticalAlerts(
  admin   : Admin,
  settings: SettingsMap,
  alerts  : OpenAlert[],
  now     : Date,
): Promise<{ sent: number; errors: string[] }> {
  const due = alerts.filter(a => decideNotification(a, settings, now) === "send")
  const out = { sent: 0, errors: [] as string[] }
  if (due.length === 0) return out

  const key = process.env.RESEND_API_KEY
  if (!key || key.startsWith("re_placeholder")) {
    out.errors.push("RESEND_API_KEY not configured")
    return out
  }
  const resend = new Resend(key)

  for (const a of due) {
    // Claim first so two evaluations at once cannot both send.
    const { data: claimed, error: claimErr } = await (admin as any)
      .from("alerts")
      .update({ notified_at: now.toISOString() })
      .eq("id", a.id)
      .is("notified_at", null)
      .select("id")
    if (claimErr) { out.errors.push(claimErr.message); continue }
    if (!claimed || claimed.length === 0) continue

    let failure: string | null = null
    try {
      const { error } = await resend.emails.send({
        from   : "FCCH Reports <reports@foxcitiescorporatehousing.com>",
        to     : [recipientOf(settings)],
        subject: `Critical: ${ALERT_LABELS[a.type as ThermostatAlertType] ?? a.type} — ${a.details.property}`,
        html   : emailHtml(a),
      })
      failure = error ? error.message : null
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e)
    }

    if (failure) {
      out.errors.push(failure)
      await (admin as any).from("alerts").update({ notified_at: null }).eq("id", a.id)   // retry next time
    } else {
      out.sent++
    }
  }
  return out
}
