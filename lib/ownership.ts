// Ownership costs (mortgage, insurance, property tax) for the Compare page. Pure and client-safe.
//
// Stored per building and year (table ownership_costs). For a compared period:
//   mortgage   = monthly payment x months in the period, a partly covered month counting by its share of days
//                (Jan 1 - Dec 7 = 11 + 7/31 months; a full year = 12)
//   insurance  = yearly amount x days in the period / days in the year
//   tax        = yearly amount x days in the period / days in the year
// A unit's part of its building: duplex Upper = the building's upper split (50%), Lower = the rest; a single
// building = its short-term share (Morrison 25%, the same share used for its shared utilities, snow and lawn;
// 100% elsewhere). With mortgage_includes_escrow, insurance and tax are inside the mortgage and not added again.
// Sold buildings: owned_until (expense_buildings, optional) ends the costs on that date, inclusive. A period that
// overlaps it counts only up to it (mortgage by months, insurance and tax by days); a period entirely after it is $0.
// Empty (or the column not there yet) = owned the whole period.
// NULL is "not entered", never 0. A unit with anything missing has no ownership total, and a portfolio total
// over units with missing data is marked incomplete.

import type { BuildingKind, UnitScope } from "./expense-totals"

export type OwnershipCostRow = {
  building                 : string
  year                     : number
  monthly_mortgage         : number | null
  mortgage_includes_escrow : boolean
  annual_insurance         : number | null
  annual_property_tax      : number | null
  source?                  : string | null
  note?                    : string | null
}
export type OwnershipBuilding = { building: string; kind: BuildingKind; upper_split_pct?: number | string | null; short_term_share_pct?: number | string | null; owned_until?: string | null }
export type PeriodRange = { start: string; end: string }   // YYYY-MM-DD, both inclusive, inside one calendar year

// Expense categories that are ownership costs: left out of Compare expense totals so they count once.
export const OWNERSHIP_EXPENSE_CATEGORIES = ["Property Tax"]
export const OWNERSHIP_YEARS = [2022, 2023, 2024, 2025, 2026]

const DAY = 86_400_000
const ms = (d: string) => Date.parse(d + "T00:00:00Z")
const daysInYear  = (y: number) => (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 366 : 365)
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()   // m: 1-12
const round2 = (n: number) => Math.round(n * 100) / 100

/** How much of a year a period covers: months (for the monthly mortgage) and the share of the year's days. */
export function periodShare(p: PeriodRange): { year: number; months: number; yearFraction: number; days: number } {
  const year = Number(p.start.slice(0, 4))
  if (Number(p.end.slice(0, 4)) !== year) throw new Error("a period must stay inside one calendar year")
  const days = Math.round((ms(p.end) - ms(p.start)) / DAY) + 1
  let months = 0
  for (let m = 1; m <= 12; m++) {
    const first = `${year}-${String(m).padStart(2, "0")}-01`
    const last  = `${year}-${String(m).padStart(2, "0")}-${String(daysInMonth(year, m)).padStart(2, "0")}`
    const from = p.start > first ? p.start : first, to = p.end < last ? p.end : last
    if (from > to) continue
    months += (Math.round((ms(to) - ms(from)) / DAY) + 1) / daysInMonth(year, m)
  }
  return { year, months, yearFraction: days / daysInYear(year), days }
}

/** A valid owned-until date (YYYY-MM-DD), else null (= owned the whole time). */
export function ownedUntilOf(b: { owned_until?: string | null } | null | undefined): string | null {
  const d = b?.owned_until ? String(b.owned_until).slice(0, 10) : ""
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(ms(d)) ? d : null
}

/** The part of a period the building was owned: the period cut at owned_until; null when it is entirely after it. */
export function ownedPart(p: PeriodRange, ownedUntil: string | null): PeriodRange | null {
  if (!ownedUntil || ownedUntil >= p.end) return { start: p.start, end: p.end }
  if (ownedUntil < p.start) return null
  return { start: p.start, end: ownedUntil }
}

/** The unit's part of its building's ownership costs (0-1). */
export function unitOwnershipShare(b: OwnershipBuilding, scope: UnitScope): number {
  if (b.kind === "duplex") {
    const up = Number(b.upper_split_pct ?? 50) / 100
    return scope === "upper" ? up : scope === "lower" ? 1 - up : 1
  }
  return Number(b.short_term_share_pct ?? 100) / 100
}

export type OwnershipParts = {
  mortgage : number | null   // null = not entered
  insurance: number | null   // null = not entered (or inside the mortgage: see escrow)
  tax      : number | null
  escrow   : boolean         // insurance and tax are paid through the mortgage
  total    : number | null   // null unless everything needed is entered
  missing  : string[]        // "mortgage", "insurance", "property tax"
  share    : number          // the unit's part of the building
  ownedUntil?: string | null // the sale date, when the building was sold
  cutAt    ?: string | null  // the period was cut at the sale date
  afterSale?: boolean        // the whole period is after the sale: $0
}

/** A unit's ownership costs for a period. row = the building's row for that year (undefined = nothing entered). */
export function ownershipForUnit(row: OwnershipCostRow | undefined, b: OwnershipBuilding, scope: UnitScope, p: PeriodRange): OwnershipParts {
  const share = unitOwnershipShare(b, scope)
  const ownedUntil = ownedUntilOf(b)
  const owned = ownedPart(p, ownedUntil)
  const escrow = !!row?.mortgage_includes_escrow
  if (!owned) return { mortgage: 0, insurance: 0, tax: 0, escrow, total: 0, missing: [], share, ownedUntil, cutAt: null, afterSale: true }
  const cutAt = owned.end !== p.end ? owned.end : null
  const { months, yearFraction } = periodShare(owned)
  const val = (v: number | null | undefined, f: number) => (v == null ? null : round2(Number(v) * f * share))
  const mortgage  = val(row?.monthly_mortgage, months)
  const insurance = escrow ? 0 : val(row?.annual_insurance, yearFraction)
  const tax       = escrow ? 0 : val(row?.annual_property_tax, yearFraction)
  const missing = [mortgage == null && "mortgage", insurance == null && "insurance", tax == null && "property tax"].filter(Boolean) as string[]
  return { mortgage, insurance, tax, escrow, total: missing.length ? null : round2(mortgage! + insurance! + tax!), missing, share, ownedUntil, cutAt, afterSale: false }
}

/** Sum over units; incomplete when any unit has costs missing. total is null when nothing is entered at all. */
export function portfolioOwnership(list: OwnershipParts[]): { total: number | null; complete: boolean; missingUnits: number } {
  const missingUnits = list.filter(p => p.total == null).length
  const entered = list.filter(p => p.total != null)
  return { total: entered.length ? round2(entered.reduce((t, p) => t + p.total!, 0)) : null, complete: missingUnits === 0 && list.length > 0, missingUnits }
}

/** Profit after ownership costs: needs both an operating profit and a complete ownership total. */
export const profitAfterOwnership = (operating: number | null, ownership: number | null) =>
  operating == null || ownership == null ? null : round2(operating - ownership)
