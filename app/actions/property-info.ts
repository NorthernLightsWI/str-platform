"use server"

import { revalidatePath } from "next/cache"
import { createClient }      from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"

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
    role: profile?.role ?? "admin",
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
  const { error } = await admin
    .from("property_operational_info")
    .upsert({ ...data, property_id: propertyId } as any, { onConflict: "property_id" })

  if (error) return { error: error.message }

  if (changedFields?.length) {
    for (const cf of changedFields) {
      await logChange(propertyId, user.id, user.name, cf.field, cf.oldValue, cf.newValue)
    }
  }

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
  const { error } = await (admin as any)
    .from("property_operational_info")
    .upsert({ property_id: propertyId, lockbox_photo_url: url } as any, { onConflict: "property_id" })

  if (error) return { error: error.message }

  await logChange(propertyId, user.id, user.name, "lockbox_photo", null, "Photo updated")

  revalidatePath("/operations/property-info")
  return { ok: true }
}
