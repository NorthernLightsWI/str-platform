import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { evaluateAlerts } from "@/lib/alerts/engine"
import { authorizeCaller } from "@/lib/thermostat/endpoint-auth"
import { jobFailed, unauthorized } from "@/lib/thermostat/endpoint-response"
import { pollThermostats } from "@/lib/thermostat/ingest"
import { toBool } from "@/lib/thermostat/limits"
import { loadSettingsMap } from "@/lib/thermostat/load"
import { createSeamProvider } from "@/lib/thermostat/seam"

// Scheduled (signed) or manual with SYNC_SECRET; not in vercel.json. Evaluates alerts; reads devices from Seam only when
// thermostat_polling_enabled is on (default off) and a Seam key is saved. Never writes to a device.
export async function POST(request: Request) {
  const caller = authorizeCaller(request)
  if (!caller) return unauthorized()

  try {
    const admin    = createAdminClient()
    const settings = await loadSettingsMap(admin)
    const apiKey   = typeof settings.seam_api_key === "string" ? settings.seam_api_key.trim() : ""

    const poll = toBool(settings.thermostat_polling_enabled) && apiKey
      ? await pollThermostats(admin, createSeamProvider(apiKey), "poll")
      : null
    const alerts = await evaluateAlerts({ admin })

    if (caller === "signature") {
      return NextResponse.json({
        ok: true, polled: poll !== null, stored: poll?.stored ?? 0, pollErrors: poll?.errors.length ?? 0,
        opened: alerts.opened.length, resolved: alerts.resolved.length,
      })
    }
    return NextResponse.json({ ok: true, poll: poll ?? "skipped (polling off or no Seam key)", alerts })
  } catch (e) {
    return jobFailed("poll", e, caller)
  }
}
