// Expense totals: the duplex split, the short-term share and per-building summaries. Pure and client-safe
// (no Node modules), so pages can run exactly the same math in the browser. lib/expenses.ts re-exports all of it.

export type ProfitGroup  = "core" | "additional"
export type UnitScope    = "whole" | "upper" | "lower"
export type BuildingKind = "single" | "duplex"
// ── Split and totals ────────────────────────────────────────────────────────

const toCents   = (n: number | string) => Math.round(Number(n) * 100)
const fromCents = (c: number) => c / 100

// One expense, in cents: unit rows go entirely to their unit; shared rows are split, with Lower taking
// the remainder so the two halves always add back to the amount exactly.
export function allocateCents(amountCents: number, scope: UnitScope, upperSplitPct: number): { upper: number; lower: number } {
  if (scope === "upper") return { upper: amountCents, lower: 0 }
  if (scope === "lower") return { upper: 0, lower: amountCents }
  const upper = Math.round(amountCents * upperSplitPct / 100)
  return { upper, lower: amountCents - upper }
}

// ── Short-term share ────────────────────────────────────────────────────────
// Some buildings have long-term units whose costs are booked through the short-term unit (Morrison: 1 of 4).
// Core costs in the building's shared categories (default Utilities, Snow, Lawn) count at the short-term share;
// everything else (Cleaning, Internet, other core costs, and the whole 'additional' group) counts 100%.
export const DEFAULT_SHARED_CATEGORIES = ["Utilities", "Snow", "Lawn"]
export const SHORT_TERM_SHARE_LABEL    = "short-term share"

export function shortTermCents(
  amountCents: number,
  row: { category: string; profit_group: ProfitGroup },
  sharePct: number,
  sharedCategories: string[] = DEFAULT_SHARED_CATEGORIES,
): number {
  if (row.profit_group !== "core") return amountCents
  const shared = sharedCategories.some(c => c.trim().toLowerCase() === row.category.trim().toLowerCase())
  return shared ? Math.round(amountCents * sharePct / 100) : amountCents
}

// total = the whole building, as booked. shortTerm = what counts against the short-term rental(s).
// upper/lower (duplex only) split the short-term amount and always add back to it.
export type CategoryTotal = { category: string; total: number; shortTerm: number; upper?: number; lower?: number }
export type GroupTotals   = { total: number; shortTerm: number; upper?: number; lower?: number; byCategory: CategoryTotal[] }
export type ExpenseSummary = {
  building          : string
  kind              : BuildingKind
  from              : string
  to                : string
  upperSplitPct     : number | null   // duplex only
  shortTermSharePct : number          // 100 = the building is all short-term
  shortTermLabel    : string | null   // "short-term share" when shortTerm can differ from total
  sharedCategories  : string[]
  rows              : number
  core              : GroupTotals     // counts in profit
  additional        : GroupTotals     // shown, never in profit
}

export type SummaryInputRow = { amount: number | string; category: string; profit_group: ProfitGroup; unit_scope: UnitScope }

export type ExpenseBuilding = {
  building              : string
  kind                  : BuildingKind
  upper_split_pct?      : number | string | null
  short_term_share_pct? : number | string | null
  shared_categories?    : string[] | null
}

export function summarizeExpenses(rows: SummaryInputRow[], building: ExpenseBuilding, from: string, to: string): ExpenseSummary {
  const duplex = building.kind === "duplex"
  const pct    = duplex ? Number(building.upper_split_pct ?? 50) : null
  const share  = Number(building.short_term_share_pct ?? 100)
  const shared = building.shared_categories ?? DEFAULT_SHARED_CATEGORIES
  if (pct !== null && !(pct >= 0 && pct <= 100)) throw new Error(`Invalid Upper split ${building.upper_split_pct} for ${building.building}`)
  if (!(share >= 0 && share <= 100))             throw new Error(`Invalid short-term share ${building.short_term_share_pct} for ${building.building}`)

  type Sums = { total: number; shortTerm: number; upper: number; lower: number }
  type Acc  = Sums & { cats: Map<string, Sums> }
  const zero = (): Sums => ({ total: 0, shortTerm: 0, upper: 0, lower: 0 })
  const acc: Record<ProfitGroup, Acc> = { core: { ...zero(), cats: new Map() }, additional: { ...zero(), cats: new Map() } }
  for (const r of rows) {
    const g = acc[r.profit_group]
    if (!g) throw new Error(`Unknown profit group ${r.profit_group}`)
    const cents = toCents(r.amount)
    const st    = shortTermCents(cents, r, share, shared)
    const cat   = g.cats.get(r.category) ?? zero()
    for (const s of [cat, g]) {
      s.total += cents; s.shortTerm += st
      if (duplex) { const a = allocateCents(st, r.unit_scope, pct!); s.upper += a.upper; s.lower += a.lower }
    }
    g.cats.set(r.category, cat)
  }

  const units = (s: Sums) => (duplex ? { upper: fromCents(s.upper), lower: fromCents(s.lower) } : {})
  const out = (g: Acc): GroupTotals => ({
    total: fromCents(g.total), shortTerm: fromCents(g.shortTerm), ...units(g),
    byCategory: [...g.cats.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([category, c]) => ({ category, total: fromCents(c.total), shortTerm: fromCents(c.shortTerm), ...units(c) })),
  })
  return {
    building: building.building, kind: building.kind, from, to, upperSplitPct: pct,
    shortTermSharePct: share, shortTermLabel: share < 100 ? SHORT_TERM_SHARE_LABEL : null, sharedCategories: shared,
    rows: rows.length, core: out(acc.core), additional: out(acc.additional),
  }
}
