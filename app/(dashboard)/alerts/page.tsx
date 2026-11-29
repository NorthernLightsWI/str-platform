import { redirect } from "next/navigation"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { AlertsClient, type AlertRow } from "@/components/alerts/alerts-client"
import { AlertList, type AlertItem } from "@/components/alerts/alert-list"
import type { AlertType } from "@/app/actions/alerts"
import type { Json } from "@/types/database"

function emailFromChannels(channels: Json): string {
  if (channels && typeof channels === "object" && !Array.isArray(channels)) {
    const email = (channels as Record<string, Json>).email
    if (typeof email === "string") return email
  }
  return ""
}

export default async function AlertsPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect("/login")

  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single()
  if (profile?.role !== "admin") redirect("/overview")

  const admin = createAdminClient()
  const { data } = await (admin as any)
    .from("visible_alert_settings")
    .select("id, alert_type, threshold, channels, is_enabled, created_at")
    .order("created_at", { ascending: false })

  const [{ data: openData, error: openError }, { data: resolvedData }] = await Promise.all([
    (admin as any).from("visible_alerts").select("*").is("resolved_at", null)
      .order("opened_at", { ascending: false }).limit(200),
    (admin as any).from("visible_alerts").select("*").not("resolved_at", "is", null)
      .order("resolved_at", { ascending: false }).limit(25),
  ])
  const rank: Record<string, number> = { critical: 0, warning: 1, info: 2 }
  const open     = ((openData ?? []) as AlertItem[]).sort((a, b) => rank[a.severity] - rank[b.severity])
  const resolved = (resolvedData ?? []) as AlertItem[]

  const alerts: AlertRow[] = (data ?? []).map((r: any) => ({
    id        : r.id,
    type      : r.alert_type as AlertType,
    threshold : r.threshold ?? null,
    email     : emailFromChannels(r.channels),
    enabled   : r.is_enabled,
    created_at: r.created_at,
  }))

  return (
    <div className="p-6 space-y-5 max-w-[900px]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Alerts</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Open thermostat alerts, and email rules for key portfolio metrics.
        </p>
      </div>

      <section className="rounded-xl border border-border bg-card">
        <h2 className="border-b border-border px-5 py-4 text-sm font-semibold text-foreground">
          Open thermostat alerts ({open.length})
        </h2>
        <AlertList alerts={open} empty={openError ? "Alerts could not be loaded." : "No open alerts."} />
      </section>

      {resolved.length > 0 && (
        <details className="rounded-xl border border-border bg-card">
          <summary className="cursor-pointer px-5 py-4 text-sm font-semibold text-foreground">Recently resolved</summary>
          <AlertList alerts={resolved} empty="" />
        </details>
      )}

      <h2 className="pt-2 text-lg font-semibold tracking-tight text-foreground">Portfolio email rules</h2>
      <AlertsClient initialAlerts={alerts} />
    </div>
  )
}
