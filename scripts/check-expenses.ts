// Run: npx tsx scripts/check-expenses.ts
//
// Property expenses: split math, unit rows, totals adding back, import keys and skipped rows (pure), then the
// real migration in a throwaway in-memory Postgres (PGlite): mapping seed, constraints, idempotent inserts,
// admin-only RLS and the visible_* view. Never connects to Supabase or reads the real CSV.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { allocateCents, detectUnitScope, importKey, mapExpenseCsvRow, shortTermCents, summarizeExpenses, type BuildingKind, type DateCorrection, type ExpenseCsvRow, type ExpenseRow } from "../lib/expenses"
import { DATE_CORRECTIONS, parseCsv, PROPOSED_BUILDINGS, readExpenseCsv } from "./import-expenses"

const PGLITE = "0.3.14"
const MIGS   = join(__dirname, "../supabase/migrations")
const NEW    = "20261204000001_property_expenses.sql"

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── Fixtures ────────────────────────────────────────────────────────────────
const KINDS = new Map<string, BuildingKind>([["1509 Oneida", "duplex"], ["841 Lawrence", "duplex"], ["312 Polonia", "single"]])
const csv = (over: Partial<ExpenseCsvRow> = {}): ExpenseCsvRow => ({
  file_year: "2025", property: "1509 Oneida", date: "2025-03-01", vendor: "WE Energies", description: "Gas", amount: "100.00",
  final_category: "Utilities", profit_group: "core (counts in profit)", source_tab: "1509 Onieda", source_row: "10", flag: "", ...over,
})
const mapped = (over: Partial<ExpenseCsvRow> = {}) => { const m = mapExpenseCsvRow(csv(over), KINDS); return "row" in m ? m.row : null }
const r = (amount: number, unit_scope: "whole" | "upper" | "lower" = "whole", category = "Utilities", profit_group: "core" | "additional" = "core") =>
  ({ amount, unit_scope, category, profit_group })
const ONEIDA = (pct: number | null = 50) => ({ building: "1509 Oneida", kind: "duplex" as const, upper_split_pct: pct })

function splitMath() {
  check("50/50: even amount", "5000 5000", Object.values(allocateCents(10000, "whole", 50)).join(" "))
  check("50/50: a half cent rounds to Upper, still adds up", "51 50 101", (() => { const a = allocateCents(101, "whole", 50); return `${a.upper} ${a.lower} ${a.upper + a.lower}` })())
  check("custom 60/40", "6000 4000", Object.values(allocateCents(10000, "whole", 60)).join(" "))
  check("custom 33.33%: rounds Upper, Lower takes the rest", "3333 6667", Object.values(allocateCents(10000, "whole", 33.33)).join(" "))
  check("0% and 100%", "0 10000 | 10000 0", `${Object.values(allocateCents(10000, "whole", 0)).join(" ")} | ${Object.values(allocateCents(10000, "whole", 100)).join(" ")}`)

  const s50 = summarizeExpenses([r(100), r(50.5)], ONEIDA(50), "2025-01-01", "2025-12-31")
  check("summary 50/50", "150.5 75.25 75.25", `${s50.core.total} ${s50.core.upper} ${s50.core.lower}`)
  const s70 = summarizeExpenses([r(100), r(200, "whole", "Snow")], ONEIDA(70), "2025-01-01", "2025-12-31")
  check("summary custom 70/30, per category too", "300 210 90 | Snow 200 140 60 | Utilities 100 70 30",
    `${s70.core.total} ${s70.core.upper} ${s70.core.lower} | ${s70.core.byCategory.map(c => `${c.category} ${c.total} ${c.upper} ${c.lower}`).join(" | ")}`)
  check("missing split defaults to 50", 50, summarizeExpenses([], ONEIDA(null), "a", "b").upperSplitPct)
  check("invalid split is refused", true, (() => { try { summarizeExpenses([], ONEIDA(120), "a", "b"); return false } catch { return true } })())

  // Unit-specific rows are not split
  const su = summarizeExpenses([r(431.64, "upper"), r(313.27, "lower"), r(100)], ONEIDA(70), "a", "b")
  check("unit rows go wholly to their unit; only the shared row is split", "844.91 501.64 343.27",
    `${su.core.total} ${su.core.upper} ${su.core.lower}`)

  // Totals add back to the building total (many odd amounts, odd split)
  const many = Array.from({ length: 500 }, (_, i) => r(((i * 7919) % 100000) / 100 + 0.01, (["whole", "upper", "lower", "whole"] as const)[i % 4],
    ["Utilities", "Snow", "Cleaning"][i % 3], i % 5 ? "core" : "additional"))
  const sm = summarizeExpenses(many, ONEIDA(37.5), "a", "b")
  const cents = (n: number) => Math.round(n * 100)
  const sumCents = many.reduce((t, x) => t + cents(x.amount), 0)
  check("upper + lower = total, per group", "true true", [sm.core, sm.additional].map(g => cents(g.upper!) + cents(g.lower!) === cents(g.total)).join(" "))
  check("categories add up to the group, per unit", "true true", [sm.core, sm.additional].map(g =>
    g.byCategory.reduce((t, c) => t + cents(c.total), 0) === cents(g.total) && g.byCategory.reduce((t, c) => t + cents(c.upper!) + cents(c.lower!), 0) === cents(g.total)).join(" "))
  check("core + additional = every row", true, cents(sm.core.total) + cents(sm.additional.total) === sumCents)
  check("additional stays separate from core", "true", sm.additional.total > 0 && sm.core.byCategory.length === 3)

  const single = summarizeExpenses([r(100), r(20, "whole", "Snow", "additional")], { building: "312 Polonia", kind: "single" }, "a", "b")
  check("single unit: no Upper/Lower, no split", "100 20 undefined undefined null", `${single.core.total} ${single.additional.total} ${single.core.upper} ${single.core.byCategory[0].upper} ${single.upperSplitPct}`)
}

