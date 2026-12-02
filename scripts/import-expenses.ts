// Import building expenses from the spreadsheet export.
//
//   Dry run (default, writes nothing):  npx tsx scripts/import-expenses.ts
//   Write:                              npx tsx scripts/import-expenses.ts --apply
//
// Options: --file=<csv> (default imports/expenses_final_proposal.csv, which is git-ignored)
//          --project-ref=<ref> (default supabase/.temp/project-ref)
//
// Rules (lib/expenses.ts, shared with the totals helper and the tests):
//   - Rows with anything in the flag column are SKIPPED and listed, for a person to decide.
//   - A duplex row whose description names one unit ("(upper)", "- Lower", "Upper Cleaning") is that unit's;
//     everything else is shared and split later by the building's Upper percentage.
//   - Each row gets an import_key (hash of year, tab, row, date, amount, description). --apply inserts only
//     keys we do not have yet, so re-running never duplicates and never changes or deletes an existing row.
// The dry run reads the database only through the Supabase CLI's --read-only connection.
// Requires migration 20261204000001_property_expenses.sql for --apply.

import { execSync } from "child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { mapExpenseCsvRow, summarizeExpenses, type BuildingKind, type DateCorrection, type ExpenseCsvRow, type ExpenseRow } from "../lib/expenses"

const ROOT      = join(__dirname, "..")
const MIGRATION = "20261204000001_property_expenses.sql"
const APPLY     = process.argv.includes("--apply")
const FILE      = process.argv.find(a => a.startsWith("--file="))?.slice(7) ?? join(ROOT, "imports/expenses_final_proposal.csv")
const COLUMNS   = ["file_year", "property", "date", "vendor", "description", "amount", "final_category", "profit_group", "source_tab", "source_row", "flag"]

// Same as the migration's seed; used only while the migration is not applied.
type BuildingInfo = { kind: BuildingKind; upper_split_pct: number | null; short_term_share_pct: number; shared_categories?: string[] }
export const PROPOSED_BUILDINGS: Record<string, BuildingInfo> = {
  "312 Polonia"    : { kind: "single", upper_split_pct: null, short_term_share_pct: 100 },
  "2313 Jefferson" : { kind: "single", upper_split_pct: null, short_term_share_pct: 100 },
  "309 Morrison"   : { kind: "single", upper_split_pct: null, short_term_share_pct: 25 },
  "1509 Oneida"    : { kind: "duplex", upper_split_pct: 50,   short_term_share_pct: 100 },
  "841 Lawrence"   : { kind: "duplex", upper_split_pct: 50,   short_term_share_pct: 100 },
}

// Reviewed year typos (approved 2026-12-02). Each matches one exact spreadsheet line; the original date is kept
// in the stored row's flag note. These were the only rows whose date year differs from the spreadsheet year.
export const DATE_CORRECTIONS: DateCorrection[] = [
  { file_year: "2026", source_tab: "312 Polonia",  source_row: "27", amount: "303.25", from: "2025-05-13", to: "2026-05-13" },
  { file_year: "2026", source_tab: "1509 Onieda",  source_row: "17", amount: "966.61", from: "2025-01-30", to: "2026-01-30" },
  { file_year: "2026", source_tab: "841 Lawrence", source_row: "37", amount: "155",    from: "2029-04-28", to: "2026-04-28" },
]

// ── CSV (RFC 4180: quoted fields, doubled quotes, CRLF) ─────────────────────
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], field = "", quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ",") { row.push(field); field = "" }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++
      row.push(field); rows.push(row); row = []; field = ""
    } else field += c
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row) }
  return rows.filter(r => r.some(f => f.trim() !== ""))
}

export function readExpenseCsv(text: string): ExpenseCsvRow[] {
  const [header, ...rows] = parseCsv(text.replace(/^﻿/, ""))
  const missing = COLUMNS.filter(c => !header?.includes(c))
  if (missing.length) throw new Error(`CSV is missing columns: ${missing.join(", ")}`)
  return rows.map(r => Object.fromEntries(COLUMNS.map(c => [c, r[header.indexOf(c)] ?? ""])) as ExpenseCsvRow)
}

