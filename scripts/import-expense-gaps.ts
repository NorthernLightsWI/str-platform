// Import the expense lines the first import missed (batch gaps-20261208), from the reviewed
// imports/expenses_gaps_review.csv (built from the tax workbooks):
//   - the "Furnishing Expenses" side tables: 841 Lawrence 2025, 1509 Oneida 2024, 309 Morrison 2024, 841 Lawrence 2024
//     -> Furnishings & Decor, additional (extra: never in profit)
//   - 312 Polonia 2024 row 19, Menasha Utilities $125, skipped because of the date typo "3/8/214" -> 2024-03-08, core Utilities
// Nothing else from the review file (no yearly interest / insurance / tax, no Rent Expense totals, no remodel sheet,
// no Heron's Nest, no 2026 licenses).
//
//   Dry run (default, writes nothing):  npx tsx scripts/import-expense-gaps.ts
//   Write:                              npx tsx scripts/import-expense-gaps.ts --apply
//   Revert the batch (prints the SQL):  npx tsx scripts/import-expense-gaps.ts --revert-sql
//
// Safe to run twice: every row's import_key starts with "gaps-20261208:" and is a hash of its source line, and inserts
// ignore keys that exist. A line that matches an expense already stored (same building, date, amount, description)
// is skipped and listed. --apply refuses to write unless the totals match the reviewed ones (minus skipped lines).

import { createHash } from "crypto"
import { existsSync, readFileSync } from "fs"
import { join } from "path"
import { detectUnitScope, summarizeExpenses, type BuildingKind, type ExpenseRow } from "../lib/expenses"
import { parseCsv } from "./import-expenses"

const ROOT  = join(__dirname, "..")
const FILE  = join(ROOT, "imports/expenses_gaps_review.csv")
export const BATCH = "gaps-20261208"

// The reviewed totals per source table (sheet + year).
export const EXPECTED: Record<string, number> = {
  "841 Lawrence|2025"         : 4436.22,
  "1509 Onieda|2024"          : 7904.65,
  "309 Morrison|2024"         : 4075.55,
  "841 Lawrence - Rental|2024": 620.76,
  "312 Polonia|2024"          : 125.00,
}

export type ReviewRow = { property: string; year: string; date: string; description: string; amount: string; proposed_category: string; source_sheet_cell: string }
export type Existing  = { building: string; expense_date: string; amount: number; description: string | null; vendor: string | null; import_key: string | null }

const sheetOf = (r: ReviewRow) => r.source_sheet_cell.split("!")[0]
const cellOf  = (r: ReviewRow) => r.source_sheet_cell.split("!")[1] ?? ""
const norm    = (s: string | null | undefined) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")

/** The lines this batch takes from the review file, and nothing else. */
export function selectRows(rows: ReviewRow[]): ReviewRow[] {
  return rows.filter(r => {
    const key = `${sheetOf(r)}|${r.year}`
    if (r.source_sheet_cell === "312 Polonia!D19" && r.year === "2024") return true
    return r.proposed_category === "Furnishings & Decor" && key in EXPECTED && key !== "312 Polonia|2024"
  })
}

/** Date to store: a year typo (a date in another year, or a 3-digit year) gets the sheet's year; the original is noted. */
export function fixDate(date: string, year: string): { date: string; note: string | null } {
  const m = date.match(/^(\d{1,4})-(\d{2})-(\d{2})$/)
  if (!m) throw new Error(`unreadable date ${date}`)
  if (m[1] === year) return { date, note: null }
  const fixed = `${year}-${m[2]}-${m[3]}`
  return { date: fixed, note: `date corrected from ${date} to ${fixed} (year typo in the ${year} sheet)` }
}

