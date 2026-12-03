import { createAdminClient } from "@/lib/supabase/admin"
import { fetchReviewsForProperty, type OwnerRezCredentials } from "@/lib/integrations/ownerrez"
import { mapReview, type LinkedBooking } from "@/lib/sync/reviews-map"

const BETWEEN_PROPERTIES_MS = 3_000

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

// Our bookings by OwnerRez id, to link each review to its stay and name its guest. Read once per sync.
export async function loadLinkedBookings(supabase: any): Promise<Map<string, LinkedBooking>> {
  const out = new Map<string, LinkedBooking>()
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase
      .from("bookings").select("id, ownerrez_id, guest_name").not("ownerrez_id", "is", null)
      .order("id").range(offset, offset + 999)
    if (error) throw new Error(`Could not read bookings: ${error.message}`)
    for (const b of data ?? []) out.set(String(b.ownerrez_id), { id: b.id, guest_name: b.guest_name })
    if (!data || data.length < 1000) break
  }
  return out
}

export type ReviewsSyncResult = {
  propertiesProcessed : number
  reviewsSynced       : number
}

export async function runReviewsSync(): Promise<ReviewsSyncResult> {
  const supabase  = createAdminClient()
  const startedAt = new Date().toISOString()

  const { data: settingsRows } = await supabase
    .from("app_settings")
    .select("key, value")

  const NEEDED = new Set(["ownerrez_email", "ownerrez_api_token"])
  const settings: Record<string, string> = {}
  for (const row of settingsRows ?? []) {
    if (!NEEDED.has(row.key)) continue
    try { settings[row.key] = JSON.parse(row.value as string) } catch { settings[row.key] = row.value as string }
  }

  const creds: OwnerRezCredentials = {
    email    : settings.ownerrez_email,
    apiToken : settings.ownerrez_api_token,
  }

  if (!creds.email || !creds.apiToken) {
    throw new Error("ownerrez_email and ownerrez_api_token must be set in app_settings")
  }

  const { data: syncEntry } = await supabase
    .from("sync_log")
    .insert({ sync_type: "reviews", status: "running", started_at: startedAt })
    .select("id")
    .single()

  const syncId = syncEntry?.id
  let propertiesProcessed = 0
  let reviewsSynced       = 0

  try {
    const { data: properties } = await supabase
      .from("properties")
      .select("id, ownerrez_id")
      .not("ownerrez_id", "is", null)

    const props = properties ?? []
    const bookings = await loadLinkedBookings(supabase)

    for (let i = 0; i < props.length; i++) {
      if (i > 0) await sleep(BETWEEN_PROPERTIES_MS)

      const prop = props[i]
      if (!prop.ownerrez_id) continue

      const orReviews = await fetchReviewsForProperty(creds, prop.ownerrez_id)

      // lib/sync/reviews-map.ts: stars, date, body, response, booking and reviewer name (see the field list there).
      // The upsert matches on ownerrez_id, so stored reviews are updated in place; nothing is ever deleted.
      const reviewRows = orReviews.map(r => mapReview(r as Record<string, any>, prop.id, bookings))

      if (reviewRows.length > 0) {
        const { error } = await supabase
          .from("reviews")
          .upsert(reviewRows, { onConflict: "ownerrez_id" })
        if (error) throw error
        reviewsSynced += reviewRows.length
      }

      propertiesProcessed++
    }

    if (syncId) {
      await supabase
        .from("sync_log")
        .update({
          status         : "success",
          records_synced : reviewsSynced,
          records_failed : 0,
          completed_at   : new Date().toISOString(),
        })
        .eq("id", syncId)
    }

    return { propertiesProcessed, reviewsSynced }

  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)

    if (syncId) {
      await supabase
        .from("sync_log")
        .update({
          status         : "error",
          error_message  : message,
          records_synced : reviewsSynced,
          completed_at   : new Date().toISOString(),
        })
        .eq("id", syncId)
    }

    throw err
  }
}
