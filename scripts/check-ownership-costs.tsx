// Run: npx tsx scripts/check-ownership-costs.tsx
//
// Ownership costs (migration 20261208000002, lib/ownership.ts, Compare and Settings):
//   1. proration: full year = 12 months and the whole year; Jan 1 - Dec 7 = 11 + 7/31 months and 341/365 days
//      (342/366 in a leap year); a month view
//   2. splits: duplex Upper/Lower by the building's split; a single building at its short-term share (Morrison 25%)
//   3. escrow, 0 versus not entered, missing parts, profit after ownership costs, the incomplete portfolio total
//   4. no double counting: "Property Tax" expense rows are left out of Compare expense totals
//   5. the migration on throwaway Postgres (PGlite): pre-fill values, mortgage left empty, the two Morrison 2024 tax
//      rows re-labelled and nothing else, admin-only access, safe to apply twice
//   6. the real Compare client (jsdom): Operating profit, Ownership costs, Profit after ownership costs, "not entered",
//      "incomplete", the unit detail breakdown, the Morrison share note, the Show inactive units switch
//   7. the Settings Ownership costs tab: missing values, pre-filled source, the share setting
// No network.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { ownedUntilOf, ownershipForUnit, periodShare, portfolioOwnership, profitAfterOwnership, unitOwnershipShare, type OwnershipCostRow } from "../lib/ownership"
import { buildUnits, comparePeriods, unitMetrics } from "../lib/compare"

const ROOT = join(__dirname, "..")
const MIGS = join(ROOT, "supabase/migrations")
const NEW  = "20261208000002_ownership_costs.sql"
const OWNED = "20261215000002_ownership_owned_until.sql"
// The statement the owner runs by hand for Polonia (checked against the migrated schema below)
const POLONIA_SQL = "UPDATE expense_buildings SET owned_until = '2026-11-30', updated_at = now() WHERE building = '312 Polonia';"
const JSDOM_VERSION = "25.0.1"
const PGLITE = "0.3.14"

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}
const r2 = (n: number) => Math.round(n * 100) / 100

const LAW = { building: "841 Lawrence", kind: "duplex" as const, upper_split_pct: 50, short_term_share_pct: 100 }
const MOR = { building: "309 Morrison", kind: "single" as const, upper_split_pct: null, short_term_share_pct: 25 }
const JEF = { building: "2313 Jefferson", kind: "single" as const, upper_split_pct: null, short_term_share_pct: 100 }
const row = (building: string, year: number, m: number | null, ins: number | null, tax: number | null, escrow = false): OwnershipCostRow =>
  ({ building, year, monthly_mortgage: m, mortgage_includes_escrow: escrow, annual_insurance: ins, annual_property_tax: tax })