export function toExpenseRow(r: ReviewRow, kinds: Map<string, BuildingKind>): ExpenseRow {
  const building = r.property
  const kind = kinds.get(building)
  if (!kind) throw new Error(`unknown building ${building}`)
  const [vendor, ...rest] = r.description.split(" - ")
  const description = rest.join(" - ") || null
  const { date, note } = fixDate(r.date, r.year)
  const isPolonia = r.source_sheet_cell === "312 Polonia!D19"
  const furnishing = !isPolonia
  const keyParts = [r.year, sheetOf(r), cellOf(r), r.date, Number(r.amount).toFixed(2), r.description]
  return {
    building, expense_date: date, vendor: vendor || null, description,
    amount: Math.round(Number(r.amount) * 100) / 100,
    category: furnishing ? "Furnishings & Decor" : "Utilities",
    profit_group: furnishing ? "additional" : "core",
    unit_scope: detectUnitScope(description, kind),
    source_year: Number(r.year), source_tab: sheetOf(r), source_row: Number(cellOf(r).replace(/^[A-Z]+/, "")),
    flag: [`batch ${BATCH}: ${furnishing ? "furnishing side table, missed by the first import" : "skipped by the first import because of a date typo"} (cell ${cellOf(r)})`, note].filter(Boolean).join("; "),
    import_key: `${BATCH}:${createHash("sha256").update(keyParts.join("|")).digest("hex")}`,
  } as ExpenseRow
}

/** Same building, date, amount and description (vendor + description, letters and digits only) as a stored expense. */
export function isDuplicate(row: ExpenseRow, existing: Existing[]): Existing | undefined {
  const want = norm(`${row.vendor ?? ""}${row.description ?? ""}`)
  return existing.find(e => e.building === row.building && e.expense_date === row.expense_date && Math.abs(Number(e.amount) - row.amount) < 0.005
    && (norm(`${e.vendor ?? ""}${e.description ?? ""}`) === want || norm(e.description) === norm(row.description)) && e.import_key !== row.import_key)
}

export function plan(review: ReviewRow[], kinds: Map<string, BuildingKind>, existing: Existing[]) {
  const picked = selectRows(review).map(r => ({ src: r, row: toExpenseRow(r, kinds) }))
  const keys = new Set(existing.map(e => e.import_key))
  const duplicates = picked.filter(p => isDuplicate(p.row, existing)).map(p => ({ ...p, match: isDuplicate(p.row, existing)! }))
  const already = picked.filter(p => keys.has(p.row.import_key))
  const inserts = picked.filter(p => !keys.has(p.row.import_key) && !isDuplicate(p.row, existing)).map(p => p.row)
  // Totals by source table: everything picked, and what is expected after the skipped duplicates
  const totals = new Map<string, { rows: number; total: number; expected: number; dupes: number }>()
  for (const k of Object.keys(EXPECTED)) totals.set(k, { rows: 0, total: 0, expected: EXPECTED[k], dupes: 0 })
  for (const p of picked) { const t = totals.get(`${p.row.source_tab}|${p.row.source_year}`)!; t.rows++; t.total = Math.round((t.total + p.row.amount) * 100) / 100 }
  for (const d of duplicates) { const t = totals.get(`${d.row.source_tab}|${d.row.source_year}`)!; t.dupes = Math.round((t.dupes + d.row.amount) * 100) / 100 }
  const mismatches = [...totals].filter(([, t]) => Math.abs(t.total - t.expected) > 0.005).map(([k, t]) => `${k}: found ${t.total}, expected ${t.expected}`)
  return { picked, duplicates, already, inserts, totals, mismatches }
}

// ── CLI ─────────────────────────────────────────────────────────────────────
const usd = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })

