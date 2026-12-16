// Run: npx tsx scripts/check-long-term-tenants.tsx
//
// Long-term tenant flag (booking_overrides.is_long_term, migration 20261208000001) on the Compare page:
//   1. lib/compare.ts: a flagged stay is left out of revenue, nights, ADR and channel fees by default, and its nights
//      are taken out of the available nights too (occupancy); with includeLongTerm everything counts as before
//   2. the real Compare client in a browser-like DOM (jsdom): the note, "Include long-term tenants",
//      "Show inactive units", and the portfolio totals following both switches
//   3. the migration on throwaway Postgres (PGlite, every migration in order): the table, admin-only access,
//      the visible view, and a sync-style upsert of the booking leaving the flag alone; no sync code touches it
//   4. scripts/flag-long-term-tenant.ts: refuses anything but the expected Morrison lease, and writes one row only
// No network.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { buildUnits, comparePeriods, portfolioMetrics, unitMetrics, type CompareBooking } from "../lib/compare"
import { flagSql, mismatch, MORRISON_LEASE } from "./flag-long-term-tenant"

const ROOT = join(__dirname, "..")
const MIGS = join(ROOT, "supabase/migrations")
const JSDOM_VERSION = "25.0.1"
const PGLITE = "0.3.14"

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// Morrison: a 2025 lease Apr 1 - Oct 31 (213 nights, $8,000, no tax) and short stays; one guest stay overlaps the
// lease's last 2 nights (Oct 29-31) so those nights must count once and stay available.
const stay = (property_id: string, arrival: string, departure: string, total: number, extra: Partial<CompareBooking> = {}): CompareBooking =>
  ({ property_id, arrival, departure, status: "confirmed", booking_type: "booking", is_block: false, total_amount: total, tax_total: 0, host_fees: 10, kept_revenue: null, ...extra })
const BOOKINGS: CompareBooking[] = [
  stay("MM", "2025-04-01", "2025-10-31", 8000, { long_term: true, host_fees: 245 }),
  stay("MW", "2025-01-10", "2025-01-15", 500),
  stay("MW", "2025-10-29", "2025-11-05", 700),
  stay("MW", "2026-02-01", "2026-02-11", 1000),
  stay("PO", "2025-03-01", "2025-03-11", 1500),        // Polonia, inactive
  stay("J",  "2025-05-01", "2025-05-08", 1400),
  stay("J",  "2026-05-01", "2026-05-08", 1600),
]
const PROPS = [
  { id: "MW", name: "309 Morrison (Unit 1) - Weekly",  parent_property_id: null, is_active: true },
  { id: "MM", name: "309 Morrison (Unit 1) - Monthly", parent_property_id: "MW", is_active: true },
  { id: "PO", name: "312 Polonia", parent_property_id: null, is_active: false },
  { id: "J",  name: "2313 Jefferson", parent_property_id: null, is_active: true },
]

// ── 1. The math ─────────────────────────────────────────────────────────────
function math() {
  const units = buildUnits(PROPS, [], BOOKINGS)
  const mor = units.find(u => u.id === "MW")!
  const cmp = comparePeriods("year", { year: 2026, compareYear: 2025 }, "2026-12-07")
  const p25 = cmp.previous   // Jan 1 - Dec 7 2025
  const off = unitMetrics(mor, BOOKINGS, [], null, p25, "year")
  const on  = unitMetrics(mor, BOOKINGS, [], null, p25, "year", { includeLongTerm: true })

  check("math", "default: revenue without the lease", "1200", off.revenue)
  check("math", "default: nights without the lease (5 + 7)", 12, off.nights)
  check("math", "default: channel fees without the lease", "20", off.channelFees)
  check("math", "default: ADR = 1200 / 12", "100", off.adr)
  check("math", "default: 1 stay excluded, 211 nights (2 nights also booked by a guest stay)", "1 211", `${off.excludedStays} ${off.excludedNights}`)
  // Operating days Jan 10 (first booking) to Dec 7 = 332; minus 211 leased nights = 121
  check("math", "default: available nights lose the leased nights", "121", off.availableNights)
  check("math", "default: occupancy = 12 / 121", (12 / 121 * 100).toFixed(2), off.occupancy?.toFixed(2))
  check("math", "included: revenue with the lease", "9200", on.revenue)
  check("math", "included: nights 5 + 213 + 7 - 2 overlap = 223", 223, on.nights)
  check("math", "included: available nights unchanged, nothing excluded", "332 0", `${on.availableNights} ${on.excludedStays}`)
  check("math", "2026 untouched by the flag", "1000 10", (m => `${m.revenue} ${m.nights}`)(unitMetrics(mor, BOOKINGS, [], null, cmp.current, "year")))
  const lease = unitMetrics(mor, BOOKINGS.filter(b => b.long_term), [], null, p25, "year")
  check("math", "a unit with only a lease has no data (left out of totals)", "false 0", `${lease.hasBookings} ${lease.revenue}`)
  const port = portfolioMetrics(units.map(u => unitMetrics(u, BOOKINGS, [], null, p25, "year")))
  check("math", "portfolio: revenue 1200 + 1500 + 1400, 1 stay excluded", "4100 1", `${port.revenue} ${port.excludedStays}`)
}

