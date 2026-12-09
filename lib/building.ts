// Whole-building profitability for a building that is partly rented long-term (Morrison: 1 short-term unit, 3 long-term).
// Pure and client-safe; tested in scripts/check-building.tsx.
//
// For a compared period (inside one calendar year):
//   Short-term revenue   = the short-term unit's revenue as on the rest of Compare (follows "Include long-term tenants").
//   Long-term rent       = each long-term unit's monthly rent, day by day: a day counts rent / days in its month, so a
//                          full month is the monthly rent and a part month is prorated by days (Jan 1 - Dec 7 = 11 + 7/31 months).
//                        + long-term stays flagged in the app (booking_overrides, e.g. the 2025 Morrison lease, OwnerRez
//                          13183514) on the short-term unit, spread over their nights like revenue, ex tax. When "Include
//                          long-term tenants" is on, those stays are already in short-term revenue and are NOT added here.
//   Double counting      = a rent entered for the "Short-term unit" is skipped on every night a flagged long-term stay
//                          covers, so the same unit and dates are counted once (from the booking). The long-term units are
//                          other apartments and are never covered by a booking.
//   Building costs       = every core expense of the building at 100% (utilities, snow and lawn not cut to the short-term
//                          share), plus mortgage, insurance and property tax at 100% (lib/ownership.ts).
//   Missing data         = a long-term unit with any day of the period not covered by a rent row is "not entered" (enter 0
//                          for a vacant stretch); ownership costs missing are "not entered". Totals that need them are null
//                          (shown "incomplete"), never a misleading partial number.

import { addDays, daysBetween, isYmd } from "./local-date"
import { countsAsRevenue, expensesInPeriod, exTaxRevenue, stayNights, type CompareBooking, type CompareMode, type ExpenseInputRow, type Period } from "./compare"
import { summarizeExpenses, type ExpenseBuilding } from "./expense-totals"
import { OWNERSHIP_EXPENSE_CATEGORIES, ownershipForUnit, type OwnershipBuilding, type OwnershipCostRow, type OwnershipParts } from "./ownership"

// The units a rent can be entered for. Labels only: never tenant names or other personal data (the table enforces it).
export const LONG_TERM_UNITS = ["Long-term unit 1", "Long-term unit 2", "Long-term unit 3"] as const
export const SHORT_TERM_UNIT = "Short-term unit"
export const RENT_UNITS: readonly string[] = [...LONG_TERM_UNITS, SHORT_TERM_UNIT]
export const RENT_UNIT_PATTERN = /^(Long-term unit [1-9]|Short-term unit)$/

export type LongTermRent = {
  id?          : string
  building     : string
  unit_label   : string
  monthly_rent : number
  start_date   : string          // YYYY-MM-DD, inclusive
  end_date     : string | null   // inclusive; null = still running
  note?        : string | null
}

const round2 = (n: number) => Math.round(n * 100) / 100
const daysInMonth = (ymd: string) => new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)), 0)).getUTCDate()

/** Each day of [start, end], both inclusive. */
function eachDay(start: string, end: string): string[] {
  const out: string[] = []
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d)
  return out
}

const covers = (r: LongTermRent, d: string) => r.start_date <= d && (r.end_date == null || d <= r.end_date)

/** Two rents of the same unit whose dates overlap (the app refuses these; listed so a bad row cannot count twice). */
export function overlappingRents(rents: LongTermRent[]): [LongTermRent, LongTermRent][] {
  const out: [LongTermRent, LongTermRent][] = []
  for (let i = 0; i < rents.length; i++) for (let j = i + 1; j < rents.length; j++) {
    const a = rents[i], b = rents[j]
    if (a.building !== b.building || a.unit_label !== b.unit_label) continue
    const aEnd = a.end_date ?? "9999-12-31", bEnd = b.end_date ?? "9999-12-31"
    if (a.start_date <= bEnd && b.start_date <= aEnd) out.push([a, b])
  }
  return out
}

export type UnitRent = {
  unit        : string
  amount      : number | null   // null = not entered for part of the period
  missingDays : number          // days of the period with no rent row
  skippedDays : number          // days skipped because a flagged long-term stay already counts them
  required    : boolean         // long-term units must be covered; the short-term unit only adds rent when entered
}

