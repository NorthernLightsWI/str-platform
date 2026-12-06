// Run: npx tsx scripts/check-display-times.tsx
//
// Check-in / check-out times shown on the Cleaner Dashboard and Property Overview:
//   - each property's own times, else the app defaults (3:00 PM / 10:00 AM), as moments in America/Chicago
//   - shown as Chicago clock time even when the server runs in another time zone (this script runs in Tokyo)
//   - stays across the March and November clock changes
//   - the task card and the overview card in a browser-like DOM (jsdom)
//   - a scan of the app for hard-coded old times (4 PM / 11 AM, T16:00 / T11:00) or stay times built in UTC
// No network. jsdom is installed into the OS temp folder.

process.env.TZ = "Asia/Tokyo"   // a server far from Chicago: nothing below may depend on the machine's zone

import { execSync } from "child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "fs"
import { createRequire } from "module"
import Module from "module"
import { tmpdir } from "os"
import { join, relative } from "path"
import { formatLocalTime, stayInstant, stayTimesLookup } from "../lib/stay-times"

const ROOT = join(__dirname, "..")
const JSDOM_VERSION = "25.0.1"

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

const DEFAULTS = { checkIn: "15:00:00", checkOut: "10:00:00" }
const DEFAULT_PROP = "prop-defaults"   // no property_operational_info row
const CUSTOM_PROP  = "prop-custom"     // its own row: 4:30 PM / 11:15 AM
const timesFor = stayTimesLookup([{ property_id: CUSTOM_PROP, check_in_time: "16:30:00", check_out_time: "11:15:00" }], DEFAULTS)

// ── 1. Times and instants ───────────────────────────────────────────────────
function instants() {
  check("env", "machine zone is not Chicago (Tokyo, UTC+9)", -540, new Date(0).getTimezoneOffset())

  const d = timesFor(DEFAULT_PROP), c = timesFor(CUSTOM_PROP)
  check("times", "no row -> app defaults", "15:00:00/10:00:00", `${d.checkIn}/${d.checkOut}`)
  check("times", "own row wins", "16:30:00/11:15:00", `${c.checkIn}/${c.checkOut}`)
  const half = stayTimesLookup([{ property_id: "x", check_in_time: null, check_out_time: "09:00:00" }], DEFAULTS)("x")
  check("times", "row with only checkout -> check-in from defaults", "15:00:00/09:00:00", `${half.checkIn}/${half.checkOut}`)

  // Winter (CST, UTC-6)
  check("instant", "defaults: Dec 11 check-in", "2026-12-11T21:00:00.000Z", stayInstant("2026-12-11", d.checkIn))
  check("instant", "defaults: Dec 15 checkout", "2026-12-15T16:00:00.000Z", stayInstant("2026-12-15", d.checkOut))
  check("display", "defaults: check-in shown", "3:00 PM", formatLocalTime(stayInstant("2026-12-11", d.checkIn)))
  check("display", "defaults: checkout shown", "10:00 AM", formatLocalTime(stayInstant("2026-12-15", d.checkOut)))
  check("display", "custom: check-in shown", "4:30 PM", formatLocalTime(stayInstant("2026-12-11", c.checkIn)))
  check("display", "custom: checkout shown", "11:15 AM", formatLocalTime(stayInstant("2026-12-15", c.checkOut)))

  // Clocks spring forward Sun Mar 14 2027, 2:00 AM: arrive Mar 13 (CST), leave Mar 15 (CDT)
  check("dst", "March: check-in Mar 13 (CST, UTC-6)", "2027-03-13T21:00:00.000Z", stayInstant("2027-03-13", d.checkIn))
  check("dst", "March: checkout Mar 15 (CDT, UTC-5)", "2027-03-15T15:00:00.000Z", stayInstant("2027-03-15", d.checkOut))
  check("dst", "March: shown 3:00 PM / 10:00 AM", "3:00 PM / 10:00 AM", `${formatLocalTime(stayInstant("2027-03-13", d.checkIn))} / ${formatLocalTime(stayInstant("2027-03-15", d.checkOut))}`)
  check("dst", "March: checkout on the change day itself", "10:00 AM", formatLocalTime(stayInstant("2027-03-14", d.checkOut)))
  // Clocks fall back Sun Nov 7 2027, 2:00 AM: arrive Nov 6 (CDT), leave Nov 8 (CST)
  check("dst", "November: check-in Nov 6 (CDT, UTC-5)", "2027-11-06T20:00:00.000Z", stayInstant("2027-11-06", d.checkIn))
  check("dst", "November: checkout Nov 8 (CST, UTC-6)", "2027-11-08T16:00:00.000Z", stayInstant("2027-11-08", d.checkOut))
  check("dst", "November: shown 3:00 PM / 10:00 AM", "3:00 PM / 10:00 AM", `${formatLocalTime(stayInstant("2027-11-06", d.checkIn))} / ${formatLocalTime(stayInstant("2027-11-08", d.checkOut))}`)
  check("dst", "November: custom check-in on the change day", "4:30 PM", formatLocalTime(stayInstant("2027-11-07", c.checkIn)))
}

