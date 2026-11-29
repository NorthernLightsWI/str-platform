import { NextResponse } from "next/server"
import { SeamWebhook } from "seam"
import { createAdminClient } from "@/lib/supabase/admin"
import { evaluateAlerts } from "@/lib/alerts/engine"
import { ingestSeamEvent, type WebhookEvent } from "@/lib/thermostat/ingest"

// Seam webhook receiver. Stores telemetry and re-evaluates alerts; never writes to a device.
export async function POST(request: Request) {
  const admin = createAdminClient()
  const { data, error } = await admin.from("app_settings").select("value").eq("key", "seam_webhook_secret").maybeSingle()
  if (error) return NextResponse.json({ error: "Settings unavailable" }, { status: 500 })

  const secret = typeof data?.value === "string" ? data.value.trim() : ""
  if (!secret) return NextResponse.json({ error: "Webhook secret not configured" }, { status: 503 })

  const payload = await request.text()
  let event: WebhookEvent
  try {
    event = new SeamWebhook(secret).verify(payload, Object.fromEntries(request.headers)) as unknown as WebhookEvent
  } catch {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  let status
  try {
    status = await ingestSeamEvent(admin, event)
  } catch (e) {
    console.error("[thermostat-webhook]", e instanceof Error ? e.message : e)
    return NextResponse.json({ error: "Could not store event" }, { status: 500 })   // Seam retries
  }

  if (status === "stored") {
    try {
      await evaluateAlerts()
    } catch (e) {
      // The event is stored; the next evaluation catches up.
      console.error("[thermostat-webhook] alert evaluation failed:", e instanceof Error ? e.message : e)
    }
  }
  return NextResponse.json({ ok: true, status })
}
