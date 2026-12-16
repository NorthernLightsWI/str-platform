// Property expenses: import rules (CSV row -> property_expenses row) and per-building totals with the duplex split.
// Everything except getExpenseSummary is pure, so the import script, the helper and the tests share one set of rules.
// Admin-only data: getExpenseSummary must be called with a client whose user is an admin (RLS returns nothing otherwise).

import { createHash } from "crypto"

import { summarizeExpenses, type BuildingKind, type ExpenseBuilding, type ExpenseSummary, type ProfitGroup, type SummaryInputRow, type UnitScope } from "./expense-totals"

export * from "./expense-totals"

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
  | { row: ExpenseRow; corrected?: DateCorrection }
  | { skip: "flagged" | "unknown_building" | "invalid"; reason: string }

// A reviewed date fix for one spreadsheet line. It matches only that exact line (year, tab, row, original
// date and amount), so it can never touch anything else. The stored row keeps the original date in its flag note,
// and its import_key is built from the original line, so re-running stays idempotent.
export type DateCorrection = { file_year: string; source_tab: string; source_row: string; amount: string; from: string; to: string }

export function findDateCorrection(r: ExpenseCsvRow, corrections: DateCorrection[]): DateCorrection | undefined {
  const t = (s: unknown) => String(s ?? "").trim()
  return corrections.find(c => t(c.file_year) === t(r.file_year) && t(c.source_tab) === t(r.source_tab) && t(c.source_row) === t(r.source_row)
    && t(c.from) === t(r.date) && money2(c.amount) === money2(r.amount))
}

// buildingKinds: building name -> kind, from expense_buildings (or the proposed mapping in a dry run).
export function mapExpenseCsvRow(r: ExpenseCsvRow, buildingKinds: Map<string, BuildingKind>, corrections: DateCorrection[] = []): CsvMapResult {
  const fix = findDateCorrection(r, corrections)
  if (fix) {
    const m = mapExpenseCsvRow({ ...r, date: fix.to, flag: "" }, buildingKinds)
    if (!("row" in m)) return m
    const note = `Date corrected from ${fix.from} to ${fix.to} (year typo in the ${r.file_year} sheet)${r.flag?.trim() ? `; was flagged: ${r.flag.trim()}` : ""}`
    return { row: { ...m.row, flag: note, import_key: importKey(r) }, corrected: fix }
  }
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

// ── Read-only helper ────────────────────────────────────────────────────────

// Core and additional totals by category for one building and an inclusive date range (YYYY-MM-DD):
// the full building total, the short-term-allocated total (labelled "short-term share" when it can differ),
// and for duplexes the short-term amount split by the Upper percentage. Reads only; admin clients only.
export async function getExpenseSummary(supabase: any, building: string, from: string, to: string): Promise<ExpenseSummary> {
  const { buildings, rows } = await loadExpenseData(supabase, { building, from, to })
  const b = buildings.find(x => x.building === building)
  if (!b) throw new Error(`Unknown building ${building} (or not an admin)`)
  return summarizeExpenses(rows, b, from, to)
}

// The rows and building settings getExpenseSummary uses, for pages that summarize many periods at once
// (they then call summarizeExpenses per period, the same function as above). Only the fields the totals need;
// no vendor or description. Admin-only by RLS: any other user gets empty lists.
export type ExpenseBuildingInfo = ExpenseBuilding & {
  whole_property_id : string | null
  upper_property_id : string | null
  lower_property_id : string | null
  owned_until?      : string | null   // sale date, only with withOwnedUntil
}
export type ExpenseDataRow = SummaryInputRow & { building: string; expense_date: string; source_year: number | null }

export async function loadExpenseData(
  supabase: any,
  filter: { building?: string; from?: string; to?: string; withOwnedUntil?: boolean } = {},
): Promise<{ buildings: ExpenseBuildingInfo[]; rows: ExpenseDataRow[] }> {
  // Sale dates (owned_until), when asked for: read on their own so that before the migration adds the column (or on
  // any error) every building counts as owned the whole time and nothing else changes.
  const ownedUntil = new Map<string, string>()
  if (filter.withOwnedUntil) {
    const { data, error } = await supabase.from("expense_buildings").select("building, owned_until")
    if (error) console.error("[expenses] could not read owned-until dates, none applied:", error.message)
    for (const b of (data ?? []) as any[]) if (b.owned_until) ownedUntil.set(b.building, String(b.owned_until).slice(0, 10))
  }
  let bq = supabase.from("expense_buildings")
    .select("building, kind, upper_split_pct, short_term_share_pct, shared_categories, whole_property_id, upper_property_id, lower_property_id")
  if (filter.building) bq = bq.eq("building", filter.building)
  const { data: buildings, error: be } = await bq
  if (be) throw new Error(`Could not read expense buildings: ${be.message}`)

  const rows: ExpenseDataRow[] = []
  for (let offset = 0; ; offset += 1000) {
    let q = supabase.from("visible_property_expenses").select("building, expense_date, source_year, amount, category, profit_group, unit_scope")
    if (filter.building) q = q.eq("building", filter.building)
    if (filter.from)     q = q.gte("expense_date", filter.from)
    if (filter.to)       q = q.lte("expense_date", filter.to)
    const { data, error } = await q.order("id").range(offset, offset + 999)
    if (error) throw new Error(`Could not read expenses: ${error.message}`)
    rows.push(...(data ?? []).map((r: any) => ({ ...r, amount: Number(r.amount) })))
    if (!data || data.length < 1000) break
  }
  return {
    buildings: (buildings ?? []).map((b: any) => ({
      ...b,
      upper_split_pct      : b.upper_split_pct == null ? null : Number(b.upper_split_pct),
      short_term_share_pct : Number(b.short_term_share_pct ?? 100),
      ...(filter.withOwnedUntil ? { owned_until: ownedUntil.get(b.building) ?? null } : {}),
    })),
    rows,
  }
}
