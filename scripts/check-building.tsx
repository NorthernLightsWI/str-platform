// Run: npx tsx scripts/check-building.tsx
//
// Whole-building view for Morrison (lib/building.ts, migration 20261208000003, Compare unit detail, Settings tab):
//   1. proration: monthly rent x months, part months by days (full year, Jan 1 - Dec 7, a month view, a mid-month start,
//      a rent change mid-year)
//   2. 100% versus the 25% share: building expenses and ownership costs at 100%, the short-term figures unchanged
//   3. the flagged long-term stay (2025 lease, $8,000, Apr 1 - Oct 31): long-term rent when "Include long-term tenants" is
//      off, short-term revenue when on, never both; a rent entered for the short-term unit on the same nights is skipped
//   4. missing data: no rent / a gap / ownership costs missing -> "not entered" and the building total incomplete (null);
//      0 rent = vacant, not missing
//   5. entering rents: unit labels only, overlaps refused, end before start refused
//   6. the migration on throwaway Postgres (PGlite): empty table, constraints, admin-only, safe to apply twice
//   7. the real Compare client and Settings tab (jsdom)
// No network.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { buildingCoreExpenses, buildingOwnership, buildingProfit, longTermIncome, validateRent, type LongTermRent } from "../lib/building"
import { buildUnits, comparePeriods, unitMetrics, type CompareBooking, type Period } from "../lib/compare"
import { ownershipForUnit, type OwnershipCostRow } from "../lib/ownership"

const ROOT = join(__dirname, "..")
const MIGS = join(ROOT, "supabase/migrations")
const NEW  = "20261208000003_long_term_rents.sql"
const JSDOM_VERSION = "25.0.1"
const PGLITE = "0.3.14"

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}
const r2 = (n: number) => Math.round(n * 100) / 100
const P = (start: string, end: string): Period => ({ start, end, year: Number(start.slice(0, 4)), month: null, cut: false })

const B = "309 Morrison"
const MOR = { building: B, kind: "single" as const, upper_split_pct: null, short_term_share_pct: 25, shared_categories: ["Utilities", "Snow", "Lawn"], whole_property_id: "MW" }
const rent = (unit: string, amount: number, start: string, end: string | null = null): LongTermRent => ({ building: B, unit_label: unit, monthly_rent: amount, start_date: start, end_date: end })
const three = (amount: number, start: string, end: string | null = null) => ["Long-term unit 1", "Long-term unit 2", "Long-term unit 3"].map(u => rent(u, amount, start, end))
const stay = (property_id: string, arrival: string, departure: string, total: number, extra: Partial<CompareBooking> = {}): CompareBooking =>
  ({ property_id, arrival, departure, status: "confirmed", booking_type: "booking", is_block: false, total_amount: total, tax_total: 0, host_fees: 0, kept_revenue: null, ...extra })
const LEASE = stay("MM", "2025-04-01", "2025-10-31", 8000, { long_term: true })   // 213 nights, on the short-term unit's Monthly listing
const MEMBERS = ["MW", "MM"]
const own = (year: number, m: number | null, ins: number | null, tax: number | null): OwnershipCostRow =>
  ({ building: B, year, monthly_mortgage: m, mortgage_includes_escrow: false, annual_insurance: ins, annual_property_tax: tax })