// ── 2. The cards in a DOM ───────────────────────────────────────────────────
async function cards() {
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

  // The cards' buttons call server actions; nothing is clicked here, so stand-ins are enough.
  const load = (Module as any)._load
  ;(Module as any)._load = function (request: string, ...rest: unknown[]) {
    if (/app[\\/]actions[\\/]cleaning|@\/app\/actions\/cleaning/.test(request)) {
      return { saveCleaningNotes: async () => ({}), markAsCleanWithNotes: async () => ({}), markAsClean: async () => ({}) }
    }
    return load.call(this, request, ...rest)
  }

  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { TaskCard } = await import("../components/operations/cleaner-dashboard/task-card")
  const { PropertyOverviewClient } = await import("../components/operations/property-overview/property-overview-client")
  const text = (sel: string) => (document.querySelector(sel)?.textContent ?? "").replace(/\s+/g, " ").trim()
  const all  = (sel: string) => [...document.querySelectorAll(sel)].map(e => (e.textContent ?? "").replace(/\s+/g, " ").trim())
  const mount = async (el: unknown) => {
    document.body.innerHTML = ""
    const host = document.createElement("div"); document.body.appendChild(host)
    const root = createRoot(host)
    await React.act(async () => { root.render(el as any) })
    return root
  }

  const task = (propertyId: string, departure: string, arrival: string) => {
    const t = timesFor(propertyId)
    return {
      propertyId, propertyName: propertyId, city: null, state: null, lastGuestName: "Guest A",
      departureDate: departure, checkoutISO: stayInstant(departure, t.checkOut),
      nextGuestName: "Guest B", nextArrivalDate: arrival, nextCheckinISO: stayInstant(arrival, t.checkIn),
      lastBookingId: null, existingRecordId: null, existingNotes: null,
    }
  }
  for (const [name, id, ci, co] of [["defaults", DEFAULT_PROP, "3:00 PM", "10:00 AM"], ["custom", CUSTOM_PROP, "4:30 PM", "11:15 AM"]]) {
    let root = await mount(React.createElement(TaskCard as any, task(id, "2026-12-15", "2026-12-16")))
    check("cleaner card", `${name}: checkout`, co, text("[data-testid=checkout-time]"))
    check("cleaner card", `${name}: check-in`, ci, text("[data-testid=checkin-time]"))
    check("cleaner card", `${name}: no old times on the card`, false, /4:00 PM|11:00 AM/.test(document.body.textContent ?? ""))
    await React.act(async () => root.unmount())

    root = await mount(React.createElement(TaskCard as any, task(id, "2027-03-13", "2027-03-15")))
    check("cleaner card", `${name}: across March change`, `${co} / ${ci}`, `${text("[data-testid=checkout-time]")} / ${text("[data-testid=checkin-time]")}`)
    await React.act(async () => root.unmount())

    const t = timesFor(id)
    const card = {
      id, name: id, externalName: id, city: null, state: null, status: "occupied", listingCount: null,
      currentGuest: "Guest A", currentArrival: "2027-11-05", currentDepart: "2027-11-08",
      currentCheckoutISO: stayInstant("2027-11-08", t.checkOut), nextCheckinISO: stayInstant("2027-11-10", t.checkIn),
      nightsLeft: 2, checkoutHrsAgo: null, lastBookingId: null, nextGuest: "Guest B", nextArrival: "2027-11-10", daysUntil: 4, nextNights: 3,
    }
    const counts = { needs_cleaning: 0, occupied: 1, clean: 0, vacant: 0 }
    root = await mount(React.createElement(PropertyOverviewClient as any, { cards: [card], counts }))
    check("overview card", `${name}: checkout (across November change)`, `, out ${co}`, all("[data-testid=checkout-time]")[0])
    check("overview card", `${name}: next check-in`, ci, all("[data-testid=checkin-time]")[0])
    await React.act(async () => root.unmount())
  }
  ;(Module as any)._load = load
}

// ── 3. Scan for hard-coded old times ────────────────────────────────────────
function scan() {
  const files: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) { if (n !== "node_modules" && !n.startsWith(".")) walk(p) }
      else if (/\.(ts|tsx|js|mjs|html)$/.test(n)) files.push(p)
    }
  }
  for (const d of ["app", "components", "lib", "hooks", "emails", "supabase/functions"]) if (existsSync(join(ROOT, d))) walk(join(ROOT, d))

  const rules: [string, RegExp][] = [
    ["T16:00 / T11:00 literal",                       /T(16|11):00/],
    ["4 PM / 11 AM text",                             /\b(4|11)(:00)?\s?(PM|AM|pm|am)\b/],
    ["16:00 / 11:00 time literal",                    /["'`](16|11):00(:00)?["'`]/],
    ["stay date + fixed clock time (built in UTC)",   /(arrival|departure|check_?in|check_?out)[\w.?]*\s*\+\s*["'`]T(?!00:00:00Z["'`])/i],
    ["template stay date + fixed clock time",         /\$\{[^}]*(arrival|departure)[^}]*\}T(?!00:00:00Z)/i],
    ["setUTCHours on a stay time",                    /setUTCHours\(\s*(10|11|15|16)\b/],
  ]
  const hits: string[] = []
  for (const f of files) {
    const rel = relative(ROOT, f).replace(/\\/g, "/")
    readFileSync(f, "utf8").split(/\r?\n/).forEach((line, i) => {
      for (const [what, re] of rules) if (re.test(line)) hits.push(`${rel}:${i + 1} ${what}`)
    })
  }
  check("scan", `files scanned > 100`, true, files.length > 100)
  check("scan", "no hard-coded old check-in/out times", "none", hits.length ? hits.join("; ") : "none")
  // The scan itself must catch the old code.
  const old = ['const checkoutAt = lastBooking.departure + "T11:00:00Z"', 'nextBooking.arrival + "T16:00:00Z"', "standard 4pm check-in at 4 PM"]
  check("scan", "scan catches the old lines", "3", old.filter(l => rules.some(([, re]) => re.test(l))).length)
}

async function main() {
  instants()
  await cards()
  scan()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\n${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
