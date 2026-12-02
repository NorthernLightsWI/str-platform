// Property expenses: import rules (CSV row -> property_expenses row) and per-building totals with the duplex split.
// Everything except getExpenseSummary is pure, so the import script, the helper and the tests share one set of rules.
// Admin-only data: getExpenseSummary must be called with a client whose user is an admin (RLS returns nothing otherwise).

import { createHash } from "crypto"

export type ProfitGroup  = "core" | "additional"
export type UnitScope    = "whole" | "upper" | "lower"
export type BuildingKind = "single" | "duplex"

// ── Import rules ────────────────────────────────────────────────────────────

export type ExpenseCsvRow = {
  file_year: string; property: string; date: string; vendor: string; description: string; amount: string
  final_category: string; profit_group: string; source_tab: string; source_row: string; flag: string
}

export type ExpenseRow = {
  building     : string
  expense_date : string
  vendor       : string | null
  description  : string | null
  amount       : number
  category     : string
  profit_group : ProfitGroup
  unit_scope   : UnitScope
  source_year  : number
  source_tab   : string
  source_row   : number
  flag         : string | null
  import_key   : string
}

const PROFIT_GROUPS: Record<string, ProfitGroup> = {
  "core (counts in profit)"    : "core",
  "additional (not in profit)" : "additional",
}

// A description that names exactly one unit ("(upper)", "- Lower", "Upper Cleaning") belongs to that unit.
// Naming both, or neither, means shared. Only duplexes have units; the vendor name is never used.
export function detectUnitScope(description: string | null | undefined, kind: BuildingKind): UnitScope {
  if (kind !== "duplex") return "whole"
  const d     = String(description ?? "")
  const upper = /\bupper\b/i.test(d)
  const lower = /\blower\b/i.test(d)
  if (upper && !lower) return "upper"
  if (lower && !upper) return "lower"
  return "whole"
}

const money2 = (v: string | number) => Number(v).toFixed(2)

// Same source line, same values -> same key. Re-running an import therefore never duplicates a row.
export function importKey(r: Pick<ExpenseCsvRow, "file_year" | "source_tab" | "source_row" | "date" | "amount" | "description">): string {
  const parts = [r.file_year, r.source_tab, r.source_row, r.date, money2(r.amount), r.description].map(s => String(s ?? "").trim())
  return createHash("sha256").update(parts.join("|")).digest("hex")
}

export type CsvMapResult =
  | { row: ExpenseRow }
  | { skip: "flagged" | "unknown_building" | "invalid"; reason: string }

// buildingKinds: building name -> kind, from expense_buildings (or the proposed mapping in a dry run).
export function mapExpenseCsvRow(r: ExpenseCsvRow, buildingKinds: Map<string, BuildingKind>): CsvMapResult {
  if (String(r.flag ?? "").trim()) return { skip: "flagged", reason: r.flag.trim() }
  const building = String(r.property ?? "").trim()
  const kind     = buildingKinds.get(building)
  if (!kind) return { skip: "unknown_building", reason: `no mapping for building "${building}"` }

  const amount = Number(r.amount)
  const group  = PROFIT_GROUPS[String(r.profit_group ?? "").trim().toLowerCase()]
  const year   = Number(r.file_year), row = Number(r.source_row)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date) || Number.isNaN(Date.parse(r.date))) return { skip: "invalid", reason: `bad date "${r.date}"` }
  if (!Number.isFinite(amount) || String(r.amount).trim() === "")             return { skip: "invalid", reason: `bad amount "${r.amount}"` }
  if (!group)                                                                 return { skip: "invalid", reason: `unknown profit group "${r.profit_group}"` }
  if (!String(r.final_category ?? "").trim())                                 return { skip: "invalid", reason: "no category" }
  if (!Number.isInteger(year) || !Number.isInteger(row))                      return { skip: "invalid", reason: "bad file year or source row" }

  const description = String(r.description ?? "").trim() || null
  return {
    row: {
      building,
      expense_date : r.date,
      vendor       : String(r.vendor ?? "").trim() || null,
      description,
      amount       : Number(money2(amount)),
      category     : r.final_category.trim(),
      profit_group : group,
      unit_scope   : detectUnitScope(description, kind),
      source_year  : year,
      source_tab   : String(r.source_tab ?? "").trim(),
      source_row   : row,
      flag         : null,
      import_key   : importKey(r),
    },
  }
}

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