// ── 1. Proration ────────────────────────────────────────────────────────────
function proration() {
  const full = longTermIncome(three(1000, "2024-01-01"), B, [], MEMBERS, P("2025-01-01", "2025-12-31"), false)
  check("prorate", "full year: 3 units x $1,000 x 12", 36000, full.total)
  const ytd = longTermIncome([rent("Long-term unit 1", 1200, "2026-01-01"), rent("Long-term unit 2", 0, "2026-01-01"), rent("Long-term unit 3", 0, "2026-01-01")], B, [], MEMBERS, P("2026-01-01", "2026-12-07"), false)
  check("prorate", "Jan 1 - Dec 7: $1,200 x (11 + 7/31) months", r2(1200 * (11 + 7 / 31)), ytd.total)
  const month = longTermIncome(three(930, "2026-01-01"), B, [], MEMBERS, { start: "2026-12-01", end: "2026-12-07", year: 2026, month: 12, cut: false }, false)
  check("prorate", "month view Dec 1-7: 7/31 of the rent per unit", r2(3 * 930 * 7 / 31), month.total)
  const mid = longTermIncome([rent("Long-term unit 1", 3100, "2025-03-16"), rent("Long-term unit 1", 0, "2025-01-01", "2025-03-15"), ...three(0, "2025-01-01").slice(1)], B, [], MEMBERS, P("2025-03-01", "2025-03-31"), false)
  check("prorate", "rent starting Mar 16: 16/31 of March", 1600, mid.total)
  const change = longTermIncome([rent("Long-term unit 1", 1000, "2025-01-01", "2025-06-30"), rent("Long-term unit 1", 1100, "2025-07-01"), ...three(0, "2025-01-01").slice(1)], B, [], MEMBERS, P("2025-01-01", "2025-12-31"), false)
  check("prorate", "rent change Jul 1: 6 x 1000 + 6 x 1100", 12600, change.total)
  const leap = longTermIncome(three(2900, "2024-01-01"), B, [], MEMBERS, P("2024-02-01", "2024-02-29"), false)
  check("prorate", "leap February is a full month", 8700, leap.total)
}

// ── 2. 100% versus the 25% share ────────────────────────────────────────────
function shares() {
  const exp = (category: string, amount: number) => ({ building: B, expense_date: "2025-02-15", source_year: 2025, amount, category, profit_group: "core" as const, unit_scope: "whole" as const })
  const EXP = [exp("Utilities", 4000), exp("Snow", 800), exp("Lawn", 400), exp("Cleaning", 600), exp("Property Tax", 999)]
  const units = buildUnits([{ id: "MW", name: "309 Morrison (Unit 1) - Weekly", parent_property_id: null, is_active: true }, { id: "MM", name: "309 Morrison (Unit 1) - Monthly", parent_property_id: "MW", is_active: true }], [MOR], [LEASE])
  const p = P("2025-01-01", "2025-12-31")
  const m = unitMetrics(units[0], [LEASE], EXP, MOR, p, "year")
  const bc = buildingCoreExpenses(EXP, MOR, p, "year")!
  check("share", "short-term (unit) expenses at 25% of utilities, snow, lawn + cleaning", r2((4000 + 800 + 400) * 0.25 + 600), m.coreExpenses)
  check("share", "building expenses at 100% (property tax left to ownership costs)", 5800, bc.total)
  check("share", "building utilities at 100%, the share kept alongside", "4000 1000", (c => `${c?.total} ${c?.shortTerm}`)(bc.byCategory.find(c => c.category === "Utilities")))
  const row = own(2025, 3000, 1650, 3717.83)
  const unit = ownershipForUnit(row, MOR, "whole", p), bld = buildingOwnership(row, MOR, p)
  check("share", "ownership costs: 25% for the unit, 100% for the building", `${r2(0.25 * (36000 + 1650 + 3717.83))} ${r2(36000 + 1650 + 3717.83)}`, `${unit.total} ${bld.total}`)
  check("share", "building ownership does not change the building's 25% setting", 25, MOR.short_term_share_pct)
  const bp = buildingProfit({ shortTermRevenue: 5000, channelFees: 300, subtractChannelFees: false, longTerm: longTermIncome(three(1000, "2024-01-01"), B, [], MEMBERS, p, false), coreExpensesTotal: bc.total, ownership: bld })
  check("share", "profit before = income - building expenses", r2(5000 + 36000 - 5800), bp.profitBefore)
  check("share", "profit after = before - ownership at 100%", r2(5000 + 36000 - 5800 - bld.total!), bp.profitAfter)
  const fees = buildingProfit({ shortTermRevenue: 5000, channelFees: 300, subtractChannelFees: true, longTerm: longTermIncome(three(1000, "2024-01-01"), B, [], MEMBERS, p, false), coreExpensesTotal: bc.total, ownership: bld })
  check("share", "channel fees subtracted only when switched on", r2(5000 + 36000 - 5800 - 300), fees.profitBefore)
}