export type FlaggedStayIncome = { arrival: string; departure: string; amount: number; nights: number; inShortTermRevenue: boolean }

export type LongTermIncome = {
  units       : UnitRent[]
  flagged     : FlaggedStayIncome[]   // flagged stays overlapping the period
  flaggedAmount: number               // the part counted here (0 when they are in short-term revenue)
  total       : number | null         // null when a long-term unit's rent is not entered
  missingUnits: string[]
}

/**
 * Long-term income of a building for a period.
 * stUnitIds = listing ids of the building's short-term unit (its flagged stays become long-term rent).
 * includeLongTermInShortTerm = the "Include long-term tenants" switch: when on, flagged stays are in short-term revenue.
 */
export function longTermIncome(
  rents: LongTermRent[], building: string, bookings: CompareBooking[], stUnitIds: string[], period: Period, includeLongTermInShortTerm: boolean,
): LongTermIncome {
  const mine = rents.filter(r => r.building === building)
  const members = new Set(stUnitIds)
  const days = eachDay(period.start, period.end)

  // Flagged long-term stays on the short-term unit, and the nights they cover in the period.
  const flaggedNights = new Set<string>()
  const flagged: FlaggedStayIncome[] = []
  for (const b of bookings) {
    if (!members.has(b.property_id) || !b.long_term || !countsAsRevenue(b)) continue
    let n = 0
    for (let d = b.arrival > period.start ? b.arrival : period.start; d < b.departure && d <= period.end; d = addDays(d, 1)) { flaggedNights.add(d); n++ }
    if (n === 0) continue
    flagged.push({ arrival: b.arrival, departure: b.departure, amount: round2(exTaxRevenue(b).amount * n / stayNights(b)), nights: n, inShortTermRevenue: includeLongTermInShortTerm })
  }
  const flaggedAmount = includeLongTermInShortTerm ? 0 : round2(flagged.reduce((t, f) => t + f.amount, 0))

  const labels = [...LONG_TERM_UNITS, ...(mine.some(r => r.unit_label === SHORT_TERM_UNIT) ? [SHORT_TERM_UNIT] : [])]
  const units: UnitRent[] = labels.map(unit => {
    const rows = mine.filter(r => r.unit_label === unit)
    const required = unit !== SHORT_TERM_UNIT
    let sum = 0, missing = 0, skipped = 0
    for (const d of days) {
      const r = rows.filter(x => covers(x, d)).sort((a, b) => b.start_date.localeCompare(a.start_date))[0]   // latest start wins if rows overlap
      if (!r) { if (required) missing++; continue }
      if (unit === SHORT_TERM_UNIT && flaggedNights.has(d)) { skipped++; continue }
      sum += Number(r.monthly_rent) / daysInMonth(d)
    }
    return { unit, amount: missing ? null : round2(sum), missingDays: missing, skippedDays: skipped, required }
  })
  const missingUnits = units.filter(u => u.amount == null).map(u => u.unit)
  const total = missingUnits.length ? null : round2(units.reduce((t, u) => t + u.amount!, 0) + flaggedAmount)
  return { units, flagged, flaggedAmount, total, missingUnits }
}

export type BuildingProfit = {
  shortTermRevenue   : number
  longTerm           : LongTermIncome
  totalIncome        : number | null
  coreExpenses       : number | null    // 100% of the building's core expenses; null = no expense rows in the period
  channelFees        : number
  ownership          : OwnershipParts   // at 100%
  profitBefore       : number | null    // income - core expenses (- channel fees when switched on)
  profitAfter        : number | null    // profitBefore - ownership costs
  incomplete         : string[]         // what is missing, in plain words
}

/** Every core expense of the building in the period at 100% (no short-term share), by category. null = no expense rows.
 *  Same rows as the short-term figures (expensesInPeriod, property tax left to ownership costs), only not cut to the share. */
