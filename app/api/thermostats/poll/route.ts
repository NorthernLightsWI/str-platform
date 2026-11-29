import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { evaluateAlerts } from "@/lib/alerts/engine"
import { pollThermostats } from "@/lib/thermostat/ingest"
import { toBool } from "@/lib/thermostat/limits"
import { loadSettingsMap } from "@/lib/thermostat/load"
import { createSeamProvider } from "@/lib/thermostat/seam"

// Manual trigger only (not in vercel.json). Evaluates alerts; reads devices from Seam only when
// thermostat_polling_enabled is on (default off) and a Seam key is saved. Never writes to a device.
export async function POST(request: Request) {
  const secret = process.env.SYNC_SECRET
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  try {
    const admin    = createAdminClient()
    const settings = await loadSettingsMap(admin)
    const apiKey   = typeof settings.seam_api_key === "string" ? settings.seam_api_key.trim() : ""

    const poll = toBool(settings.thermostat_polling_enabled) && apiKey
      ? await pollThermostats(admin, createSeamProvider(apiKey), "poll")
      : null
    const alerts = await evaluateAlerts({ admin })

    return NextResponse.json({ ok: true, poll: poll ?? "skipped (polling off or no Seam key)", alerts })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
