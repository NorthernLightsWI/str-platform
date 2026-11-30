import { NextResponse } from "next/server"
import { evaluateAlerts } from "@/lib/alerts/engine"
import { authorizeCaller } from "@/lib/thermostat/endpoint-auth"
import { jobFailed, unauthorized } from "@/lib/thermostat/endpoint-response"

// Re-evaluates alerts from stored readings. No Seam calls, never writes to a device.
export async function POST(request: Request) {
  const caller = authorizeCaller(request)
  if (!caller) return unauthorized()

  try {
    const a = await evaluateAlerts()
    return NextResponse.json({
      ok: true, thermostats: a.thermostats, opened: a.opened.length, updated: a.updated.length,
      resolved: a.resolved.length, emailsSent: a.emailsSent, emailErrors: a.emailErrors.length,
    })
  } catch (e) {
    return jobFailed("alerts-evaluate", e, caller)
  }
}