// ── 3. The flagged long-term stay ───────────────────────────────────────────
function flagged() {
  const p = P("2025-01-01", "2025-12-31")
  const units = buildUnits([{ id: "MW", name: "309 Morrison (Unit 1) - Weekly", parent_property_id: null, is_active: true }, { id: "MM", name: "309 Morrison (Unit 1) - Monthly", parent_property_id: "MW", is_active: true }], [MOR], [LEASE])
  const SHORT = stay("MW", "2025-01-10", "2025-01-15", 500)
  const BK = [LEASE, SHORT]
  const rents = three(1000, "2024-01-01")
  for (const on of [false, true]) {
    const m = unitMetrics(units[0], BK, [], MOR, p, "year", { includeLongTerm: on })
    const lt = longTermIncome(rents, B, BK, units[0].memberIds, p, on)
    const total = r2(m.revenue + lt.total!)
    check("flagged", `switch ${on ? "on" : "off"}: short-term revenue`, on ? 8500 : 500, m.revenue)
    check("flagged", `switch ${on ? "on" : "off"}: lease in long-term rent`, on ? 0 : 8000, lt.flaggedAmount)
    check("flagged", `switch ${on ? "on" : "off"}: total income counts the lease once`, 500 + 8000 + 36000, total)
  }
  // A rent entered for the short-term unit over the lease is skipped on the nights the lease covers (Apr 1 - Oct 30).
  const dup = longTermIncome([...rents, rent("Short-term unit", 1200, "2025-04-01", "2025-10-31")], B, BK, MEMBERS, p, false)
  const st = dup.units.find(u => u.unit === "Short-term unit")!
  check("flagged", "short-term unit rent on the lease's nights: 213 skipped, only Oct 31 counted", `213 ${r2(1200 / 31)}`, `${st.skippedDays} ${st.amount}`)
  check("flagged", "so the lease counts once: total = rents + lease + 1 day", r2(36000 + 8000 + 1200 / 31), dup.total)
  // Same dates on a long-term unit (another apartment) are not skipped.
  const other = longTermIncome([rent("Long-term unit 1", 1000, "2025-04-01", "2025-10-31"), rent("Long-term unit 1", 0, "2025-01-01", "2025-03-31"), rent("Long-term unit 1", 0, "2025-11-01"), ...rents.slice(1)], B, BK, MEMBERS, p, false)
  check("flagged", "a long-term unit on the same dates is another unit: counted", r2(7000 + 24000 + 8000), other.total)
  // Part of the lease in a cut period: Jan 1 - Jun 30 = 91 nights of 213
  const ytd = longTermIncome(three(0, "2024-01-01"), B, BK, MEMBERS, P("2025-01-01", "2025-06-30"), false)
  check("flagged", "lease prorated by nights in the period (91 of 213)", r2(8000 * 91 / 213), ytd.flaggedAmount)
  check("flagged", "a flagged stay on another building's unit is ignored", 0, longTermIncome(three(0, "2024-01-01"), B, [{ ...LEASE, property_id: "OTHER" }], MEMBERS, p, false).flaggedAmount)
  check("flagged", "an unflagged stay is never long-term rent", 0, longTermIncome(three(0, "2024-01-01"), B, [{ ...LEASE, long_term: false }], MEMBERS, p, false).flaggedAmount)
}