// ── 1-3. The math ───────────────────────────────────────────────────────────
function math() {
  const full = periodShare({ start: "2025-01-01", end: "2025-12-31" })
  check("prorate", "full year: 12 months, whole year", "12 1 365", `${full.months} ${full.yearFraction} ${full.days}`)
  const ytd = periodShare({ start: "2026-01-01", end: "2026-12-07" })
  check("prorate", "Jan 1 - Dec 7: 11 + 7/31 months, 341/365 days", `${(11 + 7 / 31).toFixed(6)} ${(341 / 365).toFixed(6)}`, `${ytd.months.toFixed(6)} ${ytd.yearFraction.toFixed(6)}`)
  const leap = periodShare({ start: "2024-01-01", end: "2024-12-07" })
  check("prorate", "leap year Jan 1 - Dec 7: 342/366 days", (342 / 366).toFixed(6), leap.yearFraction.toFixed(6))
  const month = periodShare({ start: "2026-12-01", end: "2026-12-07" })
  check("prorate", "month view Dec 1-7: 7/31 of a month, 7/365 of a year", `${(7 / 31).toFixed(6)} ${(7 / 365).toFixed(6)}`, `${month.months.toFixed(6)} ${month.yearFraction.toFixed(6)}`)
  check("prorate", "a period across years is refused", true, (() => { try { periodShare({ start: "2025-12-01", end: "2026-01-31" }); return false } catch { return true } })())

  const law = row("841 Lawrence", 2026, 2000, 962.04, 2867.35)
  const up = ownershipForUnit(law, LAW, "upper", { start: "2026-01-01", end: "2026-12-07" })
  const lo = ownershipForUnit(law, LAW, "lower", { start: "2026-01-01", end: "2026-12-07" })
  check("split", "duplex Upper: half, prorated", `${r2(2000 * (11 + 7 / 31) * 0.5)} ${r2(962.04 * 341 / 365 * 0.5)} ${r2(2867.35 * 341 / 365 * 0.5)}`, `${up.mortgage} ${up.insurance} ${up.tax}`)
  // Each unit's parts are rounded to the cent, so the two units can differ from the building by a cent or two.
  check("split", "duplex Upper + Lower = the whole building (to the cent)", true, Math.abs(r2(up.total! + lo.total!) - (2000 * (11 + 7 / 31) + (962.04 + 2867.35) * 341 / 365)) <= 0.02)
  const fullUp = ownershipForUnit(law, LAW, "upper", { start: "2026-01-01", end: "2026-12-31" })
  check("split", "full year: full amounts", `${2000 * 12 / 2} ${r2(962.04 / 2)} ${r2(2867.35 / 2)}`, `${fullUp.mortgage} ${fullUp.insurance} ${fullUp.tax}`)
  const mor = ownershipForUnit(row("309 Morrison", 2025, 3000, 1650, 3717.83), MOR, "whole", { start: "2025-01-01", end: "2025-12-31" })
  check("split", "Morrison at its 25% short-term share", `0.25 9000 412.5 929.46 ${r2(9000 + 412.5 + 929.46)}`, `${mor.share} ${mor.mortgage} ${mor.insurance} ${mor.tax} ${mor.total}`)
  check("split", "a different Morrison share is followed", 0.4, unitOwnershipShare({ ...MOR, short_term_share_pct: 40 }, "whole"))
  check("split", "a 100% single building counts in full", 1, unitOwnershipShare(JEF, "whole"))

  const esc = ownershipForUnit(row("2313 Jefferson", 2025, 1500, null, null, true), JEF, "whole", { start: "2025-01-01", end: "2025-12-31" })
  check("missing", "escrow: insurance and tax inside the mortgage, not added", "18000 0 0 18000 ", `${esc.mortgage} ${esc.insurance} ${esc.tax} ${esc.total} ${esc.missing.join()}`)
  const noMort = ownershipForUnit(row("2313 Jefferson", 2025, null, 612.96, 1692.16), JEF, "whole", { start: "2025-01-01", end: "2025-12-31" })
  check("missing", "mortgage not entered: no total, listed as missing", "null mortgage 612.96", `${noMort.total} ${noMort.missing.join()} ${noMort.insurance}`)
  const zero = ownershipForUnit(row("2313 Jefferson", 2025, 0, 612.96, 1692.16), JEF, "whole", { start: "2025-01-01", end: "2025-12-31" })
  check("missing", "0 = no mortgage (entered), so a total", "2305.12", zero.total)
  const none = ownershipForUnit(undefined, JEF, "whole", { start: "2025-01-01", end: "2025-12-31" })
  check("missing", "nothing entered for the year: all three missing", "mortgage,insurance,property tax", none.missing.join())
  check("profit", "profit after ownership = operating - ownership", "7694.88", profitAfterOwnership(10000, zero.total))
  check("profit", "missing ownership: no profit after ownership", null, profitAfterOwnership(10000, null))
  check("profit", "no operating profit: none after ownership", null, profitAfterOwnership(null, 100))
  const port = portfolioOwnership([zero, noMort, esc])
  check("portfolio", "one unit missing: incomplete, sum of the others kept separately", "false 1 20305.12", `${port.complete} ${port.missingUnits} ${port.total}`)
  check("portfolio", "all entered: complete", "true 20305.12", (p => `${p.complete} ${p.total}`)(portfolioOwnership([zero, esc])))
}

