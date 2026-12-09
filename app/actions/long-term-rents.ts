"use server"

// Settings -> Long-term rents: add, edit and end a rent of one of Morrison's units. Admins only; checked again here.
// A rent change is a new row: end the old rent the day before, then add the new one. Overlapping rows of a unit are refused.

import { revalidatePath } from "next/cache"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { validateRent, type LongTermRent, type RentInput } from "@/lib/building"
import { isYmd } from "@/lib/local-date"

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error("Unauthorized")
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single()
  if (profile?.role !== "admin") throw new Error("Admin only")
  return user
}

type Result = { ok?: true; id?: string; error?: string }

async function unitRents(admin: any, building: string, unit: string): Promise<LongTermRent[]> {
  const { data, error } = await admin.from("visible_long_term_rents").select("id, building, unit_label, monthly_rent, start_date, end_date").eq("building", building).eq("unit_label", unit)
  if (error) throw new Error(error.message)
  return (data ?? []).map((r: any) => ({ ...r, monthly_rent: Number(r.monthly_rent) }))
}

export async function saveLongTermRent(input: RentInput): Promise<Result> {
  try {
    const user = await requireAdmin()
    const admin = createAdminClient() as any
    const { data: b } = await admin.from("expense_buildings").select("building").eq("building", String(input.building)).maybeSingle()
    if (!b) return { error: `Unknown building ${input.building}` }
    const v = validateRent(input, await unitRents(admin, String(input.building), String(input.unit_label ?? "").trim()))
    if (!v.row) return { error: v.error }
    const { id, ...fields } = v.row
    const values = { ...fields, updated_by: user.id, updated_at: new Date().toISOString() }
    const q = id ? admin.from("long_term_rents").update(values).eq("id", id).select("id").single()
                 : admin.from("long_term_rents").insert(values).select("id").single()
    const { data, error } = await q
    if (error) return { error: error.message }
    revalidatePath("/settings"); revalidatePath("/compare")
    return { ok: true, id: data?.id }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** End a running rent on a day (inclusive). */
export async function endLongTermRent(id: string, endDate: string): Promise<Result> {
  try {
    const user = await requireAdmin()
    if (!isYmd(endDate)) return { error: "End date is not a valid date" }
    const admin = createAdminClient() as any
    const { data: r, error: re } = await admin.from("visible_long_term_rents").select("id, start_date").eq("id", id).maybeSingle()
    if (re || !r) return { error: re?.message ?? "Rent not found" }
    if (endDate < r.start_date) return { error: "End date is before the start date" }
    const { error } = await admin.from("long_term_rents").update({ end_date: endDate, updated_by: user.id, updated_at: new Date().toISOString() }).eq("id", id)
    if (error) return { error: error.message }
    revalidatePath("/settings"); revalidatePath("/compare")
    return { ok: true, id }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}
