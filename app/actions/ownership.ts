"use server"

// Settings -> Ownership costs: save one building's mortgage / insurance / property tax for one year, and the
// short-term share of a single building (Morrison). Admins only; checked again here.

import { revalidatePath } from "next/cache"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { OWNERSHIP_YEARS } from "@/lib/ownership"

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error("Unauthorized")
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single()
  if (profile?.role !== "admin") throw new Error("Admin only")
  return user
}

/** "" or null = not entered; otherwise a non-negative number with at most 2 decimals. */
function parseMoney(v: unknown, what: string): number | null {
  if (v == null || String(v).trim() === "") return null
  const n = Number(String(v).replace(/[$,\s]/g, ""))
  if (!Number.isFinite(n) || n < 0) throw new Error(`${what} must be a number of 0 or more`)
  return Math.round(n * 100) / 100
}

export type OwnershipInput = {
  building: string; year: number
  monthly_mortgage: string | number | null; mortgage_includes_escrow: boolean
  annual_insurance: string | number | null; annual_property_tax: string | number | null
  note: string | null
}

export async function saveOwnershipCosts(input: OwnershipInput): Promise<{ ok?: true; error?: string }> {
  try {
    const user = await requireAdmin()
    if (!OWNERSHIP_YEARS.includes(Number(input.year))) return { error: `Year must be one of ${OWNERSHIP_YEARS.join(", ")}` }
    const row = {
      building                : String(input.building),
      year                    : Number(input.year),
      monthly_mortgage        : parseMoney(input.monthly_mortgage, "Monthly mortgage payment"),
      mortgage_includes_escrow: !!input.mortgage_includes_escrow,
      annual_insurance        : parseMoney(input.annual_insurance, "Yearly insurance"),
      annual_property_tax     : parseMoney(input.annual_property_tax, "Yearly property tax"),
      note                    : input.note?.trim() ? input.note.trim().slice(0, 500) : null,
      source                  : "entered",
      updated_by              : user.id,
      updated_at              : new Date().toISOString(),
    }
    const admin = createAdminClient() as any
    const { data: b } = await admin.from("expense_buildings").select("building").eq("building", row.building).maybeSingle()
    if (!b) return { error: `Unknown building ${row.building}` }
    const { error } = await admin.from("ownership_costs").upsert(row, { onConflict: "building,year" })
    if (error) return { error: error.message }
    revalidatePath("/settings"); revalidatePath("/compare")
    return { ok: true }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** The building's sale date ("Owned until"): ownership costs on Compare stop after it. "" or null clears it. */
export async function saveOwnedUntil(building: string, date: string | null): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin()
    const d = date?.trim() ? date.trim() : null
    if (d && (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + "T00:00:00Z")) || new Date(d + "T00:00:00Z").toISOString().slice(0, 10) !== d))
      return { error: "Owned until must be a date (YYYY-MM-DD) or empty" }
    if (d && (d < "2000-01-01" || d > "2100-12-31")) return { error: "Owned until must be between 2000 and 2100" }
    const admin = createAdminClient() as any
    const { data: b } = await admin.from("expense_buildings").select("building").eq("building", building).maybeSingle()
    if (!b) return { error: `Unknown building ${building}` }
    const { error } = await admin.from("expense_buildings").update({ owned_until: d, updated_at: new Date().toISOString() }).eq("building", building)
    if (error) {
      if (/owned_until/.test(error.message)) return { error: "Needs database migration 20261215000002_ownership_owned_until.sql, which is not applied yet" }
      return { error: error.message }
    }
    revalidatePath("/settings"); revalidatePath("/compare")
    return { ok: true }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** The short-term share of a single building (e.g. Morrison 25%): used for its shared utilities, snow and lawn
 *  and for its ownership costs on the Compare page. */
export async function saveShortTermShare(building: string, pct: string | number): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin()
    const n = Number(pct)
    if (!Number.isFinite(n) || n <= 0 || n > 100) return { error: "Share must be more than 0 and at most 100" }
    const admin = createAdminClient() as any
    const { data: b } = await admin.from("expense_buildings").select("building, kind").eq("building", building).maybeSingle()
    if (!b) return { error: `Unknown building ${building}` }
    if (b.kind !== "single") return { error: "Duplexes are split between Upper and Lower instead" }
    const { error } = await admin.from("expense_buildings").update({ short_term_share_pct: Math.round(n * 100) / 100, updated_at: new Date().toISOString() }).eq("building", building)
    if (error) return { error: error.message }
    revalidatePath("/settings"); revalidatePath("/compare")
    return { ok: true }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}
