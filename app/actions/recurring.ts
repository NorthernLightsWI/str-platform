"use server"

import { revalidatePath } from "next/cache"
import { createClient }      from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { todayLocal } from "@/lib/local-date"
import { canCompleteRecurring, canEditRecurring, doneDateProblem, firstDueDate, MAX_INTERVAL_DAYS, validInterval } from "@/lib/recurring"

type Result = { ok?: boolean; error?: string }

/** The signed-in user, only if their saved role is allowed. */
async function allowedUser(allowed: (role: string | null) => boolean) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: "Unauthorized" as const }
  const { data: profile } = await supabase.from("profiles").select("role, full_name").eq("id", user.id).single()
  if (!allowed((profile?.role as string | null) ?? null)) return { error: "Forbidden" as const }
  return { id: user.id, name: (profile?.full_name as string | null) ?? user.email ?? "Unknown" }
}

async function logChange(propertyId: string, user: { id: string; name: string }, field: string, oldValue: string | null, newValue: string | null) {
  await (createAdminClient() as any).from("property_info_changelog").insert({
    property_id: propertyId, changed_by_id: user.id, changed_by_name: user.name,
    field_changed: field, old_value: oldValue, new_value: newValue,
  })
}

function refresh() {
  revalidatePath("/operations/property-info")
  revalidatePath("/operations/maintenance")
}

/** Visible items only; a hidden listing's item cannot be changed from here. */
async function findItem(id: string): Promise<{ item_name: string; property_id: string; interval_days: number } | null> {
  const { data } = await (createAdminClient() as any)
    .from("visible_recurring_maintenance").select("item_name, property_id, interval_days").eq("id", id).maybeSingle()
  return data ?? null
}

/** A group's tasks belong to its parent listing (unless that one is hidden). */
async function ownerListing(propertyId: string): Promise<string | null> {
  const db = createAdminClient() as any
  const { data: p } = await db.from("visible_properties").select("id, parent_property_id").eq("id", propertyId).maybeSingle()
  if (!p) return null
  if (!p.parent_property_id) return p.id
  const { data: parent } = await db.from("visible_properties").select("id").eq("id", p.parent_property_id).maybeSingle()
  return parent?.id ?? p.id
}

export async function addRecurringItem(
  propertyId: string,
  data: { item_name: string; interval_days: number; notes?: string; filter_size?: string; last_done?: string },
): Promise<Result> {
  const user = await allowedUser(canEditRecurring)
  if ("error" in user) return { error: user.error }

  const name  = data.item_name.trim()
  const today = todayLocal()
  if (!name) return { error: "Enter a name" }
  if (!validInterval(data.interval_days)) return { error: `The interval must be between 1 and ${MAX_INTERVAL_DAYS} days` }
  if (data.last_done) {
    const problem = doneDateProblem(data.last_done, today)
    if (problem) return { error: problem }
  }
  const owner = await ownerListing(propertyId)
  if (!owner) return { error: "Property not found" }

  const { error } = await (createAdminClient() as any).from("recurring_maintenance").insert({
    property_id        : owner,
    item_name          : name,
    interval_days      : data.interval_days,
    notes              : data.notes || null,
    filter_size        : data.filter_size || null,
    last_completed_date: data.last_done || null,
    next_due_date      : firstDueDate(data.last_done || null, data.interval_days, today),
  })
  if (error) return { error: error.message }
  refresh()
  return { ok: true }
}

export async function markRecurringComplete(
  id  : string,
  opts: { filterSize?: string; completedOn?: string; notes?: string } = {},
): Promise<Result> {
  const user = await allowedUser(canCompleteRecurring)
  if ("error" in user) return { error: user.error }

  const today   = todayLocal()
  const on      = opts.completedOn || today
  const problem = doneDateProblem(on, today)
  if (problem) return { error: problem }
  const item = await findItem(id)
  if (!item) return { error: "Item not found" }

  const { error } = await (createAdminClient() as any).rpc("complete_recurring_item", {
    p_id: id, p_on: on, p_by: user.name, p_notes: opts.notes?.trim() || null, p_filter_size: opts.filterSize || null,
  })
  if (error) return { error: error.message }
  await logChange(item.property_id, user, item.item_name, null, `Completed ${on}`)
  refresh()
  return { ok: true }
}

export async function undoRecurringCompletion(id: string, historyId: string): Promise<Result> {
  const user = await allowedUser(canCompleteRecurring)
  if ("error" in user) return { error: user.error }
  const item = await findItem(id)
  if (!item) return { error: "Item not found" }

  const { error } = await (createAdminClient() as any).rpc("undo_recurring_completion", { p_id: id, p_history_id: historyId })
  if (error) return { error: error.message }
  await logChange(item.property_id, user, item.item_name, null, "Completion undone")
  refresh()
  return { ok: true }
}

export async function updateRecurringInterval(id: string, days: number): Promise<Result> {
  const user = await allowedUser(canEditRecurring)
  if ("error" in user) return { error: user.error }
  if (!validInterval(days)) return { error: `The interval must be between 1 and ${MAX_INTERVAL_DAYS} days` }
  const item = await findItem(id)
  if (!item) return { error: "Item not found" }

  const { error } = await (createAdminClient() as any).rpc("set_recurring_interval", { p_id: id, p_days: days })
  if (error) return { error: error.message }
  await logChange(item.property_id, user, item.item_name, `Every ${item.interval_days} days`, `Every ${days} days`)
  refresh()
  return { ok: true }
}

export async function deleteRecurringItem(id: string): Promise<Result> {
  const user = await allowedUser(canEditRecurring)
  if ("error" in user) return { error: user.error }
  const item = await findItem(id)
  if (!item) return { error: "Item not found" }

  const { error } = await (createAdminClient() as any).from("recurring_maintenance").delete().eq("id", id)
  if (error) return { error: error.message }
  await logChange(item.property_id, user, "recurring_deleted", item.item_name, null)
  refresh()
  return { ok: true }
}
