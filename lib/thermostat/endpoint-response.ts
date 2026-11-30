import { NextResponse } from "next/server"
import type { CallerAuth } from "./endpoint-auth"

export const unauthorized = () => NextResponse.json({ error: "Unauthorized" }, { status: 401 })

/**
 * pg_net keeps responses in a table, so scheduled calls get no details: counts on success, and
 * only "failed" here. The message is in the Vercel logs.
 */
export function jobFailed(job: string, e: unknown, caller: CallerAuth) {
  const message = e instanceof Error ? e.message : String(e)
  console.error(`[thermostat-${job}]`, message)
  return NextResponse.json({ error: caller === "secret" ? message : "failed, see logs" }, { status: 500 })
}