// ── Read-only database access ───────────────────────────────────────────────
function projectRef(): string {
  const flag = process.argv.find(a => a.startsWith("--project-ref="))?.split("=")[1]
  const file = join(ROOT, "supabase/.temp/project-ref")
  const ref  = flag ?? (existsSync(file) ? readFileSync(file, "utf8").trim() : "")
  if (!/^[a-z0-9]{20}$/.test(ref)) throw new Error("No Supabase project ref: link the CLI or pass --project-ref=<ref>")
  return ref
}

function readOnly(ref: string, sql: string): any[] {
  const dir = mkdtempSync(join(tmpdir(), "expenses-q-"))
  try {
    writeFileSync(join(dir, "q.sql"), sql)
    // ref is checked to be [a-z0-9]{20} and the file path is ours, so the quoted command is safe.
    const text = execSync(`npx --yes supabase@3.4.0 db query --read-only --remote=${ref} --file "${join(dir, "q.sql")}"`,
      { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).toString()
    return JSON.parse(text.slice(text.indexOf("{"))).rows ?? []
  } catch {
    throw new Error("Read-only database query failed (is the Supabase CLI logged in and linked?)")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── Report helpers ──────────────────────────────────────────────────────────
const usd  = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const line = (r: ExpenseCsvRow | ExpenseRow) => "expense_date" in r
  ? `${r.source_year} ${r.source_tab} row ${r.source_row} | ${r.expense_date} | ${r.vendor ?? ""} | ${r.description ?? ""} | ${usd(r.amount)}`
  : `${r.file_year} ${r.source_tab} row ${r.source_row} | ${r.date} | ${r.vendor} | ${r.description} | ${usd(Number(r.amount))}`

async function main() {
  console.log(`Expenses import: ${APPLY ? "APPLY (inserts new rows only)" : "DRY RUN (writes nothing)"}`)
  if (!existsSync(FILE)) throw new Error(`CSV not found: ${FILE}`)
  const csv = readExpenseCsv(readFileSync(FILE, "utf8"))

  // Buildings and existing keys: from the database when the migration is applied, else the proposal.
  const ref       = projectRef()
  const hasTables = readOnly(ref, "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('property_expenses', 'expense_buildings')")[0]?.n === 2
  if (APPLY && !hasTables) throw new Error(`Apply migration ${MIGRATION} before running with --apply`)
  const buildings: Record<string, BuildingInfo> = hasTables
    ? Object.fromEntries(readOnly(ref, "SELECT building, kind, upper_split_pct::float AS upper_split_pct, short_term_share_pct::float AS short_term_share_pct, shared_categories FROM public.expense_buildings").map(b => [b.building, b]))
    : PROPOSED_BUILDINGS
  if (!hasTables) console.log(`Note: migration ${MIGRATION} is not applied; using the proposed building mapping and treating every row as new.`)
  const existing = new Set<string>(hasTables ? readOnly(ref, "SELECT import_key FROM public.property_expenses WHERE import_key IS NOT NULL").map(r => r.import_key) : [])

  const kinds    = new Map(Object.entries(buildings).map(([k, v]) => [k, v.kind as BuildingKind]))
  const rows     : ExpenseRow[] = []
  const skipped  : { csv: ExpenseCsvRow; skip: string; reason: string }[] = []
  const usedFixes = new Set<DateCorrection>()
  for (const r of csv) {
    const m = mapExpenseCsvRow(r, kinds, DATE_CORRECTIONS)
    if ("row" in m) { rows.push(m.row); if (m.corrected) usedFixes.add(m.corrected) }
    else skipped.push({ csv: r, skip: m.skip, reason: m.reason })
  }
  const unusedFixes = DATE_CORRECTIONS.filter(c => !usedFixes.has(c))
  if (unusedFixes.length) throw new Error(`Date corrections that match no CSV line (the CSV changed?): ${unusedFixes.map(c => `${c.source_tab} row ${c.source_row}`).join(", ")}`)
  const oddYears = rows.filter(r => r.expense_date.slice(0, 4) !== String(r.source_year))

  const seen = new Set<string>(), dupes: ExpenseRow[] = []
  const unique = rows.filter(r => (seen.has(r.import_key) ? (dupes.push(r), false) : (seen.add(r.import_key), true)))
  const inserts = unique.filter(r => !existing.has(r.import_key))

  console.log(`CSV: ${csv.length} rows -> ${rows.length} importable, ${skipped.length} skipped; ${inserts.length} new, ${unique.length - inserts.length} already imported`)

  // Totals per building, per file year, per group (what would be stored after this run)
  console.log("\nTotals by building, file year and group (rows to insert):")
  const byBYear = new Map<string, ExpenseRow[]>()
  for (const r of inserts) { const k = `${r.building}|${r.source_year}`; byBYear.set(k, [...(byBYear.get(k) ?? []), r]) }
  for (const [k, list] of [...byBYear.entries()].sort()) {
    const [b, y] = k.split("|")
    const s = summarizeExpenses(list, { building: b, ...buildings[b] }, `${y}-01-01`, `${y}-12-31`)
    const split = (g: typeof s.core) => s.kind === "duplex" ? ` (Upper ${usd(g.upper!)} / Lower ${usd(g.lower!)})` : ""
    const st    = (g: typeof s.core) => s.shortTermLabel ? ` [${s.shortTermLabel} ${s.shortTermSharePct}%: ${usd(g.shortTerm)}]` : ""
    console.log(`  ${b.padEnd(15)} ${y}  rows ${String(list.length).padStart(3)}  core ${usd(s.core.total).padStart(10)}${split(s.core)}${st(s.core)}  additional ${usd(s.additional.total).padStart(9)}${split(s.additional)}${st(s.additional)}`)
  }

  console.log(`\nDate corrections applied (${usedFixes.size}):`)
  for (const r of rows.filter(x => x.flag?.startsWith("Date corrected"))) console.log(`  ${line(r)} | ${r.flag}`)
  if (oddYears.length) { console.log(`\nStill a date year different from the spreadsheet year (${oddYears.length}):`); for (const r of oddYears) console.log(`  ${line(r)}`) }

  console.log(`\nSkipped (${skipped.length}):`)
  for (const s of skipped) console.log(`  [${s.skip}] ${line(s.csv)} | ${s.reason}`)
  if (dupes.length) { console.log(`\nSame import key twice in the CSV (kept once): ${dupes.length}`); for (const d of dupes) console.log(`  ${line(d)}`) }

  const unitRows = inserts.filter(r => r.unit_scope !== "whole")
  console.log(`\nAssigned to one unit (${unitRows.length}):`)
  for (const r of unitRows) console.log(`  ${r.unit_scope.toUpperCase().padEnd(5)} ${r.building} | ${line(r)}`)
  const both = inserts.filter(r => /\bupper\b/i.test(r.description ?? "") && /\blower\b/i.test(r.description ?? ""))
  if (both.length) { console.log(`\nNames both units, kept shared (${both.length}):`); for (const r of both) console.log(`  ${line(r)}`) }

  if (!APPLY) { console.log("\nDry run: nothing was written. Run with --apply to insert."); return }

  // ── Writes (only with --apply) ──
  try { process.loadEnvFile(join(ROOT, ".env.local")) } catch { /* use the environment as is */ }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed for --apply")
  if (!url.includes(`${ref}.supabase.co`)) throw new Error("The Supabase URL in the environment is not the project that was read")
  const { createClient } = await import("@supabase/supabase-js")
  const db = createClient(url, key, { auth: { persistSession: false } })

  let written = 0
  for (let i = 0; i < inserts.length; i += 200) {
    // ignoreDuplicates: a key that appeared since the read is left exactly as it is (never updated).
    const { error } = await db.from("property_expenses").upsert(inserts.slice(i, i + 200), { onConflict: "import_key", ignoreDuplicates: true })
    if (error) throw new Error(`Insert failed after ${written} rows: ${error.message}`)
    written += Math.min(200, inserts.length - i)
  }
  console.log(`\nInserted up to ${written} new rows. Nothing was updated or deleted.`)
}

if (require.main === module) main().catch(e => { console.error(`FAILED: ${(e as Error).message}`); process.exit(1) })