export function buildingCoreExpenses(
  expenses: ExpenseInputRow[], building: ExpenseBuilding, period: Period, basis: CompareMode,
): { total: number; byCategory: { category: string; total: number; shortTerm: number }[] } | null {
  const rows = expensesInPeriod(expenses.filter(e => e.building === building.building && !OWNERSHIP_EXPENSE_CATEGORIES.includes(e.category)), period, basis)
  if (!rows.length) return null
  const s = summarizeExpenses(rows, building, period.start, period.end)
  return { total: s.core.total, byCategory: s.core.byCategory.map(c => ({ category: c.category, total: c.total, shortTerm: c.shortTerm })).filter(c => c.total !== 0) }
}

/** Ownership costs of the whole building (100%), not the short-term share. */
export function buildingOwnership(row: OwnershipCostRow | undefined, b: OwnershipBuilding, p: Period): OwnershipParts {
  return ownershipForUnit(row, { ...b, kind: "single", short_term_share_pct: 100 }, "whole", p)
}

export function buildingProfit(args: {
  shortTermRevenue: number; channelFees: number; subtractChannelFees: boolean
  longTerm: LongTermIncome; coreExpensesTotal: number | null; ownership: OwnershipParts
}): BuildingProfit {
  const { longTerm, ownership } = args
  const totalIncome = longTerm.total == null ? null : round2(args.shortTermRevenue + longTerm.total)
  const incomplete: string[] = []
  if (longTerm.missingUnits.length) incomplete.push(`rent not entered: ${longTerm.missingUnits.join(", ")}`)
  if (args.coreExpensesTotal == null) incomplete.push("no building expenses in this period")
  if (ownership.missing.length) incomplete.push(`ownership costs not entered: ${ownership.missing.join(", ")}`)
  const profitBefore = totalIncome == null || args.coreExpensesTotal == null ? null
    : round2(totalIncome - args.coreExpensesTotal - (args.subtractChannelFees ? args.channelFees : 0))
  const profitAfter = profitBefore == null || ownership.total == null ? null : round2(profitBefore - ownership.total)
  return {
    shortTermRevenue: round2(args.shortTermRevenue), longTerm, totalIncome, coreExpenses: args.coreExpensesTotal,
    channelFees: args.channelFees, ownership, profitBefore, profitAfter, incomplete,
  }
}

/** Days of the period, for captions. */
export const periodDays = (p: Period) => daysBetween(p.start, p.end) + 1

// ── Entering a rent (Settings) ──────────────────────────────────────────────

export type RentInput = {
  id?: string | null; building: string; unit_label: string
  monthly_rent: string | number; start_date: string; end_date: string | null; note: string | null
}

/** Checks a rent and that it does not overlap another rent of the same unit. Used by the Settings action; others = the rents already stored for that unit. */
export function validateRent(input: RentInput, others: LongTermRent[]): { row?: LongTermRent; error?: string } {
  const unit = String(input.unit_label ?? "").trim()
  if (!RENT_UNIT_PATTERN.test(unit)) return { error: "Pick a unit (unit labels only, no tenant names)" }
  const raw = String(input.monthly_rent ?? "").replace(/[$,\s]/g, "")
  const rent = Number(raw)
  if (raw === "" || !Number.isFinite(rent) || rent < 0) return { error: "Monthly rent must be a number of 0 or more (0 = vacant)" }
  if (!isYmd(input.start_date)) return { error: "Start date is required" }
  const end = input.end_date ? String(input.end_date) : null
  if (end != null && !isYmd(end)) return { error: "End date is not a valid date" }
  if (end != null && end < input.start_date) return { error: "End date is before the start date" }
  const row: LongTermRent = {
    id: input.id ?? undefined, building: String(input.building), unit_label: unit, monthly_rent: Math.round(rent * 100) / 100,
    start_date: input.start_date, end_date: end, note: input.note?.trim() ? input.note.trim().slice(0, 500) : null,
  }
  const clash = overlappingRents([row, ...others.filter(o => o.id !== row.id && o.building === row.building && o.unit_label === row.unit_label)])
    .find(([a]) => a === row)
  if (clash) {
    const o = clash[1]
    return { error: `Overlaps the ${unit} rent from ${o.start_date} to ${o.end_date ?? "now"}: end that one first` }
  }
  return { row }
}