// ── 8. Owned until (sale date) ──────────────────────────────────────────────
function ownedUntil() {
  // Polonia-like: single building at 25%, mortgage 800/month, insurance 741.42 and tax 1651.31 a year
  const POL = { building: "312 Polonia", kind: "single" as const, upper_split_pct: null, short_term_share_pct: 25 }
  const SOLD = { ...POL, owned_until: "2026-11-30" }
  const r26 = row("312 Polonia", 2026, 800, 741.42, 1651.31)
  const r25 = row("312 Polonia", 2025, 800, 741.42, 1651.31)
  const YTD = { start: "2026-01-01", end: "2026-12-15" }
  const parts = (o: ReturnType<typeof ownershipForUnit>) => `${o.mortgage} ${o.insurance} ${o.tax} ${o.total}`

  // Empty date: identical to before (no field, null, "", and an invalid value)
  const base = ownershipForUnit(r26, POL, "whole", YTD)
  for (const [name, b] of [["null", { ...POL, owned_until: null }], ["empty string", { ...POL, owned_until: "" }], ["not a date", { ...POL, owned_until: "soon" }]] as const)
    check("owned until", `${name}: same as no date`, parts(base), parts(ownershipForUnit(r26, b as any, "whole", YTD)))
  check("owned until", "no date: YTD Dec 15 = 11 + 15/31 months, 349/365 days", `${r2(800 * (11 + 15 / 31) * 0.25)} ${r2(741.42 * 349 / 365 * 0.25)} ${r2(1651.31 * 349 / 365 * 0.25)}`, `${base.mortgage} ${base.insurance} ${base.tax}`)
  check("owned until", "no date: not cut, not after sale", "null false", `${base.cutAt} ${base.afterSale}`)

  // Sold Nov 30: YTD to Dec 15 counts 11 months of mortgage and 334/365 days of insurance and tax
  const ytd = ownershipForUnit(r26, SOLD, "whole", YTD)
  check("owned until", "sold Nov 30, YTD Dec 15: mortgage 11 months", r2(800 * 11 * 0.25), ytd.mortgage)
  check("owned until", "sold Nov 30, YTD Dec 15: insurance and tax 334/365 days", `${r2(741.42 * 334 / 365 * 0.25)} ${r2(1651.31 * 334 / 365 * 0.25)}`, `${ytd.insurance} ${ytd.tax}`)
  check("owned until", "cut at the sale date", "2026-11-30 false", `${ytd.cutAt} ${ytd.afterSale}`)
  // Full year 2026: the same as YTD (nothing after Nov 30)
  check("owned until", "full year 2026 = through Nov 30", parts(ytd), parts(ownershipForUnit(r26, SOLD, "whole", { start: "2026-01-01", end: "2026-12-31" })))
  // A mid-month sale: the last month by its share of days
  const mid = ownershipForUnit(r26, { ...POL, owned_until: "2026-06-10" }, "whole", { start: "2026-01-01", end: "2026-12-31" })
  check("owned until", "sold Jun 10: 5 + 10/30 months, 161/365 days", `${r2(800 * (5 + 10 / 30) * 0.25)} ${r2(741.42 * 161 / 365 * 0.25)} ${r2(1651.31 * 161 / 365 * 0.25)}`, `${mid.mortgage} ${mid.insurance} ${mid.tax}`)
  // Periods before the date: unchanged
  check("owned until", "2025 (before the sale): unchanged", parts(ownershipForUnit(r25, POL, "whole", { start: "2025-01-01", end: "2025-12-31" })), parts(ownershipForUnit(r25, SOLD, "whole", { start: "2025-01-01", end: "2025-12-31" })))
  check("owned until", "Nov 2026 (ends on the sale date): unchanged, not cut", `${parts(ownershipForUnit(r26, POL, "whole", { start: "2026-11-01", end: "2026-11-30" }))} null`,
    (o => `${parts(o)} ${o.cutAt}`)(ownershipForUnit(r26, SOLD, "whole", { start: "2026-11-01", end: "2026-11-30" })))
  // Periods after the date: $0, not "not entered", even when nothing is entered for that year
  const dec = ownershipForUnit(r26, SOLD, "whole", { start: "2026-12-01", end: "2026-12-15" })
  check("owned until", "Dec 2026 (after the sale): $0, nothing missing", "0 0 0 0  true", `${parts(dec)} ${dec.missing.join()} ${dec.afterSale}`)
  const y27 = ownershipForUnit(undefined, SOLD, "whole", { start: "2027-01-01", end: "2027-12-31" })
  check("owned until", "2027, no row entered: $0, not 'not entered'", "0 ", `${y27.total} ${y27.missing.join()}`)
  check("owned until", "profit after ownership after the sale = operating profit", 1234.5, profitAfterOwnership(1234.5, dec.total))
  // A period overlapping the date still needs its values: missing parts stay missing
  const gap = ownershipForUnit(row("312 Polonia", 2026, null, 741.42, 1651.31), SOLD, "whole", YTD)
  check("owned until", "overlapping period with no mortgage entered: still 'not entered'", "null mortgage", `${gap.total} ${gap.missing.join()}`)
  // Escrow and duplex split still apply to the cut period
  const dup = { building: "841 Lawrence", kind: "duplex" as const, upper_split_pct: 50, owned_until: "2026-03-31" }
  const dupUp = ownershipForUnit(row("841 Lawrence", 2026, 2000, 1200, 2400), dup, "upper", YTD)
  check("owned until", "duplex Upper sold Mar 31: 3 months, 90/365 days, half", `${r2(2000 * 3 * 0.5)} ${r2(1200 * 90 / 365 * 0.5)} ${r2(2400 * 90 / 365 * 0.5)}`, `${dupUp.mortgage} ${dupUp.insurance} ${dupUp.tax}`)
  const esc = ownershipForUnit(row("312 Polonia", 2026, 1000, null, null, true), SOLD, "whole", YTD)
  check("owned until", "escrow, sold Nov 30: 11 months of mortgage only", `${r2(1000 * 11 * 0.25)} 0 0`, `${esc.mortgage} ${esc.insurance} ${esc.tax}`)
  // Portfolio: a sold unit adds only its owned part; after the sale it is complete at $0
  const p = portfolioOwnership([ytd, base])
  check("owned until", "portfolio adds the cut total", r2(ytd.total! + base.total!), p.total)
  check("owned until", "portfolio after the sale stays complete", "true 0", (o => `${o.complete} ${o.total}`)(portfolioOwnership([dec])))
  check("owned until", "ownedUntilOf: a timestamp is cut to the date; garbage is null", "2026-11-30 null null", `${ownedUntilOf({ owned_until: "2026-11-30T00:00:00" })} ${ownedUntilOf({ owned_until: "2026-13-45" })} ${ownedUntilOf(undefined)}`)
}