// ── 4. Missing data ─────────────────────────────────────────────────────────
function missing() {
  const p = P("2025-01-01", "2025-12-31")
  const none = longTermIncome([], B, [LEASE], MEMBERS, p, false)
  check("missing", "no rents: total null, all three units not entered", "null Long-term unit 1,Long-term unit 2,Long-term unit 3", `${none.total} ${none.missingUnits.join()}`)
  const gap = longTermIncome([...three(1000, "2025-01-01").slice(0, 2), rent("Long-term unit 3", 1000, "2025-03-01")], B, [], MEMBERS, p, false)
  check("missing", "a gap (unit 3 starts Mar 1): unit 3 not entered, 59 days missing", "null 59 null", `${gap.units[2].amount} ${gap.units[2].missingDays} ${gap.total}`)
  check("missing", "the other units still show their rent", "12000 12000", `${gap.units[0].amount} ${gap.units[1].amount}`)
  const vacant = longTermIncome(three(0, "2025-01-01"), B, [], MEMBERS, p, false)
  check("missing", "0 rent = vacant: entered, total 0", 0, vacant.total)
  check("missing", "the short-term unit never needs a rent", false, vacant.units.some(u => u.unit === "Short-term unit"))
  const ownMissing = buildingOwnership(own(2025, null, 1650, 3717.83), MOR, p)
  const bp = buildingProfit({ shortTermRevenue: 500, channelFees: 0, subtractChannelFees: false, longTerm: vacant, coreExpensesTotal: 1000, ownership: ownMissing })
  check("missing", "mortgage missing: profit before shown, after null", "-500 null", `${bp.profitBefore} ${bp.profitAfter}`)
  check("missing", "and listed as incomplete", "ownership costs not entered: mortgage", bp.incomplete.join("; "))
  const noRent = buildingProfit({ shortTermRevenue: 500, channelFees: 0, subtractChannelFees: false, longTerm: none, coreExpensesTotal: 1000, ownership: buildingOwnership(own(2025, 0, 1650, 3717.83), MOR, p) })
  check("missing", "rent missing: total income and both profits null (not a partial number)", "null null null", `${noRent.totalIncome} ${noRent.profitBefore} ${noRent.profitAfter}`)
  check("missing", "no ownership row for the year: all three not entered", "mortgage,insurance,property tax", buildingOwnership(undefined, MOR, p).missing.join())
  const noExp = buildingProfit({ shortTermRevenue: 500, channelFees: 0, subtractChannelFees: false, longTerm: vacant, coreExpensesTotal: null, ownership: buildingOwnership(own(2025, 0, 0, 0), MOR, p) })
  check("missing", "no building expenses: no profit, listed", "null no building expenses in this period", `${noExp.profitBefore} ${noExp.incomplete.join()}`)
}

// ── 5. Entering rents ───────────────────────────────────────────────────────
function entering() {
  const base = { building: B, unit_label: "Long-term unit 1", monthly_rent: "1,250", start_date: "2025-01-01", end_date: null, note: " " }
  const ok = validateRent(base, [])
  check("enter", "valid rent: amount parsed, empty note dropped", "1250 null", `${ok.row?.monthly_rent} ${ok.row?.note}`)
  check("enter", "a tenant name as unit is refused", true, /unit labels only/.test(validateRent({ ...base, unit_label: "John Smith" }, []).error ?? ""))
  check("enter", "negative rent refused", true, !!validateRent({ ...base, monthly_rent: "-5" }, []).error)
  check("enter", "empty rent refused", true, !!validateRent({ ...base, monthly_rent: "" }, []).error)
  check("enter", "end before start refused", true, /before the start/.test(validateRent({ ...base, end_date: "2024-12-31" }, []).error ?? ""))
  const stored = [{ ...rent("Long-term unit 1", 1000, "2024-01-01", null), id: "a" }]
  check("enter", "overlap with a running rent refused", true, /Overlaps/.test(validateRent(base, stored).error ?? ""))
  check("enter", "after ending the old rent the day before: accepted", true, !!validateRent(base, [{ ...stored[0], end_date: "2024-12-31" }]).row)
  check("enter", "editing a rent does not clash with itself", true, !!validateRent({ ...base, id: "a" }, stored).row)
  check("enter", "another unit on the same dates is fine", true, !!validateRent({ ...base, unit_label: "Long-term unit 2" }, stored).row)
}

