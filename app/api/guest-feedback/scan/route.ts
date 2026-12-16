import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { authorizeCaller } from "@/lib/thermostat/endpoint-auth"
import { runGuestFeedbackScan } from "@/lib/guest-feedback/scan"

// Guest feedback scan (lib/guest-feedback/scan.ts). Scheduled at :20 and :50 by Supabase pg_cron (job
// "guest-feedback-scan"): a signed request, the same as the ownerrez-sync and thermostat jobs. A manual call may send
// SYNC_SECRET as a bearer token. Fails closed: with neither, nobody gets in. Does nothing while the kill switch is off.
// The response carries counts only.
export async function POST(request: Request) {
  if (!authorizeCaller(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  try {
    const result = await runGuestFeedbackScan({ db: createAdminClient() })
    return NextResponse.json({ ok: !result.error, ...result }, { status: result.error ? 500 : 200 })
  } catch {
    return NextResponse.json({ ok: false, error: "scan failed" }, { status: 500 })
  }
}
