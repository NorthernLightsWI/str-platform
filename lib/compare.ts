// Year-over-year and month-over-month comparison: the one set of definitions the Compare page uses.
// Pure and client-safe (no Node modules, no I/O); tested in scripts/check-compare.ts.
//
// Revenue    = total_amount minus tax_total (total_amount when tax_total is missing, and those bookings are counted),
//              spread evenly over the stay's nights; only the nights inside the period count.
//              Confirmed guest bookings only: cancelled, pending, owner stays and blocks are left out.
// Nights     = nights occupied in the period; a unit's listings are merged, so a night counts once.
// Occupancy  = nights occupied / nights available (the unit's operating days in the period).
// ADR        = revenue / nights.
// Channel fees = host_fees, spread over nights like revenue.
// Kept revenue = kept_revenue of cancelled guest bookings, spread over the stay's would-be nights. Never revenue or nights.
// Expenses   = summarizeExpenses (lib/expense-totals.ts, the same math as getExpenseSummary): duplex split, short-term share.
//              Year views select by spreadsheet year (source_year), month views by expense_date.
// Operating profit = revenue - core expenses (- channel fees when that switch is on).
// Profit after ownership costs = operating profit - mortgage, insurance and property tax (lib/ownership.ts). Extra expenses (profit_group 'additional',
//              e.g. furniture and decor, repairs) are never in profit.
// Long-term tenants = bookings flagged is_long_term (booking_overrides). Left out of revenue, nights, ADR, channel fees
//              and occupancy unless includeLongTerm is on; their nights are also taken out of the available nights.

import { addDays, daysBetween } from "./local-date"
import { OWNERSHIP_EXPENSE_CATEGORIES } from "./ownership"
import { summarizeExpenses, type ExpenseBuilding, type GroupTotals, type ProfitGroup, type UnitScope } from "./expense-totals"

// ── Access ──────────────────────────────────────────────────────────────────

// Financial data is for admins only. A missing profile or role is not an admin.
export function canViewFinancials(role: string | null | undefined): boolean {
  return role === "admin"
}

// ── Bookings ────────────────────────────────────────────────────────────────

export type CompareBooking = {
  property_id  : string
  arrival      : string         // YYYY-MM-DD
  departure    : string         // YYYY-MM-DD, checkout (exclusive)
  status       : string
  booking_type : string | null
  is_block     : boolean | null
  total_amount : number | null
  tax_total    : number | null
  host_fees    : number | null
  kept_revenue : number | null
  long_term?   : boolean        // flagged as a long-term tenant (booking_overrides.is_long_term)
}

export type MetricsOptions = { includeLongTerm?: boolean }

const isGuestBooking = (b: CompareBooking) => b.booking_type === "booking" && !b.is_block
export const countsAsRevenue = (b: CompareBooking) => isGuestBooking(b) && b.status === "confirmed"
export const countsAsKept    = (b: CompareBooking) => isGuestBooking(b) && b.status === "cancelled" && Number(b.kept_revenue ?? 0) > 0

// Revenue of the whole stay, without tax. hasTax = false when tax_total is missing (total_amount used as is).
export function exTaxRevenue(b: Pick<CompareBooking, "total_amount" | "tax_total">): { amount: number; hasTax: boolean } {
  const total = Number(b.total_amount ?? 0)
  if (b.tax_total == null) return { amount: total, hasTax: false }
  return { amount: total - Number(b.tax_total), hasTax: true }
}

export const stayNights = (b: Pick<CompareBooking, "arrival" | "departure">) => Math.max(1, daysBetween(b.arrival, b.departure))

// Nights of a stay inside [start, end] (both inclusive). Departure is the checkout day, not a night.
export function nightsInPeriod(b: Pick<CompareBooking, "arrival" | "departure">, start: string, end: string): number {
  const from = b.arrival > start ? b.arrival : start
  const to   = b.departure < addDays(end, 1) ? b.departure : addDays(end, 1)
  return Math.max(0, daysBetween(from, to))
}

// Share of the stay that falls in the period (nights in period / stay nights).
export const shareInPeriod = (b: Pick<CompareBooking, "arrival" | "departure">, start: string, end: string) =>
  nightsInPeriod(b, start, end) / stayNights(b)

// ── Periods ─────────────────────────────────────────────────────────────────

