// Server only. Loads every property's check-in / check-out times for pages that show stays.
// Uses the admin client because cleaners cannot read property_operational_info, and reads only the
// two time columns through the visible view. A property with no row gets the app defaults.

import { createAdminClient } from "@/lib/supabase/admin"
import { defaultStayTimes, stayTimesLookup } from "@/lib/stay-times"

export async function loadStayTimes(): Promise<(propertyId: string) => { checkIn: string; checkOut: string }> {
  const admin = createAdminClient()
  const [{ data: rows }, { data: settings }] = await Promise.all([
    (admin as any)
      .from("visible_property_operational_info")
      .select("property_id, check_in_time, check_out_time"),
    admin.from("app_settings").select("key, value").in("key", ["default_checkin_time", "default_checkout_time"]),
  ])
  const defaults = defaultStayTimes(Object.fromEntries(((settings as any[] | null) ?? []).map(s => [s.key, s.value])))
  return stayTimesLookup((rows as any[] | null) ?? [], defaults)
}
