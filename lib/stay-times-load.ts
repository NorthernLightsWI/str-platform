// Server only. Loads every property's check-in / check-out times for pages that show stays.
// Uses the admin client because cleaners cannot read property_operational_info, and reads only the
// two time columns through the visible view. A property with no row gets the app defaults.
// Never throws: if a read fails, the error is logged and the app defaults (or the built-in
// 3:00 PM / 10:00 AM) are used, so a page still shows its stays.

import { createAdminClient } from "@/lib/supabase/admin"
import { defaultStayTimes, stayTimesLookup, DEFAULT_CHECKIN_TIME, DEFAULT_CHECKOUT_TIME } from "@/lib/stay-times"

export type StayTimesLoad = {
  timesFor: (propertyId: string) => { checkIn: string; checkOut: string }
  error   : string | null   // set when the times could not be read and defaults are in use
}

export async function loadStayTimes(): Promise<StayTimesLoad> {
  const fallback = { checkIn: DEFAULT_CHECKIN_TIME, checkOut: DEFAULT_CHECKOUT_TIME }
  try {
    const admin = createAdminClient()
    const [rowsRes, settingsRes] = await Promise.all([
      (admin as any)
        .from("visible_property_operational_info")
        .select("property_id, check_in_time, check_out_time"),
      admin.from("app_settings").select("key, value").in("key", ["default_checkin_time", "default_checkout_time"]),
    ])
    const problems = [rowsRes?.error && `property times: ${rowsRes.error.message}`, settingsRes?.error && `default times: ${settingsRes.error.message}`].filter(Boolean)
    const defaults = settingsRes?.error
      ? fallback
      : defaultStayTimes(Object.fromEntries(((settingsRes?.data as any[] | null) ?? []).map(s => [s.key, s.value])))
    const rows = rowsRes?.error ? [] : ((rowsRes?.data as any[] | null) ?? [])
    const error = problems.length ? problems.join("; ") : null
    if (error) console.error("[stay-times] could not read check-in/out times, using defaults:", error)
    return { timesFor: stayTimesLookup(rows, defaults), error }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    console.error("[stay-times] could not read check-in/out times, using defaults:", error)
    return { timesFor: stayTimesLookup([], fallback), error }
  }
}