export type CompareMode = "year" | "month"
export type Period = {
  start : string     // inclusive
  end   : string     // inclusive
  year  : number
  month : number | null   // 1-12 in month mode
  cut   : boolean    // ended early to match the days-to-date of an unfinished period
}
export type Comparison = { mode: CompareMode; current: Period; previous: Period; partial: boolean; label: string; expenseBasis: string }

const pad = (n: number) => String(n).padStart(2, "0")
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const md = (ymd: string) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8, 10))}`

// The same calendar day in another year; Feb 29 becomes Feb 28 when that year has none.
function sameDayIn(year: number, ymd: string): string {
  const m = Number(ymd.slice(5, 7)), d = Number(ymd.slice(8, 10))
  return `${year}-${pad(m)}-${pad(Math.min(d, lastDay(year, m)))}`
}

// Year vs year (any two years) or a month vs the same month a year earlier. When the current period is not
// finished, both periods stop at the same day (Jan 1 to Dec 2, both years). Periods in the future are refused.
export function comparePeriods(
  mode: CompareMode,
  sel: { year: number; compareYear?: number; month?: number },
  today: string,
): Comparison {
  const ty = Number(today.slice(0, 4))
  if (mode === "year") {
    const y = sel.year, p = sel.compareYear ?? sel.year - 1
    if (y > ty || p > ty) throw new Error("A year in the future cannot be compared")
    const partial = y === ty || p === ty
    // The unfinished year sets the cut-off day for both.
    const endFor = (yr: number) => (partial ? sameDayIn(yr, today) : `${yr}-12-31`)
    const period = (yr: number): Period => ({ start: `${yr}-01-01`, end: endFor(yr), year: yr, month: null, cut: partial && yr !== ty })
    const current = period(y), previous = period(p)
    return {
      mode, current, previous, partial,
      label: partial ? `Jan 1 to ${md(endFor(y))}, both years` : `Full years ${y} and ${p}`,
      expenseBasis: `Expenses by spreadsheet year (${y} and ${p} sheets)${partial ? `, up to ${md(endFor(y))}` : ""}`,
    }
  }
  const y = sel.year, m = sel.month ?? Number(today.slice(5, 7))
  const firstOf = `${y}-${pad(m)}-01`
  if (firstOf > today) throw new Error("A month in the future cannot be compared")
  const partial = y === ty && m === Number(today.slice(5, 7))
  const endFor = (yr: number) => (partial ? sameDayIn(yr, today) : `${yr}-${pad(m)}-${pad(lastDay(yr, m))}`)
  const period = (yr: number): Period => ({ start: `${yr}-${pad(m)}-01`, end: endFor(yr), year: yr, month: m, cut: partial && yr !== y })
  const current = period(y), previous = period(y - 1)
  return {
    mode, current, previous, partial,
    label: partial ? `${md(current.start)} to ${md(current.end)}, both years` : `${MONTHS[m - 1]} ${y} and ${MONTHS[m - 1]} ${y - 1}, full months`,
    expenseBasis: "Expenses by expense date",
  }
}

// ── Units ───────────────────────────────────────────────────────────────────

export type CompareProperty = { id: string; name: string; parent_property_id: string | null; is_active: boolean }
export type UnitBuilding = ExpenseBuilding & {
  whole_property_id?: string | null; upper_property_id?: string | null; lower_property_id?: string | null
  owned_until?: string | null   // sale date: ownership costs stop after it (lib/ownership.ts)
}

export type CompareUnit = {
  id         : string      // the group's main listing
  name       : string
  memberIds  : string[]    // the main listing and its child listings
  active     : boolean     // any listing in the group is active
  building   : string | null
  scope      : UnitScope | null   // which part of the building's costs belong to this unit
  openFrom   : string | null      // first night ever booked
  openUntil  : string | null      // inactive units: last night ever booked
}

const unitName = (building: string, scope: UnitScope) =>
  building.replace(/^\d+\s+/, "") + (scope === "upper" ? " Upper" : scope === "lower" ? " Lower" : "")

// One unit per listing group (child listings are merged into their main listing). Units are linked to their
// building's expenses by the expense_buildings mapping; a unit without one has no expenses and no profit.
export function buildUnits(properties: CompareProperty[], buildings: UnitBuilding[], bookings: CompareBooking[]): CompareUnit[] {
  const byId   = new Map(properties.map(p => [p.id, p]))
  const rootOf = (id: string) => { const p = byId.get(id); return p?.parent_property_id && byId.has(p.parent_property_id) ? p.parent_property_id : id }
  const link   = new Map<string, { building: string; scope: UnitScope }>()
  for (const b of buildings) {
    if (b.whole_property_id) link.set(b.whole_property_id, { building: b.building, scope: "whole" })
    if (b.upper_property_id) link.set(b.upper_property_id, { building: b.building, scope: "upper" })
    if (b.lower_property_id) link.set(b.lower_property_id, { building: b.building, scope: "lower" })
  }
  const units = new Map<string, CompareUnit>()
  for (const p of properties) {
    const root = rootOf(p.id)
    const rp   = byId.get(root)!
    const u    = units.get(root) ?? {
      id: root, name: rp.name, memberIds: [], active: false, building: null, scope: null, openFrom: null, openUntil: null,
    }
    u.memberIds.push(p.id)
    u.active = u.active || p.is_active
    const l = link.get(p.id)
    if (l && !u.building) { u.building = l.building; u.scope = l.scope; u.name = unitName(l.building, l.scope) }
    units.set(root, u)
  }
  for (const u of units.values()) {
    const mine = bookings.filter(b => u.memberIds.includes(b.property_id) && countsAsRevenue(b))
    if (!mine.length) continue
    u.openFrom = mine.reduce((m, b) => (b.arrival < m ? b.arrival : m), mine[0].arrival)
    if (!u.active) u.openUntil = addDays(mine.reduce((m, b) => (b.departure > m ? b.departure : m), mine[0].departure), -1)
  }
  return [...units.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// ── Metrics ─────────────────────────────────────────────────────────────────

export type CategoryAmount = { category: string; amount: number }
export type UnitMetrics = {
  hasBookings         : boolean
  hasExpenses         : boolean
  revenue             : number
  nights              : number
  availableNights     : number
  occupancy           : number | null   // percent
  adr                 : number | null
  channelFees         : number
  keptRevenue         : number
  bookings            : number
  bookingsWithoutTax  : number
  excludedStays       : number   // long-term stays left out in this period
  excludedNights      : number   // their nights, also taken out of availableNights
  coreExpenses        : number
  additionalExpenses  : number
  coreByCategory      : CategoryAmount[]
  extraByCategory     : CategoryAmount[]   // extra (profit_group 'additional') expenses, never in profit
}

export type ExpenseInputRow = { building: string; expense_date: string; source_year: number | null; amount: number | string; category: string; profit_group: ProfitGroup; unit_scope: UnitScope }

// Which expense rows belong to a period: month views by expense_date; year views by spreadsheet year, and only up
// to the cut-off day when the comparison stops early.
export function expensesInPeriod<R extends ExpenseInputRow>(rows: R[], period: Period, basis: CompareMode): R[] {
  if (basis === "month") return rows.filter(r => r.expense_date >= period.start && r.expense_date <= period.end)
  const fullYear = period.end === `${period.year}-12-31`
  return rows.filter(r => Number(r.source_year) === period.year && (fullYear || r.expense_date <= period.end))
}

function unitExpenseShare(g: { shortTerm: number; upper?: number; lower?: number }, scope: UnitScope): number {
  if (scope === "upper") return g.upper ?? 0
  if (scope === "lower") return g.lower ?? 0
  return g.shortTerm
}

const round2 = (n: number) => Math.round(n * 100) / 100

export function unitMetrics(
  unit     : CompareUnit,
  bookings : CompareBooking[],
  expenses : ExpenseInputRow[],
  building : ExpenseBuilding | null,
  period   : Period,
  basis    : CompareMode,
  options  : MetricsOptions = {},
): UnitMetrics {
  const members = new Set(unit.memberIds)
  const nightsSet = new Set<string>()
  const leaseNights = new Set<string>()
  let revenue = 0, fees = 0, kept = 0, count = 0, noTax = 0, excluded = 0
  for (const b of bookings) {
    if (!members.has(b.property_id)) continue
    const n = nightsInPeriod(b, period.start, period.end)
    if (n <= 0) continue
    const share = n / stayNights(b)
    if (countsAsRevenue(b) && b.long_term && !options.includeLongTerm) {
      excluded++
      for (let d = b.arrival > period.start ? b.arrival : period.start; d < b.departure && d <= period.end; d = addDays(d, 1)) leaseNights.add(d)
    } else if (countsAsRevenue(b)) {
      const r = exTaxRevenue(b)
      revenue += r.amount * share
      fees    += Number(b.host_fees ?? 0) * share
      count++
      if (!r.hasTax) noTax++
      for (let d = b.arrival > period.start ? b.arrival : period.start; d < b.departure && d <= period.end; d = addDays(d, 1)) nightsSet.add(d)
    } else if (countsAsKept(b)) {
      kept += Number(b.kept_revenue) * share
    }
  }

  // Nights the unit could be booked: its operating days inside the period.
  let available = 0
  if (unit.openFrom) {
    const from = unit.openFrom > period.start ? unit.openFrom : period.start
    const to   = unit.openUntil && unit.openUntil < period.end ? unit.openUntil : period.end
    available  = Math.max(0, daysBetween(from, to) + 1)
    // A leased night was never available for short-term guests (unless a guest stay also covers it).
    for (const d of leaseNights) if (d >= from && d <= to && !nightsSet.has(d)) available--
  }
  const excludedNights = [...leaseNights].filter(d => !nightsSet.has(d)).length

  let core = 0, additional = 0, cats: CategoryAmount[] = [], extraCats: CategoryAmount[] = []
  // Ownership-cost categories (property tax) are counted in ownership costs, not here, so they count once.
  const mine = building && unit.building && unit.scope
    ? expensesInPeriod(expenses.filter(e => e.building === unit.building && !OWNERSHIP_EXPENSE_CATEGORIES.includes(e.category)), period, basis) : []
  if (building && unit.scope && mine.length) {
    const s = summarizeExpenses(mine, building, period.start, period.end)
    core       = unitExpenseShare(s.core, unit.scope)
    additional = unitExpenseShare(s.additional, unit.scope)
    cats = s.core.byCategory.map(c => ({ category: c.category, amount: unitExpenseShare(c, unit.scope!) })).filter(c => c.amount !== 0)
    extraCats = s.additional.byCategory.map(c => ({ category: c.category, amount: unitExpenseShare(c, unit.scope!) })).filter(c => c.amount !== 0)
  }

  const nights = nightsSet.size
  return {
    hasBookings: count > 0, hasExpenses: mine.length > 0,
    revenue: round2(revenue), nights, availableNights: available,
    occupancy: count > 0 && available > 0 ? Math.min(100, (nights / available) * 100) : null,
    adr: nights > 0 ? round2(revenue / nights) : null,
    channelFees: round2(fees), keptRevenue: round2(kept), bookings: count, bookingsWithoutTax: noTax,
    excludedStays: excluded, excludedNights,
    coreExpenses: core, additionalExpenses: additional, coreByCategory: cats, extraByCategory: extraCats,
  }
}

// Profit needs both sides: without bookings or without expenses in the period it is "no data" (null).
export function unitProfit(m: UnitMetrics, hasExpenseMapping: boolean, subtractChannelFees: boolean): number | null {
  if (!hasExpenseMapping || !m.hasBookings || !m.hasExpenses) return null
  return round2(m.revenue - m.coreExpenses - (subtractChannelFees ? m.channelFees : 0))
}

export type PortfolioMetrics = Omit<UnitMetrics, "coreByCategory" | "extraByCategory"> & { units: number }

// Units with no data in the period add nothing (their available nights included), so occupancy only covers
// units that were operating and booked.
export function portfolioMetrics(list: UnitMetrics[]): PortfolioMetrics {
  const withData = list.filter(m => m.hasBookings || m.hasExpenses)
  const sum = (f: (m: UnitMetrics) => number) => round2(withData.reduce((t, m) => t + f(m), 0))
  const booked = withData.filter(m => m.hasBookings)
  const nights = booked.reduce((t, m) => t + m.nights, 0)
  const available = booked.reduce((t, m) => t + m.availableNights, 0)
  const revenue = sum(m => m.revenue)
  return {
    units: withData.length,
    hasBookings: booked.length > 0, hasExpenses: withData.some(m => m.hasExpenses),
    revenue, nights, availableNights: available,
    occupancy: booked.length && available > 0 ? Math.min(100, (nights / available) * 100) : null,
    adr: nights > 0 ? round2(revenue / nights) : null,
    channelFees: sum(m => m.channelFees), keptRevenue: sum(m => m.keptRevenue),
    bookings: withData.reduce((t, m) => t + m.bookings, 0), bookingsWithoutTax: withData.reduce((t, m) => t + m.bookingsWithoutTax, 0),
    excludedStays: list.reduce((t, m) => t + m.excludedStays, 0), excludedNights: list.reduce((t, m) => t + m.excludedNights, 0),
    coreExpenses: sum(m => m.coreExpenses), additionalExpenses: sum(m => m.additionalExpenses),
  }
}

// Portfolio profit: all revenue minus all core expenses (minus channel fees when switched on).
export function portfolioProfit(p: PortfolioMetrics, subtractChannelFees: boolean): number | null {
  if (!p.hasBookings && !p.hasExpenses) return null
  return round2(p.revenue - p.coreExpenses - (subtractChannelFees ? p.channelFees : 0))
}

// ── Change ──────────────────────────────────────────────────────────────────

export type MetricKey = "revenue" | "nights" | "occupancy" | "adr" | "channelFees" | "coreExpenses" | "profit" | "additionalExpenses" | "keptRevenue"
  | "ownershipCosts" | "profitAfterOwnership"

// Costs going up is bad; everything else going up is good.
export const HIGHER_IS_BETTER: Record<MetricKey, boolean> = {
  revenue: true, nights: true, occupancy: true, adr: true, profit: true, keptRevenue: true, profitAfterOwnership: true,
  channelFees: false, coreExpenses: false, additionalExpenses: false, ownershipCosts: false,
}

export type Change = { diff: number | null; pct: number | null; tone: "good" | "bad" | "neutral" }

// null = no data. Percent only when the earlier value is a real non-zero number; occupancy changes are in points.
export function change(current: number | null, previous: number | null, key: MetricKey): Change {
  if (current == null || previous == null) return { diff: null, pct: null, tone: "neutral" }
  const diff = round2(current - previous)
  const pct  = key === "occupancy" || previous === 0 ? null : (diff / Math.abs(previous)) * 100
  const tone = diff === 0 ? "neutral" : (diff > 0) === HIGHER_IS_BETTER[key] ? "good" : "bad"
  return { diff, pct, tone }
}

// ── Month-by-month series (unit detail chart) ───────────────────────────────

export function monthPeriods(year: number, today: string): (Period | null)[] {
  return Array.from({ length: 12 }, (_, i) => {
    const start = `${year}-${pad(i + 1)}-01`
    if (start > today) return null
    const full = `${year}-${pad(i + 1)}-${pad(lastDay(year, i + 1))}`
    return { start, end: full < today ? full : today, year, month: i + 1, cut: false }
  })
}

// The twelve months of a compared period's year, each clipped to that period's end, so the months of a
// year-to-date comparison add up to the table (Dec 2025 stops at Dec 2 when 2026 is compared to Dec 2).
// Months after the period's end are null (no data).
export function monthsOfPeriod(period: Period): (Period | null)[] {
  return Array.from({ length: 12 }, (_, i) => {
    const start = `${period.year}-${pad(i + 1)}-01`
    if (start > period.end) return null
    const full = `${period.year}-${pad(i + 1)}-${pad(lastDay(period.year, i + 1))}`
    return { start, end: full < period.end ? full : period.end, year: period.year, month: i + 1, cut: full > period.end }
  })
}

// Month by month for one unit and one compared period. Expenses go by expense date here.
export function unitMonthly(
  unit: CompareUnit, bookings: CompareBooking[], expenses: ExpenseInputRow[], building: ExpenseBuilding | null, period: Period,
  options: MetricsOptions = {},
): (UnitMetrics | null)[] {
  return monthsOfPeriod(period).map(p => (p ? unitMetrics(unit, bookings, expenses, building, p, "month", options) : null))
}

// ── Captions ────────────────────────────────────────────────────────────────

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]

// The compared periods in plain words, e.g. "Year to date: Jan 1 to Dec 2, 2026 compared with Jan 1 to Dec 2, 2025".
export function periodCaption(c: Comparison): string {
  const span = (p: Period) => `${md(p.start)} to ${md(p.end)}, ${p.year}`
  if (c.mode === "year") {
    return c.partial
      ? `Year to date: ${span(c.current)} compared with ${span(c.previous)}`
      : `Full year ${c.current.year} compared with full year ${c.previous.year}`
  }
  const m = MONTH_NAMES[(c.current.month ?? 1) - 1]
  return c.partial
    ? `Month to date: ${span(c.current)} compared with ${span(c.previous)}`
    : `${m} ${c.current.year} compared with ${m} ${c.previous.year}`
}

export const CELL_EXPLANATION = "Each cell shows this period, the earlier period below it in gray, and the change."