export type CategoryTotal = { category: string; total: number; upper?: number; lower?: number }
export type GroupTotals   = { total: number; upper?: number; lower?: number; byCategory: CategoryTotal[] }
export type ExpenseSummary = {
  building      : string
  kind          : BuildingKind
  from          : string
  to            : string
  upperSplitPct : number | null   // duplex only
  rows          : number
  core          : GroupTotals       // counts in profit
  additional    : GroupTotals       // shown, never in profit
}

export type SummaryInputRow = Pick<ExpenseRow, "amount" | "category" | "profit_group" | "unit_scope"> | {
  amount: number | string; category: string; profit_group: ProfitGroup; unit_scope: UnitScope
}

export function summarizeExpenses(
  rows: SummaryInputRow[],
  building: { building: string; kind: BuildingKind; upper_split_pct?: number | string | null },
  from: string,
  to: string,
): ExpenseSummary {
  const duplex = building.kind === "duplex"
  const pct    = duplex ? Number(building.upper_split_pct ?? 50) : null
  if (pct !== null && !(pct >= 0 && pct <= 100)) throw new Error(`Invalid Upper split ${building.upper_split_pct} for ${building.building}`)

  type Acc = { total: number; upper: number; lower: number; cats: Map<string, { total: number; upper: number; lower: number }> }
  const acc: Record<ProfitGroup, Acc> = {
    core       : { total: 0, upper: 0, lower: 0, cats: new Map() },
    additional : { total: 0, upper: 0, lower: 0, cats: new Map() },
  }
  for (const r of rows) {
    const g = acc[r.profit_group]
    if (!g) throw new Error(`Unknown profit group ${r.profit_group}`)
    const cents = toCents(r.amount)
    const cat   = g.cats.get(r.category) ?? { total: 0, upper: 0, lower: 0 }
    cat.total += cents; g.total += cents
    if (duplex) {
      const a = allocateCents(cents, r.unit_scope, pct!)
      cat.upper += a.upper; cat.lower += a.lower; g.upper += a.upper; g.lower += a.lower
    }
    g.cats.set(r.category, cat)
  }

  const out = (g: Acc): GroupTotals => ({
    total: fromCents(g.total),
    ...(duplex ? { upper: fromCents(g.upper), lower: fromCents(g.lower) } : {}),
    byCategory: [...g.cats.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([category, c]) => ({
      category, total: fromCents(c.total), ...(duplex ? { upper: fromCents(c.upper), lower: fromCents(c.lower) } : {}),
    })),
  })
  return { building: building.building, kind: building.kind, from, to, upperSplitPct: pct, rows: rows.length, core: out(acc.core), additional: out(acc.additional) }
}

// ── Read-only helper ────────────────────────────────────────────────────────

// Core and additional totals by category for one building and an inclusive date range (YYYY-MM-DD),
// with shared duplex costs split by the building's Upper percentage. Reads only; admin clients only.
export async function getExpenseSummary(supabase: any, building: string, from: string, to: string): Promise<ExpenseSummary> {
  const { data: b, error: be } = await supabase
    .from("expense_buildings").select("building, kind, upper_split_pct").eq("building", building).maybeSingle()
  if (be) throw new Error(`Could not read building ${building}: ${be.message}`)
  if (!b) throw new Error(`Unknown building ${building} (or not an admin)`)

  const rows: SummaryInputRow[] = []
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase
      .from("visible_property_expenses")
      .select("amount, category, profit_group, unit_scope")
      .eq("building", building).gte("expense_date", from).lte("expense_date", to)
      .order("id").range(offset, offset + 999)
    if (error) throw new Error(`Could not read expenses for ${building}: ${error.message}`)
    rows.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  return summarizeExpenses(rows, b, from, to)
}
