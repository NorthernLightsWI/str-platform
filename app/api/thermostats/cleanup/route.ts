import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { authorizeCaller } from "@/lib/thermostat/endpoint-auth"
import { jobFailed, unauthorized } from "@/lib/thermostat/endpoint-response"

// Deletes thermostat readings older than 90 days (cleanup_thermostat_readings in the database).
export async function POST(request: Request) {
  const caller = authorizeCaller(request)
  if (!caller) return unauthorized()

  try {
    const { data, error } = await (createAdminClient() as any).rpc("cleanup_thermostat_readings")
    if (error) throw new Error(error.message)
    return NextResponse.json({ ok: true, removed: data ?? 0 })
  } catch (e) {
    return jobFailed("cleanup", e, caller)
  }
}