// ── Short-term share (Morrison: 1 short-term unit of 4) ─────────────────────
function shortTermShare() {
  const MORRISON = { building: "309 Morrison", kind: "single" as const, short_term_share_pct: 25 }
  const rows = [r(400, "whole", "Utilities"), r(80, "whole", "Snow"), r(60, "whole", "Lawn"), r(150, "whole", "Cleaning"), r(55.55, "whole", "Internet"),
    r(1000, "whole", "Repairs & Maintenance", "additional"), r(200, "whole", "Utilities", "additional")]
  const s   = summarizeExpenses(rows, MORRISON, "2025-01-01", "2025-12-31")
  const cat = (n: string) => s.core.byCategory.find(c => c.category === n)!
  check("Morrison: Utilities, Snow, Lawn at 25%", "400 100 | 80 20 | 60 15", ["Utilities", "Snow", "Lawn"].map(n => `${cat(n).total} ${cat(n).shortTerm}`).join(" | "))
  check("Morrison: Cleaning and Internet at 100%", "150 150 | 55.55 55.55", ["Cleaning", "Internet"].map(n => `${cat(n).total} ${cat(n).shortTerm}`).join(" | "))
  check("Morrison: the whole additional group at 100%, even utilities", "1200 1200", `${s.additional.total} ${s.additional.shortTerm}`)
  check("Morrison: full building total and short-term total both returned", "745.55 340.55", `${s.core.total} ${s.core.shortTerm}`)
  check("Morrison: labelled short-term share, 25%", "short-term share 25", `${s.shortTermLabel} ${s.shortTermSharePct}`)
  check("Morrison: short-term + long-term = building, per category", true, s.core.byCategory.every(c => c.shortTerm <= c.total)
    && s.core.byCategory.reduce((t, c) => t + Math.round(c.shortTerm * 100), 0) === Math.round(s.core.shortTerm * 100)
    && s.core.byCategory.reduce((t, c) => t + Math.round(c.total * 100), 0) === Math.round(s.core.total * 100))
  check("Morrison: an odd cent rounds per row", 25, shortTermCents(101, { category: "Utilities", profit_group: "core" }, 25))
  check("categories match case-insensitively; others at 100%", "25 100 100", [shortTermCents(100, { category: "utilities ", profit_group: "core" }, 25),
    shortTermCents(100, { category: "Repairs & Maintenance", profit_group: "core" }, 25), shortTermCents(100, { category: "Snow", profit_group: "additional" }, 25)].join(" "))
  check("custom shared categories", "100 25", [shortTermCents(100, { category: "Utilities", profit_group: "core" }, 25, ["Snow"]), shortTermCents(100, { category: "Snow", profit_group: "core" }, 25, ["Snow"])].join(" "))
  check("invalid share is refused", true, (() => { try { summarizeExpenses([], { ...MORRISON, short_term_share_pct: 101 }, "a", "b"); return false } catch { return true } })())

  // Other buildings: share 100, nothing changes (duplex 50/50 unaffected)
  const d = summarizeExpenses([r(100), r(431.64, "upper"), r(30, "whole", "Snow", "additional")], ONEIDA(50), "a", "b")
  check("duplex 50/50 unaffected: shortTerm = total, split as before, no label", "531.64 531.64 481.64 50 30 30 100 null",
    `${d.core.total} ${d.core.shortTerm} ${d.core.upper} ${d.core.lower} ${d.additional.total} ${d.additional.shortTerm} ${d.shortTermSharePct} ${d.shortTermLabel}`)
  const p = summarizeExpenses([r(100), r(50, "whole", "Snow")], { building: "312 Polonia", kind: "single" }, "a", "b")
  check("single at the default 100%: shortTerm = total", "150 150 null", `${p.core.total} ${p.core.shortTerm} ${p.shortTermLabel}`)
  check("proposed mapping: Morrison 25, the rest 100", "312 Polonia 100, 2313 Jefferson 100, 309 Morrison 25, 1509 Oneida 100, 841 Lawrence 100",
    Object.entries(PROPOSED_BUILDINGS).map(([b, v]) => `${b} ${v.short_term_share_pct}`).join(", "))
}

