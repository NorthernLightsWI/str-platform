import { createAdminClient } from "@/lib/supabase/admin"
import { MaintenanceClient } from "@/components/operations/maintenance/maintenance-client"
import { RecurringDue, type DueRow } from "@/components/operations/maintenance/recurring-due"
import { createClient } from "@/lib/supabase/server"
import { todayLocal } from "@/lib/local-date"
import { countRecurringOnHidden } from "@/lib/hidden-properties"
import { canCompleteRecurring, dueItems, GRACE_SETTING, graceDaysFrom, hiddenNote, type RecurringProperty } from "@/lib/recurring"
import type { IssueData } from "@/components/operations/maintenance/issue-card"

export default async function MaintenancePage() {
  const admin    = createAdminClient()
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const [
    { data: issueData }, { data: propData },
    { data: profile }, { data: recurringData }, { data: groupData }, { data: graceData }, recurringOnHidden,
  ] = await Promise.all([
    (admin as any)
      .from("visible_maintenance_issues")
      .select(`
        id, property_id, title, description, category, priority, status,
        notes, images, reporter_name, created_at, resolved_at,
        properties(external_name, internal_name)
      `)
      .order("created_at", { ascending: false }),

    (admin as any)
      .from("visible_properties")
      .select("id, external_name, internal_name")
      .eq("is_active", true)
      .order("external_name"),

    supabase.from("profiles").select("role").eq("id", user?.id ?? "").maybeSingle(),
    (admin as any).from("visible_recurring_maintenance").select("id, property_id, item_name, next_due_date, notes"),
    (admin as any).from("visible_properties").select("id, external_name, internal_name, parent_property_id, is_active"),
    admin.from("app_settings").select("value").eq("key", GRACE_SETTING).maybeSingle(),
    countRecurringOnHidden(),
  ])

  type RawIssue = {
    id            : string
    property_id   : string | null
    title         : string
    description   : string | null
    category      : string | null
    priority      : string | null
    status        : string
    notes         : string | null
    images        : string[] | null
    reporter_name : string | null
    created_at    : string
    resolved_at   : string | null
    properties    : { external_name: string; internal_name: string | null } | null
  }

  const issues: IssueData[] = ((issueData ?? []) as unknown as RawIssue[])
    .map(r => ({
    id            : r.id,
    title         : r.title,
    description   : r.description,
    category      : r.category,
    priority      : r.priority ?? "low",
    status        : r.status,
    notes         : r.notes,
    images        : r.images ?? null,
    created_at    : r.created_at,
    resolved_at   : r.resolved_at,
    property_name : r.properties
      ? (r.properties.internal_name || r.properties.external_name)
      : "Unknown property",
    reporter_name : r.reporter_name ?? null,
  }))

  const properties = (propData ?? []).map((p: any) => ({
    id  : p.id,
    name: p.internal_name || p.external_name,
  }))

  const today    = todayLocal()
  const listings = ((groupData ?? []) as any[]).map((p): RecurringProperty => ({
    id: p.id, name: p.internal_name || p.external_name, parent_property_id: p.parent_property_id, is_active: p.is_active,
  }))
  const { due, notShown } = dueItems(
    (recurringData ?? []) as { id: string; property_id: string; item_name: string; next_due_date: string; notes: string | null }[],
    listings, today, graceDaysFrom(graceData?.value),
  )
  const dueRows: DueRow[] = due.map(({ id, item_name, unit, next_due_date, status, daysLeft, notes }) =>
    ({ id, item_name, unit, next_due_date, status, daysLeft, notes }))

  return (
    <div className="p-6 space-y-5 max-w-[1400px]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Maintenance</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {issues.filter(i => i.status === "open" || i.status === "in_progress").length} active issue
          {issues.filter(i => i.status === "open" || i.status === "in_progress").length !== 1 ? "s" : ""}
          {" "}· {issues.length} total logged
        </p>
      </div>

      <RecurringDue rows={dueRows} today={today} canComplete={canCompleteRecurring(profile?.role)} note={hiddenNote(notShown, recurringOnHidden)} />

      <MaintenanceClient issues={issues} properties={properties} />
    </div>
  )
}