// The Compare page's loader before and after the migration (a fake client: the column missing = an error)
async function loaderBeforeMigration() {
  const { loadExpenseData } = await import("../lib/expenses")
  const fake = (hasColumn: boolean) => ({
    from: (table: string) => {
      let cols = ""
      const q: any = {
        select: (c: string) => { cols = c; return q }, eq: () => q, gte: () => q, lte: () => q, order: () => q, range: () => q,
        then: (res: any, rej: any) => Promise.resolve(
          table === "expense_buildings" && cols.includes("owned_until")
            ? (hasColumn ? { data: [{ building: "312 Polonia", owned_until: "2026-11-30" }], error: null } : { data: null, error: { message: 'column expense_buildings.owned_until does not exist' } })
            : table === "expense_buildings" ? { data: [{ building: "312 Polonia", kind: "single", short_term_share_pct: "100" }, { building: "841 Lawrence", kind: "duplex", upper_split_pct: "50", short_term_share_pct: null }], error: null }
            : { data: [], error: null }).then(res, rej),
      }
      return q
    },
  })
  const err = console.error; console.error = () => {}
  const before = await loadExpenseData(fake(false), { withOwnedUntil: true }).then(r => r.buildings.map(b => `${b.building}=${b.owned_until}`).join(" "), (e: Error) => `threw ${e.message}`)
  console.error = err
  check("owned until", "loader before the migration: works, no dates (owned all year)", "312 Polonia=null 841 Lawrence=null", before)
  const after = await loadExpenseData(fake(true), { withOwnedUntil: true }).then(r => r.buildings.map(b => `${b.building}=${b.owned_until}`).join(" "))
  check("owned until", "loader after the migration: Polonia's date, Lawrence empty", "312 Polonia=2026-11-30 841 Lawrence=null", after)
  const plain = await loadExpenseData(fake(true)).then(r => r.buildings.some(b => "owned_until" in b))
  check("owned until", "other callers (no withOwnedUntil): unchanged, no extra read", false, plain)
}

// ── 4. No double counting ───────────────────────────────────────────────────
function doubleCount() {
  const props = [{ id: "M", name: "309 Morrison (Unit 1) - Weekly", parent_property_id: null, is_active: true }]
  const buildings = [{ building: "309 Morrison", kind: "single" as const, upper_split_pct: null, short_term_share_pct: 25, shared_categories: ["Utilities", "Snow", "Lawn"], whole_property_id: "M" }]
  const bookings = [{ property_id: "M", arrival: "2024-05-01", departure: "2024-05-08", status: "confirmed", booking_type: "booking", is_block: false, total_amount: 1000, tax_total: 0, host_fees: 0, kept_revenue: null }]
  const exp = (category: string, amount: number, group = "additional") => ({ building: "309 Morrison", expense_date: "2024-01-31", source_year: 2024, amount, category, profit_group: group, unit_scope: "whole" })
  const units = buildUnits(props, buildings as any, bookings as any)
  const p = comparePeriods("year", { year: 2025, compareYear: 2024 }, "2026-12-08").previous
  const m = unitMetrics(units[0], bookings as any, [exp("Property Tax", 930.33), exp("Property Tax", 927), exp("Furnishings & Decor", 100), exp("Cleaning", 50, "core")] as any, buildings[0] as any, p, "year")
  check("double", "Property Tax expense rows are not in extra or core expenses", "100 50", `${m.additionalExpenses} ${m.coreExpenses}`)
  check("double", "and not listed by category", "Furnishings & Decor", m.extraByCategory.map(c => c.category).join())
}