// ── Date corrections ────────────────────────────────────────────────────────
function dateCorrections() {
  const FIX: DateCorrection[] = [{ file_year: "2026", source_tab: "841 Lawrence", source_row: "37", amount: "155", from: "2029-04-28", to: "2026-04-28" }]
  const bad = csv({ file_year: "2026", property: "841 Lawrence", source_tab: "841 Lawrence", source_row: "37", date: "2029-04-28", amount: "155", description: "Clean",
    final_category: "Cleaning", flag: "date year differs from file year (2029) - check" })
  const m = mapExpenseCsvRow(bad, KINDS, FIX)
  check("flagged row with a reviewed correction is imported with the fixed date", "2026-04-28 2026 155 Cleaning 841 Lawrence", "row" in m ? `${m.row.expense_date} ${m.row.source_year} ${m.row.amount} ${m.row.category} ${m.row.building}` : "skipped")
  check("original date kept in the note", true, "row" in m && /from 2029-04-28 to 2026-04-28/.test(m.row.flag ?? ""))
  check("import key comes from the original line (stable)", true, "row" in m && m.row.import_key === importKey(bad))
  check("without the correction it is still skipped", "flagged", (x => "skip" in x ? x.skip : "kept")(mapExpenseCsvRow(bad, KINDS)))
  check("a correction never matches another line (row, amount or date differ)", "flagged flagged flagged",
    [{ source_row: "38" }, { amount: "156" }, { date: "2029-04-29" }].map(o => (x => "skip" in x ? x.skip : "kept")(mapExpenseCsvRow({ ...bad, ...o }, KINDS, FIX))).join(" "))
  check("the three approved corrections", "312 Polonia 27 2025-05-13>2026-05-13 303.25 | 1509 Onieda 17 2025-01-30>2026-01-30 966.61 | 841 Lawrence 37 2029-04-28>2026-04-28 155",
    DATE_CORRECTIONS.map(c => `${c.source_tab} ${c.source_row} ${c.from}>${c.to} ${c.amount}`).join(" | "))
}

