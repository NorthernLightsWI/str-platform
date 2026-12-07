// Run: npx tsx scripts/check-cleaner-dashboard.tsx
//
// Renders the real Cleaner Dashboard page (app/(dashboard)/operations/cleaner-dashboard/page.tsx) in a
// browser-like DOM (jsdom) against an in-memory database, with the clock fixed at Sun Dec 6 2026, 12:00 PM Central:
//   - Needs attention: an un-cleaned checkout from today and one from last month (oldest first, waiting time),
//     a cleaned one and one whose next guest is already in are not listed, nothing older than the look-back
//   - Upcoming: a checkout later today, a same-day turnover with its window, an arrival this week,
//     departures in 20 and 80 days, "No next booking", the counts for every range, the range selector
//   - each property's own times; a property with no property_operational_info row gets 3:00 PM / 10:00 AM
//   - grouped listings shown once, inactive and hidden properties left out, the property filter
//   - "Mark as Clean" still calls the same action with the same arguments
//   - a failed query shows an error (never "All caught up!" or an empty list), and is logged
//   - the check-in/out times failing (error or exception) falls back to defaults and still shows the tasks
// No network. jsdom is installed into the OS temp folder.

import { execSync } from "child_process"
import { existsSync, mkdirSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { FakeSupabase } from "./lib/fake-supabase"

const ROOT = join(__dirname, "..")
const JSDOM_VERSION = "25.0.1"
const NOW = Date.parse("2026-12-06T18:00:00Z")   // Sun Dec 6 2026, 12:00 PM Central

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── Fixed clock ─────────────────────────────────────────────────────────────
const RealDate = Date
class FixedDate extends RealDate {
  constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(NOW) }
  static now() { return NOW }
}
;(globalThis as any).Date = FixedDate

// ── Fixtures ────────────────────────────────────────────────────────────────
function fixtures(db: FakeSupabase) {
  const prop = (id: string, name: string, extra: Record<string, unknown> = {}) =>
    db.add("properties", { id, external_name: name, internal_name: name, city: "Stevens Point", state: "WI", is_active: true, is_hidden: false, parent_property_id: null, ...extra })
  const stay = (id: string, property_id: string, arrival: string, departure: string, guest_name: string) =>
    db.add("bookings", { id, property_id, arrival, departure, guest_name, status: "confirmed", is_block: false })

  prop("alpha", "Alpha")                          // no property_operational_info row -> app defaults
  prop("bravo", "Bravo")                          // own times: check-in 4:00 PM, checkout 1:00 PM
  prop("charlie", "Charlie")
  prop("delta", "Delta")
  prop("echo", "Echo")
  prop("fox", "Foxtrot - Weekly")                 // group: Weekly (parent) + Monthly (child), one unit
  prop("fox-m", "Foxtrot - Monthly", { parent_property_id: "fox" })
  prop("golf", "Golf", { is_active: false })      // inactive: never listed
  prop("hotel", "Hotel", { is_hidden: true })     // hidden: never listed
  prop("india", "India")

  for (const id of ["bravo", "charlie", "delta", "echo", "fox", "fox-m", "india"]) {
    db.add("property_operational_info", { property_id: id, check_in_time: id === "bravo" ? "16:00:00" : "15:00:00", check_out_time: id === "bravo" ? "13:00:00" : "10:00:00" })
  }
  db.add("app_settings", { key: "default_checkin_time",  value: "15:00:00" })
  db.add("app_settings", { key: "default_checkout_time", value: "10:00:00" })

  stay("a1", "alpha", "2026-12-01", "2026-12-06", "Ann")      // checked out today 10:00 AM, not cleaned -> attention
  stay("a2", "alpha", "2026-12-06", "2026-12-09", "Abe")      // same-day: arrives today 3:00 PM; leaves Dec 9, no next
  stay("b1", "bravo", "2026-12-04", "2026-12-06", "Bea")      // checks out later today 1:00 PM
  stay("b2", "bravo", "2026-12-06", "2026-12-12", "Bo")       // same-day turnover, check-in 4:00 PM (3h window); leaves Dec 12
  stay("c0", "charlie", "2026-11-20", "2026-11-25", "Cal")    // cleaned afterwards
  stay("c1", "charlie", "2026-12-08", "2026-12-11", "Cy")     // arrival this week
  stay("d0", "delta", "2026-11-10", "2026-11-15", "Dee")      // last month, never cleaned -> attention (oldest)
  stay("d1", "delta", "2026-12-20", "2026-12-26", "Don")      // departs in 20 days
  stay("e1", "echo", "2027-02-20", "2027-02-24", "Eve")       // departs in 80 days
  stay("f0", "fox", "2026-11-20", "2026-11-25", "Fay")        // not cleaned, but the next guest is already in
  stay("f1", "fox-m", "2026-12-01", "2026-12-10", "Flo")      // current stay on the Monthly listing
  stay("g1", "golf", "2026-12-01", "2026-12-07", "Gus")
  stay("h1", "hotel", "2026-12-01", "2026-12-07", "Hal")
  stay("i0", "india", "2026-09-01", "2026-09-05", "Ivy")      // outside the 60-day look-back
  db.add("bookings", { id: "x1", property_id: "echo", arrival: "2026-12-01", departure: "2026-12-03", guest_name: "X", status: "cancelled", is_block: false })
  db.add("bookings", { id: "x2", property_id: "echo", arrival: "2026-11-28", departure: "2026-12-02", guest_name: null, status: "confirmed", is_block: true })

  db.add("cleaning_records", { property_id: "charlie", booking_id: null, scheduled_date: "2026-11-25", completed_at: "2026-11-25T20:00:00Z", status: "completed" })
  db.add("cleaning_records", { id: "rec-alpha", property_id: "alpha", booking_id: null, scheduled_date: "2026-12-06", notes: "Towels low", status: "in_progress" })
}

