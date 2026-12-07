import { createAdminClient } from "@/lib/supabase/admin"
import {
  fetchProperties,
  fetchBookings,
  fetchBookingsInWindow,
  type OwnerRezCredentials,
} from "@/lib/integrations/ownerrez"
import {
  bookingsSince, isAlreadyRunning, mapBookings, missingFromOwnerRez, MISSING_CHECK_DAYS, MISSING_CHECK_EVERY_MS,
  MISSING_CHECK_TYPE, SYNC_STALE_MS, type OurBooking, type SkipReason,
} from "@/lib/sync/ownerrez-bookings"
import { addDays, todayLocal } from "@/lib/local-date"

// ── Core sync function ────────────────────────────────────────────────────────

export type SyncResult = {
  propertiesSynced : number
  bookingsSynced   : number
  skipped?         : true      // another run was in progress; nothing was read or written
  missingCheck?    : { missing: number } | { error: string }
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

  // Overlap guard. A run left 'running' for over 10 minutes crashed: close it so it cannot block forever.
  await supabase
    .from("sync_log")
    .update({ status: "error", error_message: "abandoned: no finish within 10 minutes", completed_at: new Date().toISOString() })
    .eq("sync_type", "full")
    .eq("status", "running")
    .lt("started_at", new Date(Date.parse(startedAt) - SYNC_STALE_MS).toISOString())

  // Open sync log entry. The database allows one running OwnerRez sync (sync_log_one_running_ownerrez),
  // so two runs that start together cannot both get here; the other one is recorded as skipped.
  const { data: syncEntry, error: openErr } = await supabase
    .from("sync_log")
    .insert({ sync_type: "full", status: "running", started_at: startedAt })
    .select("id")
    .single()

  if (openErr) {
    if (isAlreadyRunning(openErr)) {
      await supabase.from("sync_log").insert({
        sync_type: "full", status: "skipped", started_at: startedAt, completed_at: new Date().toISOString(),
        records_synced: 0, records_failed: 0, metadata: { reason: "another sync was running" },
      })
      return { propertiesSynced: 0, bookingsSynced: 0, skipped: true }
    }
    throw new Error(`could not open the sync log entry: ${openErr.message}`)
  }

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

    // Once a day: bookings we have that OwnerRez no longer lists (deleted there). Report only.
    const missingCheck = await maybeCheckMissing(supabase, creds, orPropertyIds)

    return { propertiesSynced, bookingsSynced, ...(missingCheck ? { missingCheck } : {}) }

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

// ── Daily missing-bookings check (report only) ────────────────────────────────
// Reads the next year of stays from OwnerRez (all statuses and types) and lists our live bookings it no
// longer has. Writes one sync_log row (type ownerrez_missing_check) and nothing else: no booking is
// changed or deleted. A failure here is logged on that row and never fails the sync.
async function maybeCheckMissing(
  supabase     : ReturnType<typeof createAdminClient>,
  creds        : OwnerRezCredentials,
  orPropertyIds: string[],
): Promise<{ missing: number } | { error: string } | null> {
  const { data: recent } = await supabase
    .from("sync_log")
    .select("id")
    .eq("sync_type", MISSING_CHECK_TYPE)
    .gte("created_at", new Date(Date.now() - MISSING_CHECK_EVERY_MS).toISOString())
    .limit(1)
  if ((recent ?? []).length > 0) return null

  const startedAt = new Date().toISOString()
  const fromDate  = todayLocal()
  const toDate    = addDays(fromDate, MISSING_CHECK_DAYS)
  try {
    const theirs = await fetchBookingsInWindow(creds, orPropertyIds, fromDate, toDate)
    const { data: ours, error } = await supabase
      .from("bookings")
      .select("id, ownerrez_id, property_id, arrival, departure, status, is_block")
      .not("ownerrez_id", "is", null)
      .gte("departure", fromDate)
      .lte("arrival", toDate)
    if (error) throw error
    const missing = missingFromOwnerRez((ours ?? []) as OurBooking[], theirs.map(b => b.id), fromDate, toDate)
    await supabase.from("sync_log").insert({
      sync_type: MISSING_CHECK_TYPE, status: "success", started_at: startedAt, completed_at: new Date().toISOString(),
      records_synced: theirs.length, records_failed: missing.length,
      metadata: {
        window : { from: fromDate, to: toDate },
        missing: missing.map(b => ({ booking_id: b.id, ownerrez_id: b.ownerrez_id, property_id: b.property_id, arrival: b.arrival, departure: b.departure, status: b.status })),
      },
    })
    if (missing.length) console.warn(`[ownerrez-sync] ${missing.length} booking(s) in our database are no longer in OwnerRez; see sync_log ${MISSING_CHECK_TYPE}`)
    return { missing: missing.length }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error("[ownerrez-sync] missing-bookings check failed:", message)
    await supabase.from("sync_log").insert({
      sync_type: MISSING_CHECK_TYPE, status: "error", error_message: message, started_at: startedAt, completed_at: new Date().toISOString(),
    })
    return { error: message }
  }
}