// ── 6. The migration ────────────────────────────────────────────────────────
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
  await db.exec(`INSERT INTO expense_buildings (building, kind, short_term_share_pct) VALUES ('${B}', 'single', 25) ON CONFLICT (building) DO NOTHING`)
  const MIG = readFileSync(join(MIGS, NEW), "utf8")
  await db.exec(MIG)
  const q = async (sql: string) => (await db.query(sql)).rows as any[]
  check("db", "table created empty", 0, (await q("SELECT count(*)::int n FROM long_term_rents"))[0].n)
  const ins = (unit: string, start: string, end: string | null, amt = 1000) =>
    db.query(`INSERT INTO long_term_rents (building, unit_label, monthly_rent, start_date, end_date) VALUES ('${B}', '${unit}', ${amt}, '${start}', ${end ? `'${end}'` : "NULL"})`).then(() => "ok", () => "refused")
  check("db", "a labelled unit is accepted", "ok", await ins("Long-term unit 1", "2025-01-01", null))
  check("db", "several rows per unit (rent changes)", "ok", await ins("Long-term unit 1", "2024-01-01", "2024-12-31"))
  check("db", "a tenant name as unit is refused", "refused", await ins("Jane Doe apt", "2025-01-01", null))
  check("db", "end before start is refused", "refused", await ins("Long-term unit 2", "2025-02-01", "2025-01-01"))
  check("db", "negative rent is refused", "refused", await ins("Long-term unit 2", "2025-01-01", null, -1))
  check("db", "an unknown building is refused", "refused", await db.query(`INSERT INTO long_term_rents (building, unit_label, monthly_rent, start_date) VALUES ('Nowhere', 'Long-term unit 1', 1, '2025-01-01')`).then(() => "ok", () => "refused"))
  check("db", "the visible view lists the rows", 2, (await q("SELECT count(*)::int n FROM visible_long_term_rents"))[0].n)
  const again = await db.exec(MIG).then(() => "ok", (e: Error) => e.message)
  check("db", "applies twice, rows kept", "ok 2", `${again} ${(await q("SELECT count(*)::int n FROM long_term_rents"))[0].n}`)
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`SET ROLE ${role}`)
    const r = await db.query("SELECT * FROM long_term_rents").then((x: any) => `rows ${x.rows.length}`, () => "denied")
    const w = await db.query(`INSERT INTO long_term_rents (building, unit_label, monthly_rent, start_date) VALUES ('${B}', 'Long-term unit 3', 1, '2025-01-01')`).then(() => "written", () => "refused")
    await db.exec("RESET ROLE")
    check("db", `${role} (not admin): cannot read or write`, true, (r === "denied" || r === "rows 0") && w === "refused")
  }
  await db.close()
}