// ── Module stand-ins: database clients and the cleaning actions ─────────────
type Mode = { failTable?: string; timesError?: boolean; timesThrow?: boolean }
const actionCalls: unknown[][] = []
let db = new FakeSupabase()
let mode: Mode = {}

function failing(db: FakeSupabase, failTable?: string, message = "permission denied") {
  return {
    from(name: string) {
      if (name !== failTable) return db.from(name)
      const q: any = new Proxy({}, { get: (_t, k) => k === "then" ? (res: any) => res({ data: null, error: { message } }) : () => q })
      return q
    },
  }
}

function stub(file: string, exports: Record<string, unknown>) {
  const req = createRequire(join(ROOT, "package.json"))
  const resolved = req.resolve(join(ROOT, file))
  req.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports } as any
}

async function main() {
  const dir = join(tmpdir(), `fcch-jsdom-${JSDOM_VERSION}`)
  if (!existsSync(join(dir, "node_modules/jsdom/package.json"))) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" jsdom@${JSDOM_VERSION}`, { stdio: "inherit" })
  }
  const { JSDOM } = createRequire(join(dir, "node_modules", "_.js"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true })
  const g: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(g)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })

  stub("lib/supabase/server.ts", { createClient: async () => failing(db, mode.failTable) })
  stub("lib/supabase/admin.ts", {
    createAdminClient: () => {
      if (mode.timesThrow) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set")
      return mode.timesError ? failing(db, "visible_property_operational_info", "timeout") : db
    },
  })
  stub("app/actions/cleaning.ts", {
    markAsClean: async (...a: unknown[]) => { actionCalls.push(["markAsClean", ...a]); return { ok: true } },
    saveCleaningNotes: async (...a: unknown[]) => { actionCalls.push(["saveCleaningNotes", ...a]); return { ok: true, recordId: "r" } },
    markAsCleanWithNotes: async (...a: unknown[]) => { actionCalls.push(["markAsCleanWithNotes", ...a]); return { ok: true } },
  })

  const errors: string[] = []
  const realError = console.error
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")) }

  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const Page = (await import("../app/(dashboard)/operations/cleaner-dashboard/page")).default

  const text  = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
  const q     = (sel: string) => document.querySelector(sel)
  const qa    = (sel: string) => [...document.querySelectorAll(sel)]
  const count = (k: string) => text(q(`[data-testid=count-${k}]`))
  const counts = () => ["today", "7d", "14d", "30d", "90d"].map(count).join(",")
  const cards  = () => qa("[data-testid=needs-attention] .font-semibold.leading-tight").map(text)
  const rows   = () => qa("[data-testid=upcoming-row]").map(r => text(r.querySelector("[data-testid=row-property]")))
  const pick   = async (range: string) => { await React.act(async () => { (q(`[data-range=${range}]`) as HTMLElement).click() }) }
  const rowFor = (name: string) => qa("[data-testid=upcoming-row]").find(r => text(r.querySelector("[data-testid=row-property]")) === name) ?? null

  let root: any = null
  const render = async (m: Mode) => {
    mode = m; db = new FakeSupabase(); fixtures(db); errors.length = 0
    if (root) await React.act(async () => root.unmount())
    document.body.innerHTML = ""
    const host = document.createElement("div"); document.body.appendChild(host)
    root = createRoot(host)
    const el = await Page()
    await React.act(async () => { root.render(el) })
  }

  // ── 1. Normal day ──
  await render({})
  check("attention", "un-cleaned turnovers, oldest first", "Delta,Alpha", cards().join(","))
  check("attention", "count", "2", text(q("[data-testid=attention-count]")))
  check("attention", "last month's waits since Nov 15 10:00 AM", "Waiting 21 days 2h", text(qa("[data-testid=waiting]")[0]))
  check("attention", "today's checkout waits since 10:00 AM", "Waiting 2h", text(qa("[data-testid=waiting]")[1]))
  check("attention", "no-row property: checkout 10:00 AM", "10:00 AM", text(qa("[data-testid=needs-attention] [data-testid=checkout-time]")[1]))
  check("attention", "no-row property: next check-in 3:00 PM", "3:00 PM", text(qa("[data-testid=needs-attention] [data-testid=checkin-time]")[0]))
  check("attention", "notes in progress carried into the card", true, (document.body.innerHTML).includes("Notes"))

  check("ranges", "counts Today,7,14,30,90 days", "1,5,5,6,7", counts())
  check("ranges", "default range is 7 days", "true", q("[data-range='7d']")?.getAttribute("aria-selected"))
  check("upcoming", "7 days: soonest first", "Bravo,Alpha,Foxtrot - Weekly,Charlie,Bravo", rows().join(","))
  const bravo = rowFor("Bravo")
  check("upcoming", "own times: checkout 1:00 PM", "Sun, Dec 6, 1:00 PM", text(bravo?.querySelector("[data-testid=row-checkout]") ?? null))
  check("upcoming", "own times: next check-in 4:00 PM", "Sun, Dec 6, 4:00 PM", text(bravo?.querySelector("[data-testid=row-next]") ?? null))
  check("upcoming", "same-day turnover badge and window", "Same-day turnover · 3h window", text(bravo?.querySelector("[data-testid=same-day]") ?? null))
  const alpha = rowFor("Alpha")
  check("upcoming", "no-row property: checkout 10:00 AM", "Wed, Dec 9, 10:00 AM", text(alpha?.querySelector("[data-testid=row-checkout]") ?? null))
  check("upcoming", "no next booking", "No next booking", text(alpha?.querySelector("[data-testid=row-next]") ?? null))
  check("upcoming", "nights stayed", "Abe · 3 nights", text(alpha?.querySelector(".text-xs") ?? null))
  check("upcoming", "not same-day: no badge", null, alpha?.querySelector("[data-testid=same-day]") ?? null)
  check("upcoming", "arrival this week (Charlie, in Dec 8, out Dec 11)", "Fri, Dec 11, 10:00 AM", text(rowFor("Charlie")?.querySelector("[data-testid=row-checkout]") ?? null))

  await pick("today")
  check("ranges", "Today", "Bravo", rows().join(","))
  check("ranges", "attention stays visible on Today", "Delta,Alpha", cards().join(","))
  await pick("30d")
  check("ranges", "30 days adds the departure in 20 days", "Bravo,Alpha,Foxtrot - Weekly,Charlie,Bravo,Delta", rows().join(","))
  await pick("90d")
  check("ranges", "90 days adds the departure in 80 days", "Bravo,Alpha,Foxtrot - Weekly,Charlie,Bravo,Delta,Echo", rows().join(","))

  const options = qa("#unit-filter option").map(o => text(o))
  check("units", "filter lists each unit once; inactive and hidden left out", "All properties,Alpha,Bravo,Charlie,Delta,Echo,Foxtrot - Weekly,India", options.join(","))
  check("units", "grouped listings: one row for the unit", 1, rows().filter(r => r.startsWith("Foxtrot")).length)
  check("units", "inactive / hidden / cancelled / blocks / older than look-back absent", false, /Golf|Hotel|India|Gus|Hal|Ivy/.test(text(q("[data-testid=needs-attention]")) + rows().join(",")))

  await React.act(async () => {
    const sel = q("#unit-filter") as HTMLSelectElement
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!
    setter.call(sel, "delta"); sel.dispatchEvent(new dom.window.Event("change", { bubbles: true }))
  })
  check("filter", "Delta only: attention", "Delta", cards().join(","))
  check("filter", "Delta only: counts", "0,0,0,1,1", counts())
  check("filter", "Delta only: 90 days rows", "Delta", rows().join(","))

  await render({})
  const btn = qa("button").find(b => text(b) === "Mark as Clean" && text(b.closest(".rounded-xl")?.querySelector(".font-semibold.leading-tight") ?? null) === "Alpha") as HTMLElement
  await React.act(async () => { btn.click() })
  check("mark clean", "same action, same arguments (listing, booking, in-progress record, notes)", "markAsCleanWithNotes,alpha,a1,rec-alpha,Towels low", actionCalls.at(-1)?.join(","))
  check("mark clean", "card leaves the list", "Delta", cards().join(","))
  check("logs", "nothing logged on a normal day", 0, errors.length)

  // ── 2. A main query fails ──
  for (const table of ["visible_bookings", "visible_properties", "visible_cleaning_records"]) {
    await render({ failTable: table })
    check("failure", `${table}: error shown`, true, !!q("[data-testid=dashboard-error]"))
    check("failure", `${table}: never "All caught up!" or an empty list`, false, /All caught up|No checkouts|Every checkout/.test(document.body.textContent ?? ""))
    check("failure", `${table}: logged`, true, errors.some(e => e.includes("[cleaner-dashboard]") && e.includes("permission denied")))
  }

  // ── 3. The times fail: defaults, still the tasks ──
  for (const [name, m] of [["times query error", { timesError: true }], ["times loader throws", { timesThrow: true }]] as [string, Mode][]) {
    await render(m)
    check("times fail", `${name}: tasks still shown`, true, cards().length > 0 && rows().length > 0)
    check("times fail", `${name}: warning shown`, true, !!q("[data-testid=times-warning]"))
    check("times fail", `${name}: logged`, true, errors.some(e => e.includes("[stay-times]")))
    check("times fail", `${name}: no error panel`, false, !!q("[data-testid=dashboard-error]"))
    check("times fail", `${name}: defaults used (Alpha out 10:00 AM)`, "Wed, Dec 9, 10:00 AM", text(rowFor("Alpha")?.querySelector("[data-testid=row-checkout]") ?? null))
  }

  // ── 4. Nothing at all to do: a calm message, not an error ──
  mode = {}; db = new FakeSupabase(); errors.length = 0
  db.add("properties", { id: "z", external_name: "Zulu", internal_name: "Zulu", is_active: true, is_hidden: false, parent_property_id: null })
  await React.act(async () => root.unmount())
  document.body.innerHTML = ""; const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host)
  const el = await Page(); await React.act(async () => { root.render(el) })
  check("empty", "no error panel when there is truly nothing", false, !!q("[data-testid=dashboard-error]"))
  check("empty", "counts all zero", "0,0,0,0,0", counts())
  await React.act(async () => root.unmount())

  console.error = realError
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-cleaner-dashboard: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
