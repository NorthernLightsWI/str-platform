"use server"

import { revalidatePath } from "next/cache"
import { createClient }      from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { knownRole } from "@/lib/roles"
import { defaultStayTimes, formatTime12, propertyInfoPayload, stayTimesUpdate } from "@/lib/stay-times"

// ── Auth helper ───────────────────────────────────────────────────────────────

async function getUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, full_name")
    .eq("id", user.id)
    .single()

  return {
    id  : user.id,
    role: knownRole(profile?.role) ?? "none",   // no profile / unknown role: matches no allowed role
    name: (profile?.full_name as string | null) ?? user.email ?? "Unknown",
  }
}

// ── Changelog helper ──────────────────────────────────────────────────────────

async function logChange(
  propertyId  : string,
  userId      : string,
  userName    : string,
  field       : string,
  oldValue    : string | null,
  newValue    : string | null,
) {
  const admin = createAdminClient() as any
  await admin.from("property_info_changelog").insert({
    property_id    : propertyId,
    changed_by_id  : userId,
    changed_by_name: userName,
    field_changed  : field,
    old_value      : oldValue,
    new_value      : newValue,
  })
}

// ── Property operational info ─────────────────────────────────────────────────

export async function upsertPropertyInfo(
  propertyId    : string,
  data          : Record<string, string | null>,
  changedFields?: Array<{ field: string; oldValue: string | null; newValue: string | null }>,
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!["admin", "cleaner"].includes(user.role)) return { error: "Forbidden" }

  const admin = createAdminClient()
  // Check-in/out times are saved only by saveStayTimes. A property without a row gets the app defaults.
  const { row, error: readError } = await infoRow(admin, propertyId)
  if (readError) return { error: readError }
  const defaults = row ? null : await appStayDefaults(admin)
  if (defaults && "error" in defaults) return { error: defaults.error }
  const payload = propertyInfoPayload(propertyId, data, !!row, defaults ?? { checkIn: "", checkOut: "" })
  const { error } = row
    ? await admin.from("property_operational_info").upsert(payload as any, { onConflict: "property_id" })
    : await admin.from("property_operational_info").insert(payload as any)

  if (error) return { error: error.message }

  if (changedFields?.length) {
    for (const cf of changedFields) {
      await logChange(propertyId, user.id, user.name, cf.field, cf.oldValue, cf.newValue)
    }
  }

  revalidatePath("/operations/property-info")
  return { ok: true }
}

// No row seen means a plain insert (never an upsert), so a row the view does not show is never overwritten.
async function infoRow(admin: any, propertyId: string): Promise<{ row: any | null; error?: string }> {
  const { data, error } = await admin
    .from("visible_property_operational_info").select("property_id, check_in_time, check_out_time").eq("property_id", propertyId).maybeSingle()
  return error ? { row: null, error: error.message } : { row: data ?? null }
}

async function appStayDefaults(admin: any): Promise<{ checkIn: string; checkOut: string } | { error: string }> {
  const { data, error } = await admin.from("app_settings").select("key, value").in("key", ["default_checkin_time", "default_checkout_time"])
  if (error) return { error: error.message }
  return defaultStayTimes(Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value])))
}

// ── Check-in / check-out times (admins only: the thermostat planner and alerts use them) ──

export async function saveStayTimes(
  propertyId: string,
  checkIn   : string,
  checkOut  : string,
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (user.role !== "admin") return { error: "Only admins can change check-in and check-out times" }

  const times = stayTimesUpdate(checkIn, checkOut)
  if ("error" in times) return { error: times.error }

  const admin = createAdminClient()
  const { row, error: readError } = await infoRow(admin, propertyId)
  if (readError) return { error: readError }

  const { error } = row
    ? await (admin as any).from("property_operational_info").update(times).eq("property_id", propertyId)
    : await (admin as any).from("property_operational_info").insert({ property_id: propertyId, ...times })
  if (error) return { error: error.message }

  const old = (k: "check_in_time" | "check_out_time") => (row?.[k] ? formatTime12(row[k]) : null)
  if (old("check_in_time")  !== formatTime12(times.check_in_time))  await logChange(propertyId, user.id, user.name, "check_in_time",  old("check_in_time"),  formatTime12(times.check_in_time))
  if (old("check_out_time") !== formatTime12(times.check_out_time)) await logChange(propertyId, user.id, user.name, "check_out_time", old("check_out_time"), formatTime12(times.check_out_time))

  revalidatePath("/operations/property-info")
  return { ok: true }
}

// ── Vendor contacts ───────────────────────────────────────────────────────────

export async function addVendorContact(
  propertyId: string,
  data: { category: string; name: string; phone?: string; email?: string; notes?: string },
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!["admin", "cleaner"].includes(user.role)) return { error: "Forbidden" }

  const admin = createAdminClient() as any
  const { error } = await admin.from("vendor_contacts").insert({
    property_id: propertyId,
    category   : data.category,
    name       : data.name,
    phone      : data.phone || null,
    email      : data.email || null,
    notes      : data.notes || null,
  })

  if (error) return { error: error.message }
  await logChange(propertyId, user.id, user.name, "vendor_added", null, data.name)
  revalidatePath("/operations/property-info")
  return { ok: true }
}

export async function updateVendorContact(
  id        : string,
  propertyId: string,
  data: { category: string; name: string; phone?: string; email?: string; notes?: string },
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!["admin", "cleaner"].includes(user.role)) return { error: "Forbidden" }

  const admin = createAdminClient() as any
  const { error } = await admin
    .from("vendor_contacts")
    .update({
      category: data.category,
      name    : data.name,
      phone   : data.phone || null,
      email   : data.email || null,
      notes   : data.notes || null,
    })
    .eq("id", id)

  if (error) return { error: error.message }
  await logChange(propertyId, user.id, user.name, "vendor_updated", null, data.name)
  revalidatePath("/operations/property-info")
  return { ok: true }
}

export async function deleteVendorContact(
  id        : string,
  propertyId: string,
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!["admin", "cleaner"].includes(user.role)) return { error: "Forbidden" }

  const admin = createAdminClient() as any
  const { error } = await admin.from("vendor_contacts").delete().eq("id", id)
  if (error) return { error: error.message }
  await logChange(propertyId, user.id, user.name, "vendor_deleted", null, null)
  revalidatePath("/operations/property-info")
  return { ok: true }
}

// Recurring maintenance: see app/actions/recurring.ts

// ── Lockbox photo URL save (browser uploads directly to Storage) ──────────────

export async function saveLockboxPhotoUrl(
  propertyId: string,
  url       : string,
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!["admin", "cleaner"].includes(user.role)) return { error: "Forbidden" }

  const admin = createAdminClient()
  const { row, error: readError } = await infoRow(admin, propertyId)
  if (readError) return { error: readError }
  const defaults = row ? null : await appStayDefaults(admin)
  if (defaults && "error" in defaults) return { error: defaults.error }
  const payload = propertyInfoPayload(propertyId, { lockbox_photo_url: url }, !!row, defaults ?? { checkIn: "", checkOut: "" })
  const { error } = row
    ? await (admin as any).from("property_operational_info").upsert(payload, { onConflict: "property_id" })
    : await (admin as any).from("property_operational_info").insert(payload)

  if (error) return { error: error.message }

  await logChange(propertyId, user.id, user.name, "lockbox_photo", null, "Photo updated")

  revalidatePath("/operations/property-info")
  return { ok: true }
}