// ── 2. The page ─────────────────────────────────────────────────────────────
async function page() {
  const dir = join(tmpdir(), `fcch-jsdom-${JSDOM_VERSION}`)
  if (!existsSync(join(dir, "node_modules/jsdom/package.json"))) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" jsdom@${JSDOM_VERSION}`, { stdio: "inherit" })
  }
  const { JSDOM } = createRequire(join(dir, "node_modules", "_.js"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true })
  const g: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, getComputedStyle: dom.window.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  }
  for (const [k, v] of Object.entries(g)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  const warn = console.warn; console.warn = () => {}
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { CompareClient } = await import("../components/compare/compare-client")
  const host = document.createElement("div"); document.body.appendChild(host)
  const root = createRoot(host)
  await React.act(async () => { root.render(React.createElement(CompareClient as any, { bookings: BOOKINGS, properties: PROPS, buildings: [], expenses: [], today: "2026-12-07" })) })

  const $    = (sel: string) => document.querySelector(sel) as HTMLElement | null
  const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
  const port = () => $("[data-testid=portfolio]")
  const cell = (metric: string, col: number) => text(port()?.querySelector(`tr[data-metric="${metric}"]`)?.children[col] ?? null)
  const units = () => (text(port()).match(/(\d+) units/) ?? [])[1]
  const toggle = async (id: string) => { await React.act(async () => { ($(`[data-testid=${id}]`) as HTMLInputElement).click() }) }

  check("page", "switches: long-term off, inactive on (defaults)", "false true", `${($("[data-testid=include-long-term]") as HTMLInputElement)?.checked} ${($("[data-testid=show-inactive]") as HTMLInputElement)?.checked}`)
  check("page", "note says 1 long-term stay excluded", true, /^1 long-term stay excluded/.test(text($("[data-testid=long-term-note]"))))
  check("page", "3 units (inactive Polonia shown)", "3 true", `${units()} ${!!document.querySelector('tr[data-unit="312 Polonia"]')}`)
  const revOff = cell("revenue", 2)   // columns: label, this period (2026), earlier period (2025), change, %
  check("page", "portfolio 2025 revenue without the lease: $4,100", true, revOff === "$4,100")

  await toggle("include-long-term")
  check("page", "include on: no note", null, $("[data-testid=long-term-note]"))
  check("page", "include on: 2025 revenue now with the lease: $12,100", true, cell("revenue", 2) === "$12,100")

  await toggle("include-long-term")
  await toggle("show-inactive")
  check("page", "inactive off: 2 units", "2", units())
  check("page", "inactive off: Polonia's row gone", false, !!document.querySelector('tr[data-unit="312 Polonia"]'))
  check("page", "inactive off: portfolio 2025 revenue drops Polonia's $1,500: $2,600", true, cell("revenue", 2) === "$2,600" && cell("revenue", 1) === "$2,600")
  await React.act(async () => root.unmount())
  console.warn = warn
}

