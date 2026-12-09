"use server"

import { revalidatePath } from "next/cache"
import { createClient }      from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { canRecordCleaning, knownRole } from "@/lib/roles"

// Cleaning records are written with the service role, so the rules are checked here (the table's RLS says the same):
// admins and cleaners only; a cleaner only changes their own records (assigned_to), an admin any.
async function cleaningUser(): Promise<{ id: string; isAdmin: boolean } | { error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: "Unauthorized" }
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).maybeSingle()
  if (!canRecordCleaning(profile?.role)) return { error: "Forbidden" }
  return { id: user.id, isAdmin: knownRole(profile?.role) === "admin" }
}

/** Update one cleaning record: a cleaner's update only matches their own record; nothing matched = refused. */
async function updateOwnRecord(user: { id: string; isAdmin: boolean }, recordId: string, patch: Record<string, unknown>): Promise<string | null> {
  let q = (createAdminClient() as any).from("cleaning_records").update(patch).eq("id", recordId)
  if (!user.isAdmin) q = q.eq("assigned_to", user.id)
  const { data, error } = await q.select("id")
  if (error) return error.message
  return data && data.length ? null : "Not your cleaning record"
}

function revalidateCleaningPaths() {
  revalidatePath("/operations/property-overview")
  revalidatePath("/operations/cleaner-dashboard")
}

// ── Property Overview: admin "Mark as Clean" ──────────────────────────────────

export async function markAsClean(propertyId: string, bookingId: string | null = null) {
  const user = await cleaningUser()
  if ("error" in user) return { error: user.error }

  const now   = new Date()
  const admin = createAdminClient()

  const { error } = await admin.from("cleaning_records").insert({
    property_id    : propertyId,
    booking_id     : bookingId,
    assigned_to    : user.id,
    scheduled_date : now.toISOString().slice(0, 10),
    status         : "completed",
    completed_at   : now.toISOString(),
  })

  if (error) return { error: error.message }
  revalidateCleaningPaths()
  return { ok: true }
}

// ── Cleaner Dashboard: save notes to an in-progress record ────────────────────

export async function saveCleaningNotes(
  propertyId : string,
  bookingId  : string | null,
  recordId   : string | null,
  notes      : string,
): Promise<{ ok?: true; recordId?: string; error?: string }> {
  const user = await cleaningUser()
  if ("error" in user) return { error: user.error }

  const admin = createAdminClient()
  const now   = new Date()

  if (recordId) {
    const problem = await updateOwnRecord(user, recordId, { notes })
    if (problem) return { error: problem }
    return { ok: true, recordId }
  }

  const { data, error } = await admin
    .from("cleaning_records")
    .insert({
      property_id    : propertyId,
      booking_id     : bookingId,
      assigned_to    : user.id,
      scheduled_date : now.toISOString().slice(0, 10),
      status         : "in_progress",
      notes,
    })
    .select("id")
    .single()

  if (error) return { error: error.message }
  return { ok: true, recordId: data.id }
}

// ── Cleaner Dashboard: mark clean (optionally finishes an in-progress record) ─

export async function markAsCleanWithNotes(
  propertyId : string,
  bookingId  : string | null,
  recordId   : string | null,
  notes      : string,
): Promise<{ ok?: true; error?: string }> {
  const user = await cleaningUser()
  if ("error" in user) return { error: user.error }

  const admin = createAdminClient()
  const now   = new Date()

  if (recordId) {
    const problem = await updateOwnRecord(user, recordId, {
      status      : "completed",
      completed_at: now.toISOString(),
      notes       : notes || null,
    })
    if (problem) return { error: problem }
  } else {
    const { error } = await admin
      .from("cleaning_records")
      .insert({
        property_id    : propertyId,
        booking_id     : bookingId,
        assigned_to    : user.id,
        scheduled_date : now.toISOString().slice(0, 10),
        status         : "completed",
        completed_at   : now.toISOString(),
        notes          : notes || null,
      })

    if (error) return { error: error.message }
  }

  revalidateCleaningPaths()
  return { ok: true }
}
