import { redirect } from "next/navigation"
import { createClient }      from "@/lib/supabase/server"
import type { OwnershipCostRow } from "@/lib/ownership"
import type { LongTermRent } from "@/lib/building"
import { createAdminClient } from "@/lib/supabase/admin"
import { canViewFinancials, type CompareBooking, type CompareProperty } from "@/lib/compare"
import { loadExpenseData } from "@/lib/expenses"
import { todayLocal } from "@/lib/local-date"
import { CompareClient } from "@/components/compare/compare-client"

// Financial data: admins only. Checked here on the server (the nav link is also admin-only), and the
// expenses are read with the signed-in user's own session, so their admin-only RLS applies as well.
export default async function ComparePage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect("/login")
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).maybeSingle()
  if (!canViewFinancials(profile?.role)) redirect("/overview")

  const admin = createAdminClient() as any

  // Long-term tenant flags (booking_overrides, set in the app; the sync never touches them). If they cannot be
  // read (for example before the migration is applied) the page still works, with nothing flagged.
  const longTerm = new Set<string>()
  {
    const { data, error } = await admin.from("visible_booking_overrides").select("booking_id").eq("is_long_term", true)
    if (error) console.error("[compare] could not read long-term flags, none applied:", error.message)
    for (const o of data ?? []) longTerm.add(o.booking_id)
  }

  // visible_* views: hidden listings (and their bookings) never reach this page. Inactive ones are kept for history.
  const bookings: CompareBooking[] = []
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await admin
      .from("visible_bookings")
      .select("id, property_id, arrival, departure, status, booking_type, is_block, total_amount, tax_total, host_fees, kept_revenue")
      .in("status", ["confirmed", "cancelled"])
      .order("arrival").order("id")
      .range(offset, offset + 999)
    if (error) throw new Error(`Could not read bookings: ${error.message}`)
    bookings.push(...(data ?? []).map(({ id, ...b }: any) => ({
      ...b,
      long_term    : longTerm.has(id),
      total_amount : b.total_amount == null ? null : Number(b.total_amount),
      tax_total    : b.tax_total    == null ? null : Number(b.tax_total),
      host_fees    : b.host_fees    == null ? null : Number(b.host_fees),
      kept_revenue : b.kept_revenue == null ? null : Number(b.kept_revenue),
    })))
    if (!data || data.length < 1000) break
  }

  const { data: propData, error: pe } = await admin
    .from("visible_properties")
    .select("id, internal_name, external_name, parent_property_id, is_active")
  if (pe) throw new Error(`Could not read properties: ${pe.message}`)
  const properties: CompareProperty[] = (propData ?? []).map((p: any) => ({
    id: p.id, name: p.internal_name || p.external_name, parent_property_id: p.parent_property_id, is_active: p.is_active,
  }))

  // With the sale dates (Settings -> Ownership costs, "Owned until"); before that migration, none (owned all year).
  const { buildings, rows: expenses } = await loadExpenseData(supabase, { withOwnedUntil: true })

  // Ownership costs (Settings -> Ownership costs). If they cannot be read (e.g. before the migration), every unit
  // shows "not entered" for them and the rest of the page is unchanged.
  const { data: ownData, error: oe } = await admin.from("visible_ownership_costs")
    .select("building, year, monthly_mortgage, mortgage_includes_escrow, annual_insurance, annual_property_tax")
  if (oe) console.error("[compare] could not read ownership costs:", oe.message)
  const n = (v: unknown) => (v == null ? null : Number(v))
  const ownership: OwnershipCostRow[] = (ownData ?? []).map((o: any) => ({
    building: o.building, year: Number(o.year), mortgage_includes_escrow: !!o.mortgage_includes_escrow,
    monthly_mortgage: n(o.monthly_mortgage), annual_insurance: n(o.annual_insurance), annual_property_tax: n(o.annual_property_tax),
  }))

  // Long-term rents (Settings -> Long-term rents), for the whole-building view. If they cannot be read (e.g. before the
  // migration), every long-term unit shows "not entered" and the building total is incomplete.
  const { data: rentData, error: re } = await admin.from("visible_long_term_rents").select("id, building, unit_label, monthly_rent, start_date, end_date")
  if (re) console.error("[compare] could not read long-term rents:", re.message)
  const rents: LongTermRent[] = (rentData ?? []).map((r: any) => ({
    id: r.id, building: r.building, unit_label: r.unit_label, monthly_rent: Number(r.monthly_rent), start_date: r.start_date, end_date: r.end_date ?? null,
  }))

  return (
    <div className="p-6 space-y-5 max-w-[1400px]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Compare</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Revenue, occupancy, costs and profit, year over year or month over the same month last year.
        </p>
      </div>
      <CompareClient bookings={bookings} properties={properties} buildings={buildings} expenses={expenses} today={todayLocal()} ownership={ownership} rents={rents} />
    </div>
  )
}
