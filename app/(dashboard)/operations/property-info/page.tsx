import { createClient }      from "@/lib/supabase/server"
import { knownRole } from "@/lib/roles"
import { createAdminClient } from "@/lib/supabase/admin"
import {
  PropertyInfoClient,
  type PropertyItemFull,
  type VendorContact,
  type RecurringItem,
  type ChangelogEntry,
} from "@/components/operations/property-info/property-info-client"

import { todayLocal } from "@/lib/local-date"
import { canCompleteRecurring, dueItems, GRACE_SETTING, graceDaysFrom, hiddenNote, itemsByListing, type RecurringProperty } from "@/lib/recurring"
import { countRecurringOnHidden } from "@/lib/hidden-properties"
import { defaultStayTimes } from "@/lib/stay-times"
import { effectiveClimate, LIMIT_FIELDS, LIMIT_KEYS, toNumOrNull, type SettingsMap } from "@/lib/thermostat/limits"

export default async function PropertyInfoPage() {
  const supabase = await createClient()
  const admin    = createAdminClient()

  const { data: { user } } = await supabase.auth.getUser()

  const [
    { data: profile },
    { data: propData },
    { data: infoData },
    { data: vendorData },
    { data: recurringData },
    { data: changelogData },
    { data: climateData },
    { data: settingsData },
    { data: groupData },
    { data: historyData },
    { data: graceData },
    recurringOnHidden,
    { data: stayDefaultData },
  ] = await Promise.all([
    supabase
      .from("profiles")
      .select("role, full_name")
      .eq("id", user!.id)
      .single(),

    (admin as any)
      .from("visible_properties")
      .select("id, external_name, internal_name, city, state")
      .eq("is_active", true)
      .order("external_name"),

    (admin as any)
      .from("visible_property_operational_info")
      .select("*"),

    (admin as any)
      .from("visible_vendor_contacts")
      .select("*")
      .order("created_at"),

    (admin as any)
      .from("visible_recurring_maintenance")
      .select("*")
      .order("created_at"),

    (admin as any)
      .from("visible_property_info_changelog")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100),

    // Separate query: before the migration is applied only this card falls back to defaults.
    (admin as any)
      .from("visible_properties")
      .select(["id", "latitude", "longitude", ...LIMIT_KEYS].join(", ")),

    admin.from("app_settings").select("key, value").in("key", Object.values(LIMIT_FIELDS).map(f => f.setting)),

    // Inactive ones too: a group's tasks show on whichever of its listings is active.
    (admin as any)
      .from("visible_properties")
      .select("id, external_name, internal_name, parent_property_id, is_active"),

    (admin as any)
      .from("visible_recurring_maintenance_history")
      .select("id, recurring_id")
      // seq follows recording order and is unique, the same order undo uses (created_at can tie).
      .order("seq", { ascending: false })
      .limit(2000),

    admin.from("app_settings").select("value").eq("key", GRACE_SETTING).maybeSingle(),

    countRecurringOnHidden(),

    admin.from("app_settings").select("key, value").in("key", ["default_checkin_time", "default_checkout_time"]),
  ])

  const role    = knownRole(profile?.role) ?? "none"   // no profile / unknown role: no edit buttons
  const canEdit = role === "admin" || role === "cleaner"
  // The actions check the saved role again; a missing profile gets no buttons for these.
  const canComplete = canCompleteRecurring(profile?.role)

  const infoMap    = new Map((infoData ?? []).map((i: any) => [i.property_id, i]))
  const vendors    = ((vendorData  as any[] | null)   ?? []) as VendorContact[]
  const today      = todayLocal()
  const graceDays  = graceDaysFrom(graceData?.value)
  const listings   = ((groupData as any[] | null) ?? []).map((p: any): RecurringProperty => ({
    id: p.id, name: p.internal_name || p.external_name, parent_property_id: p.parent_property_id, is_active: p.is_active,
  }))
  const listingName = new Map(listings.map(p => [p.id, p.name]))
  const latest      = new Map<string, string>()
  for (const h of (historyData as any[] | null) ?? []) if (h.recurring_id && !latest.has(h.recurring_id)) latest.set(h.recurring_id, h.id)
  const recurring   = ((recurringData as any[] | null) ?? []) as RecurringItem[]
  const byListing   = itemsByListing(recurring, listings)
  const note        = hiddenNote(dueItems(recurring, listings, today, graceDays).notShown, recurringOnHidden)
  const changelog  = ((changelogData as any[] | null) ?? []) as ChangelogEntry[]

  const stayDefaults = defaultStayTimes(Object.fromEntries((stayDefaultData ?? []).map((s: any) => [s.key, s.value])))

  const climateById = new Map<string, any>((climateData ?? []).map((c: any) => [c.id, c]))
  const settings: SettingsMap = Object.fromEntries((settingsData ?? []).map(s => [s.key, s.value]))

  const properties: PropertyItemFull[] = (propData ?? []).map((p: any) => ({
    id          : p.id,
    name        : p.internal_name || p.external_name,
    externalName: p.external_name,
    city        : p.city ?? null,
    state       : p.state ?? null,
    info        : (infoMap.get(p.id) ?? null) as PropertyItemFull["info"],
    vendors     : vendors.filter(v => v.property_id === p.id),
    recurring   : (byListing.get(p.id) ?? []).map(r => ({
      ...r,
      lastHistoryId: latest.get(r.id) ?? null,
      ownerName    : r.property_id === p.id ? null : listingName.get(r.property_id) ?? null,
    })),
    climate     : {
      latitude : toNumOrNull(climateById.get(p.id)?.latitude),
      longitude: toNumOrNull(climateById.get(p.id)?.longitude),
      climate  : effectiveClimate(settings, climateById.get(p.id)),
    },
    changelog   : changelog.filter(c => c.property_id === p.id),
  }))

  return (
    <div className="p-4 md:p-6 space-y-5 max-w-[1400px]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Property Info</h1>
        {note && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
        <p className="mt-0.5 text-sm text-muted-foreground">
          Access codes, Wi-Fi, vendor contacts, and maintenance schedules.
        </p>
      </div>

      {properties.length === 0 ? (
        <div className="rounded-xl border border-border bg-card px-6 py-14 text-center">
          <p className="text-sm font-medium text-foreground">No properties found</p>
          <p className="mt-1 text-xs text-muted-foreground">Add active properties to manage their info.</p>
        </div>
      ) : (
        <PropertyInfoClient properties={properties} role={role} canEdit={canEdit} canComplete={canComplete} today={today} graceDays={graceDays} stayDefaults={stayDefaults} />
      )}
    </div>
  )
}
