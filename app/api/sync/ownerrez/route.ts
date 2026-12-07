import { NextResponse } from "next/server"
import { runOwnerRezSync } from "@/lib/sync/ownerrez"
import { authorizeCaller } from "@/lib/thermostat/endpoint-auth"

async function runSync() {
  try {
    const result = await runOwnerRezSync()
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

// Vercel cron sends GET with Authorization: Bearer ${CRON_SECRET}
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (secret) {
    const auth = request.headers.get("authorization")
    if (auth !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
  }
  return runSync()
}

// Scheduled every 30 minutes by Supabase pg_cron (job "ownerrez-sync"): a signed request, the same as the
// thermostat jobs (lib/thermostat/endpoint-auth.ts). External webhooks / manual triggers use SYNC_SECRET.
export async function POST(request: Request) {
  if (authorizeCaller(request, { bearer: "" }) === "signature") return runSync()
  const secret = process.env.SYNC_SECRET
  if (secret) {
    const auth = request.headers.get("authorization")
    if (auth !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
  }
  return runSync()
}
