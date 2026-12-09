import { redirect } from "next/navigation"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { DashboardShell } from "@/components/dashboard-shell"
import { knownRole } from "@/lib/roles"

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect("/login")

  const { data: profile } = await supabase
    .from("profiles")
    .select("full_name, role")
    .eq("id", user.id)
    .single()

  const userName = profile?.full_name ?? user.email ?? "User"
  // No profile / unknown role: the middleware already sends them to /login; never shown the admin shell.
  const role     = knownRole(profile?.role) ?? "none"

  // A failed count (for example before the migration is applied) must not break every page.
  let openAlerts = 0
  if (profile?.role === "admin") {
    const { count } = await (createAdminClient() as any)
      .from("visible_alerts")
      .select("id", { count: "exact", head: true })
      .is("resolved_at", null)
    openAlerts = count ?? 0
  }

  return (
    <DashboardShell userName={userName} role={role} openAlerts={openAlerts}>
      {children}
    </DashboardShell>
  )
}
