// Run: npx tsx scripts/check-expense-gaps.tsx
//
// The furnishing side-table import (scripts/import-expense-gaps.ts, batch gaps-20261208) and the "Extra expenses" labels:
//   1. only the reviewed lines are taken (4 furnishing tables + the Polonia utilities line), nothing else from the file
//   2. classification: Furnishings & Decor = additional (extra), Polonia = core Utilities with the corrected date;
//      duplex rows shared unless one unit is named; Morrison furnishings at 100% (not the 25% shared-category share)
//   3. duplicates of stored expenses are skipped; keys are stable and prefixed by the batch (safe to run twice, revertable)
//   4. a total that does not match the review blocks the write
//   5. Compare math: extra expenses never change profit; furniture and decor is its own line in the unit detail
//   6. the real Compare client: "Extra expenses" row, the note, the extra-by-category table with "Furniture & decor"
// No network.

import { execSync } from "child_process"
import { existsSync, mkdirSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { summarizeExpenses, type BuildingKind } from "../lib/expenses"
import { buildUnits, comparePeriods, unitMetrics, unitProfit } from "../lib/compare"
import { BATCH, EXPECTED, fixDate, isDuplicate, plan, selectRows, toExpenseRow, type ReviewRow } from "./import-expense-gaps"

const JSDOM_VERSION = "25.0.1"
const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

const KINDS = new Map<string, BuildingKind>([["841 Lawrence", "duplex"], ["1509 Oneida", "duplex"], ["309 Morrison", "single"], ["312 Polonia", "single"], ["2313 Jefferson", "single"]])
const rr = (property: string, year: string, date: string, description: string, amount: number, category: string, cell: string): ReviewRow =>
  ({ property, year, date, description, amount: String(amount), proposed_category: category, source_sheet_cell: cell })

// Fixture review file: the reviewed tables scaled down so they add up to the expected totals, plus lines that must be left out
function fixture(): ReviewRow[] {
  const rows: ReviewRow[] = [
    rr("841 Lawrence", "2025", "2025-01-27", "Menards - Window Treatments (lower)", 333.44, "Furnishings & Decor", "841 Lawrence!J30"),
    rr("841 Lawrence", "2025", "2025-02-03", "Menards - Window Treatments (upper)", 448.09, "Furnishings & Decor", "841 Lawrence!J40"),
    rr("841 Lawrence", "2025", "2024-01-29", "Aamzon - Frosted Window Film", 30.58, "Furnishings & Decor", "841 Lawrence!J35"),
    rr("841 Lawrence", "2025", "2025-01-08", "Wayfair - Couch / Chair", 4436.22 - 333.44 - 448.09 - 30.58, "Furnishings & Decor", "841 Lawrence!J21"),
    rr("1509 Oneida", "2024", "2024-03-01", "Amazon - Beds", 7904.65, "Furnishings & Decor", "1509 Onieda!I17"),
    rr("309 Morrison", "2024", "2024-02-01", "Ashley - Couch", 4075.55, "Furnishings & Decor", "309 Morrison!I20"),
    rr("841 Lawrence", "2024", "2024-12-01", "Amazon - Lamps", 620.76, "Furnishings & Decor", "841 Lawrence - Rental!J10"),
    rr("312 Polonia", "2024", "214-03-08", "Menasha Utilies - Electric", 125, "Utilities", "312 Polonia!D19"),
    // must NOT be imported
    rr("309 Morrison", "2024", "", "Interest Expense (yearly)", 20477.73, "Mortgage Interest (new category)", "309 Morrison!D2"),
    rr("841 Lawrence", "2025", "", "Rent Expense (yearly)", 26803.53, "Rent Expense total", "841 Lawrence!D2"),
    rr("Heron's Nest (12824 W Shore Dr)", "2024", "2024-03-19", "Appleton Furnture - Mattreses", 2637.5, "Furnishings & Decor", "W Shore Dr - Rental!M11"),
    rr("2313 Jefferson", "2026", "", "City of Appleton short-term rental license (2026)", 0, "Licenses & Taxes", "not in the 2026 workbook"),
    rr("1509 Oneida", "2025", "2025-03-01", "Something - Furniture", 99, "Furnishings & Decor", "1509 Onieda!I20"),   // not a reviewed table
  ]
  return rows.map(r => ({ ...r, amount: (Math.round(Number(r.amount) * 100) / 100).toFixed(2) }))
}

function importer() {
  const review = fixture()
  const picked = selectRows(review)
  check("select", "only the 4 furnishing tables and the Polonia line", "841 Lawrence!J30,841 Lawrence!J40,841 Lawrence!J35,841 Lawrence!J21,1509 Onieda!I17,309 Morrison!I20,841 Lawrence - Rental!J10,312 Polonia!D19", picked.map(r => r.source_sheet_cell).join(","))

  const rows = picked.map(r => toExpenseRow(r, KINDS))
  const by = (cell: string) => rows[picked.findIndex(r => r.source_sheet_cell === cell)]
  check("classify", "furnishings: Furnishings & Decor, additional (extra)", "Furnishings & Decor additional", `${by("1509 Onieda!I17").category} ${by("1509 Onieda!I17").profit_group}`)
  check("classify", "Polonia: core Utilities, date 2024-03-08", "Utilities core 2024-03-08", `${by("312 Polonia!D19").category} ${by("312 Polonia!D19").profit_group} ${by("312 Polonia!D19").expense_date}`)
  check("classify", "window treatments (lower) / (upper) go to that unit", "lower upper", `${by("841 Lawrence!J30").unit_scope} ${by("841 Lawrence!J40").unit_scope}`)
  check("classify", "other duplex furnishings shared", "whole whole", `${by("841 Lawrence!J21").unit_scope} ${by("1509 Onieda!I17").unit_scope}`)
  check("classify", "Lawrence 2024 table belongs to building 841 Lawrence", "841 Lawrence 2024", `${by("841 Lawrence - Rental!J10").building} ${by("841 Lawrence - Rental!J10").source_year}`)
  check("classify", "year typo fixed and noted", "2025-01-29 true", `${by("841 Lawrence!J35").expense_date} ${/date corrected from 2024-01-29/.test(by("841 Lawrence!J35").flag ?? "")}`)
  check("classify", "source_row is the sheet row number (the column is an integer)", "30 number", `${by("841 Lawrence!J30").source_row} ${typeof by("841 Lawrence!J30").source_row}`)
  check("dates", "fixDate leaves a correct date alone", "2025-02-03 null", (d => `${d.date} ${d.note}`)(fixDate("2025-02-03", "2025")))

  // Morrison: furnishings are not a shared category, so they count in full
  const morrison = summarizeExpenses([by("309 Morrison!I20")], { building: "309 Morrison", kind: "single", upper_split_pct: null, short_term_share_pct: 25, shared_categories: ["Utilities", "Snow", "Lawn"] }, "2024-01-01", "2024-12-31")
  check("split", "Morrison furnishings counted at 100%, not 25%", "4075.55 4075.55", `${morrison.additional.total} ${morrison.additional.shortTerm}`)
  const lw = summarizeExpenses(rows.filter(r => r.building === "841 Lawrence" && r.source_year === 2025), { building: "841 Lawrence", kind: "duplex", upper_split_pct: 50, short_term_share_pct: 100, shared_categories: ["Utilities", "Snow", "Lawn"] }, "2025-01-01", "2025-12-31")
  const shared = 4436.22 - 333.44 - 448.09
  // Shared rows are split in whole cents, so a unit can be a cent off a plain half; the two always add up to the total.
  check("split", "Lawrence 2025: shared half each (to the cent), plus each unit's own window treatments", "true true true",
    `${Math.abs(lw.additional.upper! - (shared / 2 + 448.09)) <= 0.01} ${Math.abs(lw.additional.lower! - (shared / 2 + 333.44)) <= 0.01} ${(lw.additional.upper! + lw.additional.lower!).toFixed(2) === (4436.22).toFixed(2)}`)

  // Keys and duplicates
  const again = selectRows(fixture()).map(r => toExpenseRow(r, KINDS))
  check("keys", "same line, same key (safe to run twice)", true, again.every((r, i) => r.import_key === rows[i].import_key))
  check("keys", "every key carries the batch id (revertable)", true, rows.every(r => r.import_key.startsWith(`${BATCH}:`)))
  check("keys", "keys are unique", rows.length, new Set(rows.map(r => r.import_key)).size)
  const stored = [{ building: "841 Lawrence", expense_date: "2025-01-08", amount: by("841 Lawrence!J21").amount, description: "Couch / Chair", vendor: "Wayfair", import_key: "old" }]
  check("dupes", "same building, date, amount, description = duplicate", true, !!isDuplicate(by("841 Lawrence!J21"), stored))
  check("dupes", "different amount is not a duplicate", false, !!isDuplicate({ ...by("841 Lawrence!J21"), amount: 1 }, stored))

  const kinds = KINDS
  const p1 = plan(review, kinds, [])
  check("plan", "first run: all 8 new, totals match the review", "8 0 0", `${p1.inserts.length} ${p1.already.length} ${p1.mismatches.length}`)
  const p2 = plan(review, kinds, rows.map(r => ({ building: r.building, expense_date: r.expense_date, amount: r.amount, description: r.description, vendor: r.vendor, import_key: r.import_key })))
  check("plan", "second run: nothing new, nothing counted as a duplicate", "0 8 0", `${p2.inserts.length} ${p2.already.length} ${p2.duplicates.length}`)
  const p3 = plan(review, kinds, stored)
  check("plan", "a stored duplicate is skipped and reported", "7 1", `${p3.inserts.length} ${p3.duplicates.length}`)
  const short = review.filter(r => r.source_sheet_cell !== "309 Morrison!I20")
  check("plan", "a total that does not match blocks the write", true, plan(short, kinds, []).mismatches.some(m => m.startsWith("309 Morrison|2024")))
  check("plan", "expected totals are the reviewed ones", "4436.22 7904.65 4075.55 620.76 125", Object.values(EXPECTED).join(" "))
}

// ── Compare math and page ───────────────────────────────────────────────────
const PROPS = [{ id: "LU", name: "843 Lawrence (Upper)", parent_property_id: null, is_active: true }, { id: "LL", name: "841 Lawrence (Lower)", parent_property_id: null, is_active: true }]
const BUILDINGS = [{ building: "841 Lawrence", kind: "duplex" as const, upper_split_pct: 50, short_term_share_pct: 100, shared_categories: ["Utilities", "Snow", "Lawn"], upper_property_id: "LU", lower_property_id: "LL" }]
const BOOKINGS = [
  { property_id: "LU", arrival: "2025-03-01", departure: "2025-03-11", status: "confirmed", booking_type: "booking", is_block: false, total_amount: 2000, tax_total: 0, host_fees: 0, kept_revenue: null },
  { property_id: "LU", arrival: "2026-03-01", departure: "2026-03-11", status: "confirmed", booking_type: "booking", is_block: false, total_amount: 2200, tax_total: 0, host_fees: 0, kept_revenue: null },
]
const exp = (date: string, amount: number, category: string, group: "core" | "additional", scope = "whole") =>
  ({ building: "841 Lawrence", expense_date: date, source_year: Number(date.slice(0, 4)), amount, category, profit_group: group, unit_scope: scope })
const BASE = [exp("2025-02-01", 300, "Cleaning", "core"), exp("2026-02-01", 400, "Cleaning", "core"), exp("2026-02-01", 100, "Repairs & Maintenance", "additional")]
const GAPS = [exp("2025-01-08", 1000, "Furnishings & Decor", "additional"), exp("2025-02-03", 448.09, "Furnishings & Decor", "additional", "upper")]

function math() {
  const units = buildUnits(PROPS, BUILDINGS as any, BOOKINGS as any)
  const upper = units.find(u => u.id === "LU")!
  const cmp = comparePeriods("year", { year: 2026, compareYear: 2025 }, "2026-12-31")
  const before = unitMetrics(upper, BOOKINGS as any, BASE as any, BUILDINGS[0] as any, cmp.previous, "year")
  const after  = unitMetrics(upper, BOOKINGS as any, [...BASE, ...GAPS] as any, BUILDINGS[0] as any, cmp.previous, "year")
  check("math", "extra expenses rise by half the shared + all of the upper's own", (500 + 448.09).toFixed(2), (after.additionalExpenses - before.additionalExpenses).toFixed(2))
  check("math", "core and profit unchanged", "true true", `${after.coreExpenses === before.coreExpenses} ${unitProfit(after, true, false) === unitProfit(before, true, false)}`)
  check("math", "furniture and decor is its own line", "Furnishings & Decor 948.09", after.extraByCategory.map(c => `${c.category} ${c.amount.toFixed(2)}`).join(", "))
}

async function page() {
  const dir = join(tmpdir(), `fcch-jsdom-${JSDOM_VERSION}`)
  if (!existsSync(join(dir, "node_modules/jsdom/package.json"))) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" jsdom@${JSDOM_VERSION}`, { stdio: "inherit" })
  }
  const { JSDOM } = createRequire(join(dir, "node_modules", "_.js"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true })
  const g: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  }
  for (const [k, v] of Object.entries(g)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  const warn = console.warn; console.warn = () => {}
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { CompareClient } = await import("../components/compare/compare-client")
  const host = document.createElement("div"); document.body.appendChild(host)
  const root = createRoot(host)
  await React.act(async () => { root.render(React.createElement(CompareClient as any, { bookings: BOOKINGS, properties: PROPS, buildings: BUILDINGS, expenses: [...BASE, ...GAPS], today: "2026-12-31" })) })
  const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
  const body = () => text(document.body)
  check("page", "row labelled Extra expenses", true, !!document.querySelector('tr[data-metric="additionalExpenses"]') && text(document.querySelector('tr[data-metric="additionalExpenses"]')?.children[0] ?? null) === "Extra expenses")
  check("page", "no 'Additional expenses' left", false, /additional expenses/i.test(body()))
  check("page", "note: extra expenses are never in profit", true, /extra expenses \(furniture and decor, repairs and other one-offs\) and kept revenue are never in profit/.test(body()))
  const row = document.querySelector('tr[data-unit="Lawrence Upper"]') as HTMLElement | null
  await React.act(async () => { row?.click() })
  const extra = document.querySelector("[data-testid=extra-categories]")
  check("page", "unit detail: extra expenses by category table", true, !!extra)
  const furn = extra?.querySelector('tr[data-category="Furnishings & Decor"]')
  check("page", "Furniture & decor line: 2026 $0, 2025 $948 (whole dollars on the page)", "Furniture & decor | $0 | $948", [...(furn?.children ?? [])].slice(0, 3).map(c => text(c)).join(" | "))
  check("page", "core table still there", true, !!document.querySelector("[data-testid=core-categories]"))
  await React.act(async () => root.unmount())
  console.warn = warn
}

async function main() {
  importer()
  math()
  await page()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-expense-gaps: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