// ── 7. The pages ────────────────────────────────────────────────────────────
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
  const req = createRequire(join(ROOT, "package.json"))
  const act = req.resolve(join(ROOT, "app/actions/long-term-rents.ts"))
  req.cache[act] = { id: act, filename: act, loaded: true, exports: { saveLongTermRent: async () => ({ ok: true, id: "x" }), endLongTermRent: async () => ({ ok: true }) } } as any
  const warn = console.warn; console.warn = () => {}
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { CompareClient } = await import("../components/compare/compare-client")
  const { LongTermRentsTab } = await import("../components/settings/long-term-rents-tab")
  const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
  const $ = (sel: string, el: ParentNode = document) => el.querySelector(sel)
  let root: any = null
  const mount = async (el: unknown) => {
    if (root) await React.act(async () => root.unmount())
    document.body.innerHTML = ""; const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host)
    await React.act(async () => { root.render(el as any) })
  }
  const setSel = async (s: HTMLSelectElement, v: string) => { await React.act(async () => { const set = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!; set.call(s, v); s.dispatchEvent(new dom.window.Event("change", { bubbles: true })) }) }

  const PROPS = [
    { id: "MW", name: "309 Morrison (Unit 1) - Weekly", parent_property_id: null, is_active: true },
    { id: "MM", name: "309 Morrison (Unit 1) - Monthly", parent_property_id: "MW", is_active: true },
  ]
  const BOOKINGS = [LEASE, stay("MW", "2025-01-10", "2025-01-15", 500), stay("MW", "2024-06-10", "2024-06-15", 400)]
  const e = (date: string, category: string, amount: number) => ({ building: B, expense_date: date, source_year: Number(date.slice(0, 4)), amount, category, profit_group: "core", unit_scope: "whole" })
  const EXPENSES = [e("2025-02-01", "Utilities", 4000), e("2025-02-01", "Cleaning", 600), e("2024-02-01", "Utilities", 2000)]
  const OWN = [own(2025, 3000, 1650, 3717.83)]   // 2024 not entered
  const RENTS = three(1000, "2025-01-01")          // 2024 not entered
  const props = (rents: LongTermRent[]) => ({ bookings: BOOKINGS, properties: PROPS, buildings: [MOR], expenses: EXPENSES, today: "2026-12-08", ownership: OWN, rents })
  const openMorrison = async () => {
    const sel = [...document.querySelectorAll("select")] as HTMLSelectElement[]
    await setSel(sel[0], "2025"); await setSel(document.querySelectorAll("select")[1] as HTMLSelectElement, "2024")
    await React.act(async () => { ($('tr[data-unit="Morrison"]') as HTMLElement).click() })
  }
  const metricRows = () => [...document.querySelectorAll("[data-testid=unit-detail] tr[data-metric]")].map(r => text(r)).join(" | ")

  await mount(React.createElement(CompareClient as any, props([])))
  await openMorrison()
  const shortTermWithout = metricRows()
  await mount(React.createElement(CompareClient as any, props(RENTS)))
  await openMorrison()
  check("ui", "short-term (25% share) table unchanged by the whole-building view", shortTermWithout, metricRows())
  const wb = $("[data-testid=whole-building]")
  check("ui", "whole-building section shown for Morrison", true, !!wb)
  const cell = (line: string, col: number) => text(wb?.querySelector(`tr[data-line="${line}"]`)?.children[col])
  check("ui", "2025 short-term revenue excludes the lease (switch off)", "$500", cell("shortTermRevenue", 1))
  check("ui", "2025 long-term rent = 36,000 rents + 8,000 lease", "$44,000", cell("longTermRent", 1))
  check("ui", "the lease is its own line", "$8,000", cell("flaggedStay", 1))
  check("ui", "2025 total building income", "$44,500", cell("totalIncome", 1))
  check("ui", "building expenses at 100%", "$4,600", cell("coreExpenses", 1))
  check("ui", "utilities at 100% ($4,000, not $1,000)", "$4,000", cell("cat-Utilities", 1))
  check("ui", "ownership costs at 100%", `$${Math.round(36000 + 1650 + 3717.83).toLocaleString("en-US")}`, cell("ownership", 1))
  check("ui", "profit before ownership costs", "$39,900", cell("profitBefore", 1))
  check("ui", "profit after ownership costs", `-$${Math.round(36000 + 1650 + 3717.83 - 39900).toLocaleString("en-US")}`, cell("profitAfter", 1).replace("−", "-"))
  check("ui", "2024: rents not entered", "not entered", cell("longTermRent", 2))
  check("ui", "2024: total income and profits incomplete, not a number", "incomplete|incomplete|incomplete", ["totalIncome", "profitBefore", "profitAfter"].map(l => cell(l, 2)).join("|"))
  check("ui", "2024: ownership not entered", "not entered", cell("ownership", 2))
  check("ui", "section labelled incomplete with reasons", true, !!$("[data-testid=building-incomplete]") && /2024: rent not entered: Long-term unit 1, Long-term unit 2, Long-term unit 3/.test(text($("[data-testid=building-missing]"))))

  await React.act(async () => { ($("[data-testid=include-long-term]") as HTMLInputElement).click() })
  check("ui", "switch on: lease moves to short-term revenue", "$8,500", cell("shortTermRevenue", 1))
  check("ui", "switch on: long-term rent without the lease", "$36,000", cell("longTermRent", 1))
  check("ui", "switch on: same total building income", "$44,500", cell("totalIncome", 1))

  // A building at 100% short-term has no whole-building section
  await mount(React.createElement(CompareClient as any, { ...props(RENTS), buildings: [{ ...MOR, short_term_share_pct: 100 }] }))
  await openMorrison()
  check("ui", "no section for a building that is all short-term", false, !!$("[data-testid=whole-building]"))

  // Settings tab
  await mount(React.createElement(LongTermRentsTab as any, { building: B, today: "2026-12-08", rows: [{ id: "a", building: B, unit_label: "Long-term unit 2", monthly_rent: 950, start_date: "2025-01-01", end_date: null, note: null }] }))
  check("settings", "units with no rent listed", "No rent entered: Long-term unit 1, Long-term unit 3.", text($("[data-testid=rents-missing]")))
  check("settings", "marker on each unit without rent", 2, document.querySelectorAll("[data-testid=unit-no-rent]").length)
  check("settings", "running rent shown with End rent", true, (t => t.includes("$950.00/month") && t.includes("2025-01-01 to now") && t.includes("running"))(text($('[data-unit="Long-term unit 2"] [data-testid=rent-line]'))) && !!$('[data-unit="Long-term unit 2"] [data-testid=rent-end]'))
  await React.act(async () => { ($('[data-unit="Long-term unit 1"] [data-testid=rent-add]') as HTMLElement).click() })
  check("settings", "Add rent opens a form for the unit", true, !!$('[data-unit="Long-term unit 1"] [data-testid=rent-form]'))
  await React.act(async () => root.unmount())
  console.warn = warn
}

async function main() {
  proration()
  shares()
  flagged()
  missing()
  entering()
  await migration()
  await pages()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-building: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