// ── 5. The migration ────────────────────────────────────────────────────────
async function migration() {
  const dir   = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const entry = join(dir, "node_modules/@electric-sql/pglite/dist/index.js")
  if (!existsSync(entry)) { mkdirSync(dir, { recursive: true }); execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" }) }
  const { PGlite } = await import(pathToFileURL(entry).href)
  const db = new PGlite()
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA storage;
    CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email varchar, raw_user_meta_data jsonb, created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;`)
  const files = readdirSync(MIGS).filter(x => x.endsWith(".sql") && !/thermostat_scheduler|ownerrez_sync_schedule|guest_feedback_schedule/.test(x)).sort()
  check("db", "the new migration is in the list", true, files.includes(NEW))
  for (const f of files.filter(f => f < NEW)) await db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  // The two Morrison 2024 tax payments as imported, a look-alike that must stay, and an unrelated row
  await db.exec(`INSERT INTO property_expenses (building, expense_date, vendor, description, amount, category, profit_group, source_year, source_tab, source_row, import_key) VALUES
    ('309 Morrison', '2024-01-31', 'City Of Appleotn', 'Taxes', 930.33, 'Licenses & Taxes', 'additional', 2024, '309 Morrison', 35, 'k1'),
    ('309 Morrison', '2024-03-31', 'City of Appleton', 'Taxes', 927.00, 'Licenses & Taxes', 'additional', 2024, '309 Morrison', 38, 'k2'),
    ('309 Morrison', '2025-04-30', 'City Appleton',    'Licenses', 500.00, 'Licenses & Taxes', 'additional', 2025, '309 Morrison', 35, 'k3'),
    ('841 Lawrence', '2025-04-30', 'City Appleton',    'Licsenses', 1684.00, 'Licenses & Taxes', 'additional', 2025, '841 Lawrence', 48, 'k4')`)
  const MIG = readFileSync(join(MIGS, NEW), "utf8")
  await db.exec(MIG)
  const q = async (sql: string) => (await db.query(sql)).rows as any[]
  const rows = await q("SELECT building, year, monthly_mortgage, annual_insurance::float8 ins, annual_property_tax::float8 tax, source FROM ownership_costs ORDER BY building, year")
  check("db", "15 pre-filled rows (5 buildings x 2024-2026)", 15, rows.length)
  check("db", "mortgage left empty everywhere", true, rows.every(r => r.monthly_mortgage == null))
  check("db", "every pre-filled row marked 'tax workbook'", true, rows.every(r => r.source === "tax workbook"))
  const get = (b: string, y: number) => rows.find(r => r.building === b && r.year === y)
  check("db", "Morrison 2024: insurance 1483, tax 3594.09 (whole building)", "1483 3594.09", `${get("309 Morrison", 2024).ins} ${get("309 Morrison", 2024).tax}`)
  check("db", "Lawrence 2024 left blank", "null null", `${get("841 Lawrence", 2024).ins} ${get("841 Lawrence", 2024).tax}`)
  check("db", "Oneida 2025: 751 / 1774.58", "751 1774.58", `${get("1509 Oneida", 2025).ins} ${get("1509 Oneida", 2025).tax}`)
  const relabel = await q("SELECT import_key, category FROM property_expenses ORDER BY import_key")
  check("db", "only the two Morrison 2024 tax rows re-labelled Property Tax", "k1 Property Tax, k2 Property Tax, k3 Licenses & Taxes, k4 Licenses & Taxes", relabel.map(r => `${r.import_key} ${r.category}`).join(", "))
  await db.exec("UPDATE ownership_costs SET monthly_mortgage = 1234, source = 'entered' WHERE building = '309 Morrison' AND year = 2025")
  const again = await db.exec(MIG).then(() => "ok", (e: Error) => e.message)
  check("db", "applies twice; an edited row is not overwritten", "ok 1234 entered 15", `${again} ${(await q("SELECT monthly_mortgage::float8 m, source FROM ownership_costs WHERE building = '309 Morrison' AND year = 2025")).map(r => `${r.m} ${r.source}`)[0]} ${(await q("SELECT count(*)::int n FROM ownership_costs"))[0].n}`)
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`SET ROLE ${role}`)
    const r = await db.query("SELECT * FROM ownership_costs").then((x: any) => `rows ${x.rows.length}`, () => "denied")
    const w = await db.query("INSERT INTO ownership_costs (building, year) VALUES ('312 Polonia', 2022)").then(() => "written", () => "refused")
    await db.exec("RESET ROLE")
    check("db", `${role} (not admin): cannot read or write`, true, (r === "denied" || r === "rows 0") && w === "refused")
  }

  // The owned-until migration: every later migration up to it, then it twice
  check("owned until db", "the owned-until migration is in the list", true, files.includes(OWNED))
  for (const f of files.filter(f => f > NEW && f < OWNED)) await db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  const before = await q("SELECT * FROM expense_buildings ORDER BY building")
  const OWN_SQL = readFileSync(join(MIGS, OWNED), "utf8")
  await db.exec(OWN_SQL)
  const col = await q("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'expense_buildings' AND column_name = 'owned_until'")
  check("owned until db", "column: date, nullable, no default", "date YES null", col.map(c => `${c.data_type} ${c.is_nullable} ${c.column_default}`)[0])
  const after = await q("SELECT * FROM expense_buildings ORDER BY building")
  check("owned until db", "every building empty; no other column or row changed", true,
    after.length === before.length && after.every((a, i) => a.owned_until == null && JSON.stringify({ ...a, owned_until: undefined }) === JSON.stringify({ ...before[i], owned_until: undefined })))
  await db.exec("UPDATE expense_buildings SET owned_until = '2026-11-30' WHERE building = '312 Polonia'")
  const twice = await db.exec(OWN_SQL).then(() => "ok", (e: Error) => e.message)
  check("owned until db", "applies twice; a saved date is kept", "ok 2026-11-30 1", `${twice} ${(await q("SELECT owned_until::text d FROM expense_buildings WHERE building = '312 Polonia'"))[0].d} ${(await q("SELECT count(*)::int n FROM information_schema.columns WHERE table_name = 'expense_buildings' AND column_name = 'owned_until'"))[0].n}`)
  check("owned until db", "the one-line Polonia statement is valid and updates one row", "1", String((await db.query(POLONIA_SQL) as any).affectedRows))
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`SET ROLE ${role}`)
    const w = await db.query("UPDATE expense_buildings SET owned_until = '2020-01-01'").then((x: any) => `updated ${x.affectedRows}`, () => "refused")
    await db.exec("RESET ROLE")
    check("owned until db", `${role} (not admin): cannot set a date`, true, w === "refused" || w === "updated 0")
  }
  await db.close()
}

// ── 6-7. The pages ──────────────────────────────────────────────────────────
async function pages() {
  const dir = join(tmpdir(), `fcch-jsdom-${JSDOM_VERSION}`)
  if (!existsSync(join(dir, "node_modules/jsdom/package.json"))) { mkdirSync(dir, { recursive: true }); execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" jsdom@${JSDOM_VERSION}`, { stdio: "inherit" }) }
  const { JSDOM } = createRequire(join(dir, "node_modules", "_.js"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true })
  const g: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  }
  for (const [k, v] of Object.entries(g)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  // The Settings tab imports server actions; nothing is saved here.
  const req = createRequire(join(ROOT, "package.json"))
  const act = req.resolve(join(ROOT, "app/actions/ownership.ts"))
  req.cache[act] = { id: act, filename: act, loaded: true, exports: { saveOwnershipCosts: async () => ({ ok: true }), saveShortTermShare: async () => ({ ok: true }), saveOwnedUntil: async () => ({ ok: true }) } } as any
  const warn = console.warn; console.warn = () => {}
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { CompareClient } = await import("../components/compare/compare-client")
  const { OwnershipTab } = await import("../components/settings/ownership-tab")
  const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
  const $ = (sel: string, el: ParentNode = document) => el.querySelector(sel)
  let root: any = null
  const mount = async (el: unknown) => {
    if (root) await React.act(async () => root.unmount())
    document.body.innerHTML = ""; const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host)
    await React.act(async () => { root.render(el as any) })
  }

  const PROPS = [
    { id: "LU", name: "843 Lawrence (Upper)", parent_property_id: null, is_active: true },
    { id: "LL", name: "841 Lawrence (Lower)", parent_property_id: null, is_active: true },
    { id: "PO", name: "312 Polonia", parent_property_id: null, is_active: false },
  ]
  const BUILDINGS = [
    { building: "841 Lawrence", kind: "duplex", upper_split_pct: 50, short_term_share_pct: 100, shared_categories: ["Utilities", "Snow", "Lawn"], upper_property_id: "LU", lower_property_id: "LL" },
    { building: "312 Polonia", kind: "single", upper_split_pct: null, short_term_share_pct: 25, shared_categories: ["Utilities", "Snow", "Lawn"], whole_property_id: "PO" },
  ]
  const stay = (property_id: string, arrival: string, departure: string, total: number) => ({ property_id, arrival, departure, status: "confirmed", booking_type: "booking", is_block: false, total_amount: total, tax_total: 0, host_fees: 0, kept_revenue: null })
  const BOOKINGS = [stay("LU", "2025-03-01", "2025-03-11", 3000), stay("LL", "2025-04-01", "2025-04-11", 3000), stay("PO", "2025-05-01", "2025-05-11", 3000),
    stay("LU", "2024-03-01", "2024-03-11", 2000), stay("LL", "2024-04-01", "2024-04-11", 2000), stay("PO", "2024-05-01", "2024-05-11", 2000)]
  const e = (building: string, date: string, amount: number) => ({ building, expense_date: date, source_year: Number(date.slice(0, 4)), amount, category: "Cleaning", profit_group: "core", unit_scope: "whole" })
  const EXPENSES = [e("841 Lawrence", "2025-02-01", 400), e("841 Lawrence", "2024-02-01", 200), e("312 Polonia", "2025-02-01", 100), e("312 Polonia", "2024-02-01", 100)]
  const OWN = [row("841 Lawrence", 2025, 1000, 1200, 2400), row("312 Polonia", 2025, 800, 600, 1200)]   // 2024 not entered
  await mount(React.createElement(CompareClient as any, { bookings: BOOKINGS, properties: PROPS, buildings: BUILDINGS, expenses: EXPENSES, today: "2026-12-08", ownership: OWN }))
  // Year view defaults to this year (2026) vs 2025; pick 2025 vs 2024 for full years
  const selects = [...document.querySelectorAll("select")] as HTMLSelectElement[]
  const setSel = async (s: HTMLSelectElement, v: string) => { await React.act(async () => { const set = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!; set.call(s, v); s.dispatchEvent(new dom.window.Event("change", { bubbles: true })) }) }
  await setSel(selects[0], "2025"); await setSel(document.querySelectorAll("select")[1] as HTMLSelectElement, "2024")
  const port = () => $("[data-testid=portfolio]")
  const cellOf = (metric: string, col: number, scope: ParentNode | null = port()) => text(scope?.querySelector(`tr[data-metric="${metric}"]`)?.children[col])
  check("compare", "rows: Operating profit, Ownership costs, Profit after ownership costs", "Operating profit|Ownership costs|Profit after ownership costs",
    ["profit", "ownershipCosts", "profitAfterOwnership"].map(k => text(port()?.querySelector(`tr[data-metric="${k}"]`)?.children[0])).join("|"))
  check("compare", "no plain 'Profit' row label left", false, [...document.querySelectorAll("tr[data-metric] td:first-child")].some(td => text(td) === "Profit"))
  // 2025 full year: Lawrence building 12000 + 1200 + 2400 = 15600; Polonia 25% of (9600 + 600 + 1200) = 2850
  check("compare", "portfolio 2025 ownership costs: $18,450", "$18,450", cellOf("ownershipCosts", 1))
  const op = Number(cellOf("profit", 1).replace(/[$,]/g, ""))
  check("compare", "portfolio 2025 profit after = operating - ownership", `${op - 18450 < 0 ? "-" : ""}$${Math.abs(op - 18450).toLocaleString("en-US")}`, cellOf("profitAfterOwnership", 1))
  check("compare", "portfolio 2024 (nothing entered): incomplete, not $0", true, /^incomplete/.test(cellOf("ownershipCosts", 2)) && /^incomplete/.test(cellOf("profitAfterOwnership", 2)))
  const unitRow = $('tr[data-unit="Lawrence Upper"]') as HTMLElement
  check("compare", "unit 2024: 'not entered'", true, /not entered/.test(text(unitRow)))
  check("compare", "caption explains the proration", true, /prorated to the dates compared/.test(text($("[data-testid=ownership-caption]"))))
  check("compare", "Polonia note names the 25% share and where to change it", true, /ownership costs at the 25% short-term share \(change it in Settings → Ownership costs\)/.test(text($('tr[data-unit="Polonia"]'))))

  // Show inactive units off: Polonia (inactive) leaves the portfolio ownership total
  await React.act(async () => { ($("[data-testid=show-inactive]") as HTMLInputElement).click() })
  check("compare", "inactive off: portfolio ownership is Lawrence only, $15,600", "$15,600", cellOf("ownershipCosts", 1))
  await React.act(async () => { ($("[data-testid=show-inactive]") as HTMLInputElement).click() })

  await React.act(async () => { unitRow.click() })
  const br = $("[data-testid=ownership-breakdown]")
  const part = (p: string, col: number) => text(br?.querySelector(`tr[data-part="${p}"]`)?.children[col])
  check("detail", "breakdown 2025: mortgage, insurance, tax, total (Upper half)", "$6,000|$600|$1,200|$7,800", ["mortgage", "insurance", "tax", "total"].map(p => part(p, 1)).join("|"))
  check("detail", "breakdown 2024: each part not entered", "not entered|not entered|not entered|not entered", ["mortgage", "insurance", "tax", "total"].map(p => part(p, 2)).join("|"))
  check("detail", "share explained", "50% of the building's costs (Upper share).", text($("[data-testid=ownership-share]")))

  // Settings tab
  await mount(React.createElement(OwnershipTab as any, {
    buildings: [{ building: "309 Morrison", kind: "single", short_term_share_pct: 25, upper_split_pct: null }, { building: "841 Lawrence", kind: "duplex", short_term_share_pct: 100, upper_split_pct: 50 }],
    rows: [{ building: "309 Morrison", year: 2025, monthly_mortgage: null, mortgage_includes_escrow: false, annual_insurance: 1650, annual_property_tax: 3717.83, source: "tax workbook", source_detail: "TaxInfo2025 309 Morrison D3, D4", note: null }],
  }))
  const mor2025 = $('[data-building="309 Morrison"] tr[data-year="2025"]')
  check("settings", "pre-filled source shown", "Pre-filled from the tax workbook (TaxInfo2025 309 Morrison D3, D4)", text(mor2025?.querySelector("[data-testid=own-source]")))
  check("settings", "missing mortgage flagged", "Missing: mortgage", text(mor2025?.querySelector("[data-testid=own-missing]")))
  check("settings", "a year with nothing: all three missing", "Missing: mortgage, insurance, property tax", text($('[data-building="841 Lawrence"] tr[data-year="2022"] [data-testid=own-missing]')))
  check("settings", "missing count (2 buildings x 5 years, all missing a mortgage)", "10 building-years still have missing values.", text($("[data-testid=own-missing-count]")))
  check("settings", "share setting for the single building only", "1 25", `${document.querySelectorAll("[data-testid=share-setting]").length} ${( $("[data-testid=share-setting] input") as HTMLInputElement)?.value}`)
  check("settings", "an 'Owned until (sale date)' date box per building, empty by default", "2 date | Owned until (sale date)",   // two empty values joined by "|"
    `${document.querySelectorAll("[data-testid=owned-until]").length} ${($("[data-testid=owned-until]") as HTMLInputElement)?.type} ${[...document.querySelectorAll("[data-testid=owned-until]")].map(i => (i as HTMLInputElement).value).join("|")} ${text($("[data-testid=owned-until-setting] label"))}`)

  await mount(React.createElement(OwnershipTab as any, {
    buildings: [{ building: "312 Polonia", kind: "single", short_term_share_pct: 100, upper_split_pct: null, owned_until: "2026-11-30" }], rows: [], ownedUntilAvailable: false,
  }))
  check("settings", "a saved date is shown", "2026-11-30", ($("[data-testid=owned-until]") as HTMLInputElement)?.value)
  check("settings", "before the migration: says it is needed", true, /Needs database migration 20261215000002/.test(text($("[data-testid=owned-until-setting]"))))

  // Compare with Polonia sold on Jun 30, 2025: 2025 counts Jan 1 - Jun 30 only (6 months, 181/365 days, at 25%)
  const SOLD_B = BUILDINGS.map(b => b.building === "312 Polonia" ? { ...b, owned_until: "2025-06-30" } : b)
  await mount(React.createElement(CompareClient as any, { bookings: BOOKINGS, properties: PROPS, buildings: SOLD_B, expenses: EXPENSES, today: "2026-12-08", ownership: OWN }))
  await setSel([...document.querySelectorAll("select")][0] as HTMLSelectElement, "2025"); await setSel(document.querySelectorAll("select")[1] as HTMLSelectElement, "2024")
  const polOwn = r2(800 * 6 * 0.25) + r2(600 * 181 / 365 * 0.25) + r2(1200 * 181 / 365 * 0.25)
  const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`
  check("compare", "Polonia sold Jun 30, 2025: portfolio 2025 = Lawrence 15,600 + Polonia's first half", usd(15600 + polOwn), cellOf("ownershipCosts", 1))
  check("compare", "operating profit unchanged by the sale date", String(op), cellOf("profit", 1).replace(/[$,]/g, ""))
  check("compare", "Polonia note names the sale date", true, /owned until 2025-06-30: ownership costs stop after that date/.test(text($('tr[data-unit="Polonia"]'))))
  check("compare", "Lawrence (no date): no sale note", false, /owned until/.test(text($('tr[data-unit="Lawrence Upper"]'))))
  await React.act(async () => root.unmount())
  console.warn = warn
}

async function main() {
  math()
  ownedUntil()
  await loaderBeforeMigration()
  doubleCount()
  await migration()
  await pages()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-ownership-costs: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