// ── 3. The migration and the sync ───────────────────────────────────────────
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
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;`)
  const files = readdirSync(MIGS).filter(x => x.endsWith(".sql") && !/thermostat_scheduler|ownerrez_sync_schedule|guest_feedback_schedule/.test(x)).sort()
  check("db", "the booking_overrides migration is applied", true, files.includes("20261208000001_booking_overrides.sql"))
  for (const f of files) await db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  const again = await db.exec(readFileSync(join(MIGS, "20261208000001_booking_overrides.sql"), "utf8")).then(() => "ok", (e: Error) => e.message)
  check("db", "applies twice", "ok", again)

  const owner = "00000000-0000-0000-0000-000000000001"
  await db.query("INSERT INTO auth.users (id, email) VALUES ($1, 'a@x')", [owner])
  await db.query("INSERT INTO properties (id, owner_id, external_name, ownerrez_id) VALUES ('10000000-0000-0000-0000-000000000001', $1, 'Morrison Monthly', '900'), ('10000000-0000-0000-0000-000000000002', $1, 'Hidden', '901')", [owner])
  await db.exec("UPDATE properties SET is_hidden = true WHERE ownerrez_id = '901'")
  const bk = (await db.query(`INSERT INTO bookings (property_id, ownerrez_id, arrival, departure, total_amount, status, booking_type)
    VALUES ('10000000-0000-0000-0000-000000000001', '13183514', '2025-04-01', '2025-10-31', 8000, 'confirmed', 'booking'),
           ('10000000-0000-0000-0000-000000000002', '555', '2025-04-01', '2025-04-05', 100, 'confirmed', 'booking') RETURNING id`)).rows as { id: string }[]
  await db.exec(flagSql(bk[0].id))
  await db.exec(flagSql(bk[1].id))
  await db.exec(flagSql(bk[0].id))   // twice: still one row
  check("db", "flag written once per booking", "1 true", (r => `${r.n} ${r.f}`)((await db.query(`SELECT count(*)::int n, bool_and(is_long_term) f FROM booking_overrides WHERE booking_id = $1`, [bk[0].id])).rows[0] as any))

  // The OwnerRez sync upserts bookings by ownerrez_id (lib/sync/ownerrez.ts): same booking row, new values.
  await db.exec(`INSERT INTO bookings (property_id, ownerrez_id, arrival, departure, total_amount, status, booking_type)
    VALUES ('10000000-0000-0000-0000-000000000001', '13183514', '2025-04-01', '2025-10-31', 8100, 'confirmed', 'booking')
    ON CONFLICT (ownerrez_id) DO UPDATE SET total_amount = EXCLUDED.total_amount, updated_at = now()`)
  const after = (await db.query(`SELECT b.id = $1 AS same_id, b.total_amount::int amt, o.is_long_term FROM bookings b JOIN booking_overrides o ON o.booking_id = b.id WHERE b.ownerrez_id = '13183514'`, [bk[0].id])).rows[0] as any
  check("db", "after a sync upsert: same booking, new amount, flag still on", "true 8100 true", `${after?.same_id} ${after?.amt} ${after?.is_long_term}`)
  check("db", "visible view leaves out hidden properties' overrides", "1", (await db.query("SELECT count(*)::int n FROM visible_booking_overrides")).rows[0].n)

  for (const role of ["anon", "authenticated"]) {
    await db.exec(`SET ROLE ${role}`)
    const r = await db.query("SELECT * FROM booking_overrides").then((x: any) => `rows ${x.rows.length}`, () => "denied")
    const w = await db.query(`INSERT INTO booking_overrides (booking_id, is_long_term) VALUES ('${bk[1].id}', true)`).then(() => "written", () => "refused")
    await db.exec("RESET ROLE")
    check("db", `${role} (not admin): cannot read or write`, true, (r === "denied" || r === "rows 0") && w === "refused")
  }
  const del = await db.query("DELETE FROM bookings WHERE id = $1", [bk[0].id]).then(async () => (await db.query("SELECT count(*)::int n FROM booking_overrides WHERE booking_id = $1", [bk[0].id])).rows[0].n)
  check("db", "deleting a booking removes its override", 0, del)
  await db.close()

  // No sync or integration code knows the table.
  const walk = (d: string): string[] => readdirSync(d).flatMap(n => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p] })
  const syncFiles = ["lib/sync", "lib/integrations", "app/api/sync"].flatMap(d => walk(join(ROOT, d)))
  check("sync", "no sync code mentions booking_overrides", "none", syncFiles.filter(f => readFileSync(f, "utf8").includes("booking_overrides")).join(",") || "none")
}

// ── 4. The flag script ──────────────────────────────────────────────────────
function script() {
  const ok = { id: "f2f2f2f2-0000-4000-8000-000000000000", ownerrez_id: "13183514", listing: MORRISON_LEASE.listing, arrival: "2025-04-01", departure: "2025-10-31", total_amount: 8000, tax_total: 0, listing_site: null, status: "confirmed" }
  check("script", "the expected lease matches", null, mismatch(ok))
  check("script", "missing booking refused", true, /no booking/.test(mismatch(undefined) ?? ""))
  check("script", "different dates refused", true, /dates/.test(mismatch({ ...ok, departure: "2025-11-30" }) ?? ""))
  check("script", "a booking with a source refused", true, /source/.test(mismatch({ ...ok, listing_site: "Airbnb" }) ?? ""))
  check("script", "a booking with tax refused", true, /tax/.test(mismatch({ ...ok, tax_total: 44 }) ?? ""))
  check("script", "writes booking_overrides only", true, /^INSERT INTO booking_overrides/.test(flagSql(ok.id)) && !/\bbookings\b/.test(flagSql(ok.id).replace("booking_overrides", "")))
  check("script", "refuses a non-id", true, (() => { try { flagSql("1; DROP TABLE x"); return false } catch { return true } })())
}

async function main() {
  math()
  await page()
  await database()
  script()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-long-term-tenants: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
