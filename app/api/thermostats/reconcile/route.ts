import { NextResponse } from "next/server"
import { reconcileAll } from "@/lib/thermostat/reconcile"
import { authorizeCaller, type CallerAuth } from "@/lib/thermostat/endpoint-auth"
import { jobFailed, unauthorized } from "@/lib/thermostat/endpoint-response"

async function run(dryRun: boolean, caller: CallerAuth) {
  try {
    const results = await reconcileAll(dryRun)
    const totalActions = results.reduce((n, r) => n + r.actions.length, 0)
    const totalErrors  = results.reduce((n, r) => n + r.errors.length,  0)
    const counts = { ok: true, properties: results.length, totalActions, totalErrors }
    return NextResponse.json(caller === "secret" ? { ...counts, results } : counts)
  } catch (err) {
    return jobFailed("reconcile", err, caller)
  }
}

// Vercel cron style: Authorization: Bearer ${CRON_SECRET}. Not in vercel.json.
export async function GET(request: Request) {
  const caller = authorizeCaller(request, { bearer: process.env.CRON_SECRET ?? "" })
  return caller === "secret" ? run(false, caller) : unauthorized()
}

// Scheduled (signed), or manual with SYNC_SECRET and optional ?dry=true
export async function POST(request: Request) {
  const caller = authorizeCaller(request)
  if (!caller) return unauthorized()
  return run(new URL(request.url).searchParams.get("dry") === "true", caller)
}