function importRules() {
  // Unit detection
  const cases = ["Upper", "Lower", "Water (Lower)", "Utilties (upper)", "Upper Cleaning", "AC Unit - Upper", "Utilites - Lower", "Cleaning Upper",
    "Carpet Cleaning (lower)", "Upper Unit Construction Clean", "Gas", "Upper and lower hallway", "Uppercase", "Lowered fence", ""]
  check("unit from the description", "upper lower lower upper upper upper lower upper lower upper whole whole whole whole whole",
    cases.map(d => detectUnitScope(d, "duplex")).join(" "))
  check("single buildings are always whole", "whole", detectUnitScope("Upper", "single"))
  check("vendor names never pick a unit", "whole", mapped({ vendor: "Upper Valley Plumbing", description: "Repair" })?.unit_scope)

  // Mapping
  const m = mapped({ profit_group: "additional (not in profit)", amount: "966.6", description: "  HVAC  " })
  check("row mapped: group, amount, trimmed text, source", "additional 966.6 HVAC 2025 1509 Onieda 10 null",
    `${m?.profit_group} ${m?.amount} ${m?.description} ${m?.source_year} ${m?.source_tab} ${m?.source_row} ${m?.flag}`)

  // Flagged rows are skipped
  const f = mapExpenseCsvRow(csv({ flag: "date year differs from file year (2029) - check" }), KINDS)
  check("flagged row is skipped with its reason", "flagged date year differs from file year (2029) - check", "skip" in f ? `${f.skip} ${f.reason}` : "kept")
  check("whitespace-only flag is not a flag", "kept", "row" in mapExpenseCsvRow(csv({ flag: "  " }), KINDS) ? "kept" : "skipped")
  check("unknown building is skipped, not guessed", "unknown_building", (m2 => "skip" in m2 ? m2.skip : "kept")(mapExpenseCsvRow(csv({ property: "999 Nowhere" }), KINDS)))
  check("bad date, amount or group is skipped", "invalid invalid invalid",
    [{ date: "2025-13-45" }, { amount: "abc" }, { profit_group: "maybe" }].map(o => (x => "skip" in x ? x.skip : "kept")(mapExpenseCsvRow(csv(o), KINDS))).join(" "))

  // Import keys
  const k = importKey(csv())
  check("import key: sha256 hex", true, /^[0-9a-f]{64}$/.test(k))
  check("import key: same row, same key (amount format and spaces ignored)", true, k === importKey(csv({ amount: "100", description: " Gas " })))
  check("import key: any source field changes it", "6 distinct", `${new Set([k, importKey(csv({ source_row: "11" })), importKey(csv({ source_tab: "x" })),
    importKey(csv({ file_year: "2024" })), importKey(csv({ date: "2025-03-02" })), importKey(csv({ amount: "100.01" }))]).size} distinct`)
  check("import key: two identical bills on different rows stay two rows", true, importKey(csv({ source_row: "13" })) !== importKey(csv({ source_row: "14" })))

  // CSV parsing
  check("CSV: quotes, commas, doubled quotes, CRLF", "a|b, c|say \"hi\"||x", parseCsv('a,"b, c","say ""hi""",\r\nx\r\n').map(r => r.join("|")).join("|"))
  check("CSV: header by name, BOM ignored", "1509 Oneida Gas", (r => `${r.property} ${r.description}`)(readExpenseCsv("﻿property,file_year,date,vendor,description,amount,final_category,profit_group,source_tab,source_row,flag\n1509 Oneida,2025,2025-01-01,V,Gas,1,U,core (counts in profit),t,1,\n")[0]))
  check("CSV: missing column is refused", true, (() => { try { readExpenseCsv("file_year,property\n2025,x\n"); return false } catch (e) { return /missing columns/.test((e as Error).message) } })())
}