async function main() {
  const { execSync } = await import("child_process")
  const { mkdtempSync, writeFileSync } = await import("fs")
  const { tmpdir } = await import("os")
  const apply = process.argv.includes("--apply")
  if (process.argv.includes("--revert-sql")) { console.log(`DELETE FROM public.property_expenses WHERE import_key LIKE '${BATCH}:%';`); return }
  console.log(`Expense gaps import (${BATCH}): ${apply ? "APPLY" : "DRY RUN (writes nothing)"}`)
  if (!existsSync(FILE)) throw new Error(`not found: ${FILE}`)
  const [head, ...lines] = parseCsv(readFileSync(FILE, "utf8")).filter(r => r.length > 1)
  const review = lines.map(l => Object.fromEntries(head.map((h, i) => [h, l[i] ?? ""]))) as unknown as ReviewRow[]

  const ref = readFileSync(join(ROOT, "supabase/.temp/project-ref"), "utf8").trim()
  const readOnly = (sql: string): any[] => {
    const dir = mkdtempSync(join(tmpdir(), "gaps-")); writeFileSync(join(dir, "q.sql"), sql)
    const out = execSync(`npx --yes supabase@3.4.0 db query --read-only --remote=${ref} --file "${join(dir, "q.sql")}"`, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64e6 }).toString()
    return JSON.parse(out.slice(out.indexOf("{"))).rows
  }
  const buildings = readOnly("SELECT building, kind, upper_split_pct::float AS upper_split_pct, short_term_share_pct::float AS short_term_share_pct, shared_categories FROM public.expense_buildings")
  const kinds = new Map(buildings.map((b: any) => [b.building, b.kind as BuildingKind]))
  const existing = readOnly("SELECT building, expense_date::text, amount::float8 AS amount, description, vendor, import_key FROM public.property_expenses") as Existing[]

  const p = plan(review, kinds, existing)
  console.log(`\nSelected ${p.picked.length} lines; ${p.inserts.length} new, ${p.already.length} already in this batch, ${p.duplicates.length} duplicates of stored expenses`)
  console.log("\nBy source table (sheet, year):")
  for (const [k, t] of p.totals) console.log(`  ${k.padEnd(28)} rows ${String(t.rows).padStart(3)}  total ${usd(t.total).padStart(9)}  expected ${usd(t.expected).padStart(9)}  duplicates ${usd(t.dupes)}  ${Math.abs(t.total - t.expected) < 0.005 ? "OK" : "MISMATCH"}`)
  console.log("\nWhat would be stored, by building and year (split as the Compare page applies it):")
  const by = new Map<string, ExpenseRow[]>()
  for (const r of p.inserts) by.set(`${r.building}|${r.source_year}`, [...(by.get(`${r.building}|${r.source_year}`) ?? []), r])
  for (const [k, list] of [...by].sort()) {
    const [b, y] = k.split("|"), info = buildings.find((x: any) => x.building === b)
    const s = summarizeExpenses(list, info, `${y}-01-01`, `${y}-12-31`)
    const part = (g: typeof s.core) => s.kind === "duplex" ? ` (Upper ${usd(g.upper!)} / Lower ${usd(g.lower!)})` : ` (short-term counted ${usd(g.shortTerm)})`
    console.log(`  ${b.padEnd(15)} ${y}  rows ${String(list.length).padStart(3)}  core ${usd(s.core.total)}${s.core.total ? part(s.core) : ""}  extra ${usd(s.additional.total)}${s.additional.total ? part(s.additional) : ""}`)
  }
  const oneUnit = p.inserts.filter(r => r.unit_scope !== "whole")
  console.log(`\nOne unit only (${oneUnit.length}):`); for (const r of oneUnit) console.log(`  ${r.unit_scope.toUpperCase()} ${r.building} ${r.source_year} ${r.flag?.match(/cell ([A-Z]+[0-9]+)/)?.[1]} | ${r.vendor} - ${r.description} | ${usd(r.amount)}`)
  const fixed = p.inserts.filter(r => /date corrected/.test(r.flag ?? ""))
  console.log(`\nDates corrected (${fixed.length}):`); for (const r of fixed) console.log(`  ${r.building} ${r.source_year} ${r.flag?.match(/cell ([A-Z]+[0-9]+)/)?.[1]} | ${r.expense_date} | ${r.flag?.split("; ")[1]}`)
  console.log(`\nSkipped as duplicates (${p.duplicates.length}):`); for (const d of p.duplicates) console.log(`  ${d.row.building} ${d.row.expense_date} ${d.row.vendor} - ${d.row.description} ${usd(d.row.amount)} = stored ${d.match.vendor} - ${d.match.description}`)

  if (p.mismatches.length) { console.log(`\nTotals do not match the review: ${p.mismatches.join("; ")}. Nothing written.`); process.exit(1) }
  if (!apply) { console.log("\nDry run: nothing was written. Run with --apply to insert."); return }

  try { process.loadEnvFile(join(ROOT, ".env.local")) } catch { /* environment as is */ }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed for --apply")
  if (!url.includes(`${ref}.supabase.co`)) throw new Error("The Supabase URL in the environment is not the project that was read")
  const { createClient } = await import("@supabase/supabase-js")
  const db = createClient(url, key, { auth: { persistSession: false } })
  const { error } = await db.from("property_expenses").upsert(p.inserts, { onConflict: "import_key", ignoreDuplicates: true })
  if (error) throw new Error(`Insert failed: ${error.message}`)
  console.log(`\nInserted ${p.inserts.length} rows (batch ${BATCH}). Nothing was updated or deleted.`)
}

if (require.main === module) main().catch(e => { console.error(`FAILED: ${(e as Error).message}`); process.exit(1) })
