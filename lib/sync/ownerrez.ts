import { createAdminClient } from "@/lib/supabase/admin"
import {
  fetchProperties,
  fetchBookings,
  type OwnerRezCredentials,
} from "@/lib/integrations/ownerrez"
import { bookingsSince, mapBookings, type SkipReason } from "@/lib/sync/ownerrez-bookings"

// ── Core sync function ────────────────────────────────────────────────────────

export type SyncResult = {
  propertiesSynced : number
  bookingsSynced   : number
}

export async function runOwnerRezSync(): Promise<SyncResult> {
  const supabase   = createAdminClient()
  const startedAt  = new Date().toISOString()

  // Read credentials from app_settings
  const { data: settingsRows } = await supabase
    .from("app_settings")
    .select("key, value")

  const NEEDED = new Set(["ownerrez_email", "ownerrez_api_token", "ownerrez_owner_id"])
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

  // Resolve owner profile UUID
  let ownerId: string = settings.ownerrez_owner_id
  if (!ownerId) {
    const { data: admin } = await supabase
      .from("profiles")
      .select("id")
      .eq("role", "admin")
      .limit(1)
      .single()

    if (!admin) throw new Error("No admin profile found")
    ownerId = admin.id
  }

  // Bookings are read incrementally: everything created or changed in OwnerRez since the last
  // successful sync started (minus an overlap), so edits to old bookings are picked up too.
  const { data: lastOk } = await (supabase as any)
    .from("sync_log")
    .select("started_at")
    .eq("sync_type", "full")
    .eq("status", "success")
    .not("started_at", "is", null)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle()
  const bookingsSinceUtc = bookingsSince(lastOk?.started_at)

  // Open sync log entry
  const { data: syncEntry } = await supabase
    .from("sync_log")
    .insert({ sync_type: "full", status: "running", started_at: startedAt })
    .select("id")
    .single()

  const syncId = syncEntry?.id
  let propertiesSynced = 0
  let bookingsSynced   = 0
  let skippedBookings  : Partial<Record<SkipReason, number>> = {}

  try {
    // Properties
    const orProperties = await fetchProperties(creds)

    const propertyRows = orProperties.map((p) => ({
      ownerrez_id   : String(p.id),
      owner_id      : ownerId,
      external_name : p.external_name,
      internal_name : p.name,
      max_guests    : p.max_guests,
      public_url    : p.public_url,
      thumbnail_url : p.thumbnail_url,
      description   : p.description   ?? null,
      photo_count   : p.photos?.length ?? null,
      bedrooms      : p.bedrooms,
      bathrooms     : p.bathrooms != null ? Number(p.bathrooms) : null,
      address       : p.address?.street     ?? null,
      city          : p.address?.city       ?? null,
      state         : p.address?.state      ?? null,
      zip           : p.address?.postal_code ?? null,
      country       : p.address?.country    ?? "US",
      is_active     : p.active && !p.is_snoozed,
    }))

    const { error: propErr } = await (supabase as any)
      .from("properties")
      .upsert(propertyRows, { onConflict: "ownerrez_id" })
    if (propErr) throw propErr
    propertiesSynced = propertyRows.length

    const orPropertyIds = orProperties.map((p) => String(p.id))

    const { data: uuidRows } = await supabase
      .from("properties")
      .select("id, ownerrez_id")
      .in("ownerrez_id", orPropertyIds)

    const propertyIdMap = new Map(
      (uuidRows ?? []).map((r) => [r.ownerrez_id!, r.id] as const),
    )

    // Bookings: guest bookings and owner stays; blocks and holds are skipped (see ownerrez-bookings.ts)
    const orBookings = await fetchBookings(creds, orPropertyIds, bookingsSinceUtc)
    const { rows: bookingRows, skipped } = mapBookings(orBookings, propertyIdMap)
    skippedBookings = skipped

    for (let i = 0; i < bookingRows.length; i += 200) {
      const { error: bookingErr } = await (supabase as any)
        .from("bookings")
        .upsert(bookingRows.slice(i, i + 200), { onConflict: "ownerrez_id" })
      if (bookingErr) throw bookingErr
    }
    bookingsSynced = bookingRows.length

    if (syncId) {
      await supabase
        .from("sync_log")
        .update({
          status         : "success",
          records_synced : propertiesSynced + bookingsSynced,
          records_failed : 0,
          completed_at   : new Date().toISOString(),
          metadata       : { bookings_since: bookingsSinceUtc, bookings_skipped: skippedBookings },
        })
        .eq("id", syncId)
    }

    return { propertiesSynced, bookingsSynced }

  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)

    if (syncId) {
      await supabase
        .from("sync_log")
        .update({
          status         : "error",
          error_message  : message,
          records_synced : propertiesSynced + bookingsSynced,
          completed_at   : new Date().toISOString(),
          metadata       : { bookings_since: bookingsSinceUtc },
        })
        .eq("id", syncId)
    }

    throw err
  }
}