async function database() {
  const dir   = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const entry = join(dir, "node_modules/@electric-sql/pglite/dist/index.js")
  if (!existsSync(entry)) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" })
  }
  const { PGlite } = await import(pathToFileURL(entry).href)
  const db = new PGlite()
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA storage;
    CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email varchar, raw_user_meta_data jsonb, created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;`)
  const apply = async (f: string) => db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  for (const f of readdirSync(MIGS).filter(x => x.endsWith(".sql") && x < NEW && !x.includes("thermostat_scheduler")).sort()) await apply(f)

  const U = { admin: "00000000-0000-0000-0000-000000000001", cleaner: "00000000-0000-0000-0000-000000000002", maint: "00000000-0000-0000-0000-000000000003" }
  for (const id of Object.values(U)) await db.query("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [id, `${id}@x`])
  await db.query("UPDATE profiles SET role = 'maintenance' WHERE id = $1", [U.maint])
  const one  = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0] as any
  const prop = async (name: string, hidden = false) => (await one("INSERT INTO properties (owner_id, external_name, internal_name, is_hidden) VALUES ($1, $2, $2, $3) RETURNING id", [U.admin, name, hidden])).id as string
  const ids: Record<string, string> = {}
  // Listings as named in production; Lawrence Upper is 843. Jefferson is missing on purpose.
  for (const n of ["312 Polonia", "309 Morrison (Unit 1) - Weekly", "1509 Oneida (Upper)", "1509 Oneida (Lower)", "843 Lawrence (Upper)", "841 Lawrence (Lower)"]) ids[n] = await prop(n)
  await apply(NEW)

  const b = (await db.query("SELECT building, kind, upper_split_pct::text AS pct, whole_property_id AS w, upper_property_id AS u, lower_property_id AS l FROM expense_buildings ORDER BY 1")).rows as any[]
  check("mapping seeded for the five buildings", "1509 Oneida,2313 Jefferson,309 Morrison,312 Polonia,841 Lawrence", b.map(x => x.building).join())
  const by = Object.fromEntries(b.map(x => [x.building, x]))
  check("duplexes map Upper and Lower by name (843 Lawrence is Upper), 50%", "true true 50.00 50.00",
    `${by["1509 Oneida"].u === ids["1509 Oneida (Upper)"] && by["1509 Oneida"].l === ids["1509 Oneida (Lower)"]} ${by["841 Lawrence"].u === ids["843 Lawrence (Upper)"] && by["841 Lawrence"].l === ids["841 Lawrence (Lower)"]} ${by["1509 Oneida"].pct} ${by["841 Lawrence"].pct}`)
  check("singles map to the group's main listing, no split", "true true null", `${by["312 Polonia"].w === ids["312 Polonia"]} ${by["309 Morrison"].w === ids["309 Morrison (Unit 1) - Weekly"]} ${by["312 Polonia"].pct}`)
  check("a missing listing leaves the id empty (no guess)", "single null", `${by["2313 Jefferson"].kind} ${by["2313 Jefferson"].w}`)

  const fails = async (sql: string, args: unknown[] = []) => { try { await db.query(sql, args); return "ok" } catch (e) { return (e as Error).message } }
  check("split must be 0-100", true, /check/i.test(await fails("UPDATE expense_buildings SET upper_split_pct = 101 WHERE building = '1509 Oneida'")))
  check("split only on duplexes", true, /check/i.test(await fails("UPDATE expense_buildings SET upper_split_pct = 60 WHERE building = '312 Polonia'")))
  check("admin can change a duplex split", "ok", await fails("UPDATE expense_buildings SET upper_split_pct = 60 WHERE building = '1509 Oneida'"))
  check("short-term share seeded: Morrison 25, others 100", "1509 Oneida 100.00, 2313 Jefferson 100.00, 309 Morrison 25.00, 312 Polonia 100.00, 841 Lawrence 100.00",
    (await db.query("SELECT building || ' ' || short_term_share_pct AS t FROM expense_buildings ORDER BY 1")).rows.map((x: any) => x.t).join(", "))
  check("shared categories default", "{Utilities,Snow,Lawn}", (await one("SELECT shared_categories::text AS c FROM expense_buildings WHERE building = '309 Morrison'")).c)
  check("short-term share must be 0-100", true, /check/i.test(await fails("UPDATE expense_buildings SET short_term_share_pct = -1 WHERE building = '309 Morrison'")))

  // Idempotent inserts by import_key (what --apply sends)
  const rowsFor = (n: number) => Array.from({ length: n }, (_, i) => mapped({ source_row: String(i + 1), amount: String(10 + i) })!)
  const insert = async (rows: ExpenseRow[]) => {
    let n = 0
    for (const x of rows) n += (await db.query(`INSERT INTO property_expenses (building, expense_date, vendor, description, amount, category, profit_group, unit_scope, source_year, source_tab, source_row, flag, import_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (import_key) DO NOTHING`,
      [x.building, x.expense_date, x.vendor, x.description, x.amount, x.category, x.profit_group, x.unit_scope, x.source_year, x.source_tab, x.source_row, x.flag, x.import_key])).affectedRows ?? 0
    return n
  }
  check("first import inserts every row", 5, await insert(rowsFor(5)))
  await db.query("UPDATE property_expenses SET category = 'Edited by hand' WHERE source_row = 1")
  check("second import inserts nothing and changes nothing", "0 5 Edited by hand", `${await insert(rowsFor(5))} ${(await one("SELECT count(*)::int AS c FROM property_expenses")).c} ${(await one("SELECT category FROM property_expenses WHERE source_row = 1")).category}`)
  check("a new row in the CSV is added", "1 6", `${await insert(rowsFor(6))} ${(await one("SELECT count(*)::int AS c FROM property_expenses")).c}`)
  check("same import_key twice is refused", true, /duplicate|unique/i.test(await fails("INSERT INTO property_expenses (building, expense_date, amount, category, profit_group, import_key) SELECT building, expense_date, amount, category, profit_group, import_key FROM property_expenses LIMIT 1")))
  check("unknown building refused", true, /foreign key/i.test(await fails("INSERT INTO property_expenses (building, expense_date, amount, category, profit_group) VALUES ('999 Nowhere', '2025-01-01', 1, 'x', 'core')")))
  check("bad group or unit refused", "true true", `${/check/i.test(await fails("INSERT INTO property_expenses (building, expense_date, amount, category, profit_group) VALUES ('1509 Oneida', '2025-01-01', 1, 'x', 'profit')"))} ${/check/i.test(await fails("INSERT INTO property_expenses (building, expense_date, amount, category, profit_group, unit_scope) VALUES ('1509 Oneida', '2025-01-01', 1, 'x', 'core', 'attic')"))}`)

  // Admin-only RLS, through the table and the view
  const as = async (uid: string | null, sql: string) => {
    await db.exec("BEGIN")
    try {
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [uid ? JSON.stringify({ sub: uid }) : ""])
      await db.exec(`SET LOCAL ROLE ${uid ? "authenticated" : "anon"}`)
      const r = await db.query(sql)
      return `${r.rows.length || r.affectedRows || 0}`
    } catch (e) { return /permission denied|row-level security/.test((e as Error).message) ? "denied" : (e as Error).message }
    finally { await db.exec("ROLLBACK") }
  }
  const who = [U.admin, U.cleaner, U.maint, null]
  // One connection: run each role in turn, never in parallel.
  const seq = async (users: (string | null)[], f: (u: string | null) => Promise<string>) => { const out: string[] = []; for (const u of users) out.push(await f(u)); return out }
  check("expenses read: admin, cleaner, maintenance, anonymous", "6 0 0 denied", (await seq(who, u => as(u, "SELECT id FROM property_expenses"))).join(" "))
  check("visible view read: admin, cleaner, maintenance, anonymous", "6 0 0 denied", (await seq(who, u => as(u, "SELECT id FROM visible_property_expenses"))).join(" "))
  check("buildings read: admin, cleaner, maintenance, anonymous", "5 0 0 denied", (await seq(who, u => as(u, "SELECT building FROM expense_buildings"))).join(" "))
  const ins = "INSERT INTO property_expenses (building, expense_date, amount, category, profit_group) VALUES ('312 Polonia', '2025-01-01', 1, 'x', 'core')"
  check("expenses write: admin, cleaner, maintenance, anonymous", "1 denied denied denied", (await seq(who, u => as(u, ins))).join(" "))
  check("split change: admin, cleaner, maintenance", "1 0 0", (await seq(who.slice(0, 3), u => as(u, "UPDATE expense_buildings SET upper_split_pct = 55 WHERE building = '841 Lawrence'"))).join(" "))
  check("delete: cleaner and maintenance cannot", "0 0", (await seq([U.cleaner, U.maint], u => as(u, "DELETE FROM property_expenses"))).join(" "))

  // View hides a building only when all its listings are hidden
  await db.query("UPDATE properties SET is_hidden = true WHERE id = $1", [ids["1509 Oneida (Upper)"]])
  check("one hidden unit of a duplex: building still shown", 6, (await one("SELECT count(*)::int AS c FROM visible_property_expenses")).c)
  await db.query("UPDATE properties SET is_hidden = true WHERE id = $1", [ids["1509 Oneida (Lower)"]])
  check("all listings hidden: building left out", 0, (await one("SELECT count(*)::int AS c FROM visible_property_expenses WHERE building = '1509 Oneida'")).c)
  check("view uses security_invoker", true, String((await one("SELECT reloptions::text AS o FROM pg_class WHERE relname = 'visible_property_expenses'")).o).includes("security_invoker=true"))
  await db.close()
}

async function main() {
  splitMath()
  shortTermShare()
  importRules()
  dateCorrections()
  await database()
  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-expenses: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
