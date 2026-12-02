// Run: npx tsx scripts/check-compare-ui.tsx                 (fixtures, no network)
//      npx tsx scripts/check-compare-ui.tsx --production    (also: every unit with production data, read-only)
//
// Renders the real Compare page component (components/compare/compare-client.tsx) in a browser-like DOM (jsdom,
// installed into the OS temp folder on first use) and uses it like a person would: clicks a unit row, presses
// Enter and Space on it, goes back, and reads the captions and the month-by-month table.
// --production reads bookings, listings and expenses through the Supabase CLI's --read-only connection, opens the
// detail view of every unit, and checks the months add up to the table's totals. It never writes anything.

import { execSync } from "child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"

const JSDOM_VERSION = "25.0.1"
const ROOT = join(__dirname, "..")

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── A browser-like DOM ──────────────────────────────────────────────────────
function setupDom() {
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
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  }
  for (const [k, v] of Object.entries(g)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  return dom
}

const dom = setupDom()
const errors: string[] = []
const realError = console.error
console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")) }
console.warn  = () => {}   // recharts warns that a 0-size chart (no layout in jsdom) has no area to draw

async function render(props: Record<string, unknown>) {
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { CompareClient } = await import("../components/compare/compare-client")
  document.body.innerHTML = ""
  const el = document.createElement("div")
  document.body.appendChild(el)
  const root = createRoot(el)
  await React.act(async () => { root.render(React.createElement(CompareClient, props as any)) })
  const act = (f: () => void) => React.act(async () => { f() })
  return { el, root, act, unmount: () => React.act(async () => root.unmount()) }
}

const $  = (sel: string, el: ParentNode = document) => el.querySelector(sel) as HTMLElement | null
const $$ = (sel: string, el: ParentNode = document) => [...el.querySelectorAll(sel)] as HTMLElement[]
const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
const click = (el: Element) => el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }))
const key   = (el: Element, k: string) => el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true }))
const row   = (unit: string) => $(`tr[data-unit="${unit}"]`)
const cell  = (table: HTMLElement | null, metric: string, col: number) => text($(`tr[data-metric="${metric}"]`, table ?? document)?.children[col] ?? null)

// ── Fixtures ────────────────────────────────────────────────────────────────
const booking = (property_id: string, arrival: string, departure: string, total: number) =>
  ({ property_id, arrival, departure, status: "confirmed", booking_type: "booking", is_block: false, total_amount: total, tax_total: total / 11, host_fees: 10, kept_revenue: null })
const FIXTURES = {
  today: "2026-12-02",
  properties: [
    { id: "J", name: "2313 Jefferson", parent_property_id: null, is_active: true },
    { id: "U", name: "1509 Oneida (Upper)", parent_property_id: null, is_active: true },
    { id: "L", name: "1509 Oneida (Lower)", parent_property_id: null, is_active: true },
  ],
  buildings: [
    { building: "2313 Jefferson", kind: "single", upper_split_pct: null, short_term_share_pct: 100, shared_categories: ["Utilities"], whole_property_id: "J" },
    { building: "1509 Oneida", kind: "duplex", upper_split_pct: 50, short_term_share_pct: 100, shared_categories: ["Utilities"], upper_property_id: "U", lower_property_id: "L" },
  ],
  bookings: [
    booking("J", "2026-01-30", "2026-02-03", 440), booking("J", "2026-11-29", "2026-12-05", 660), booking("J", "2025-03-01", "2025-03-05", 330),
    booking("J", "2025-12-01", "2025-12-04", 330), booking("U", "2026-05-01", "2026-05-03", 220),
  ],
  expenses: [
    { building: "2313 Jefferson", expense_date: "2026-03-02", source_year: 2026, amount: 100, category: "Utilities", profit_group: "core", unit_scope: "whole" },
    { building: "2313 Jefferson", expense_date: "2025-03-02", source_year: 2025, amount: 80, category: "Cleaning", profit_group: "core", unit_scope: "whole" },
    { building: "1509 Oneida", expense_date: "2026-05-02", source_year: 2026, amount: 50, category: "Lawn", profit_group: "core", unit_scope: "whole" },
  ],
}

async function uiChecks() {
  const ui = await render(FIXTURES)
  const caption = $('[data-testid="period-caption"]')
  check("caption in plain words", "Year to date: Jan 1 to Dec 2, 2026 compared with Jan 1 to Dec 2, 2025", text($("p", caption!)))
  const order = (a: Element | null, b: Element | null) => !!a && !!b && !!(a.compareDocumentPosition(b) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING)
  check("caption sits after the selectors and before both tables", "true true true",
    [order($("select"), caption), order(caption, $('[data-testid="portfolio"]')), order(caption, $('[data-testid="by-unit"]'))].join(" "))
  check("each table repeats the caption", "true true", [$('[data-testid="portfolio"]'), $('[data-testid="by-unit"]')].map(t => text(t).includes("Jan 1 to Dec 2, 2026 compared with Jan 1 to Dec 2, 2025")).join(" "))
  check("cell explanation shown", true, text($('[data-testid="by-unit"]')).includes("Each cell shows this period, the earlier period below it in gray, and the change."))

  const r = row("Jefferson")!
  check("unit rows are focusable buttons with a pointer and a Details hint", "button 0 true true true",
    `${r.getAttribute("role")} ${r.tabIndex} ${r.className.includes("cursor-pointer")} ${r.className.includes("hover:bg-muted")} ${text(r).includes("Details")}`)
  check("no detail view before a click", "false", String(!!$('[data-testid="unit-detail"]')))

  // The bug: a click anywhere on the row (here the Nights cell, not the name) must open the detail.
  await ui.act(() => click(r.children[2]))
  const detail = $('[data-testid="unit-detail"]')
  check("clicking a row opens that unit's detail", "true Jefferson", `${!!detail} ${text($("h2", detail!)).replace("inactive", "").trim()}`)
  check("the detail replaces the tables, with a Back control", "false false Back to all units",
    `${!!$('[data-testid="portfolio"]')} ${!!$('[data-testid="by-unit"]')} ${text($('[data-testid="back-to-units"]'))}`)
  check("detail: chart, month table and core categories", "true 12 Cleaning,Utilities",
    `${!!$('[data-testid="monthly-chart"]', detail!)} ${$$('[data-testid="monthly-table"] tbody tr', detail!).filter(x => !x.dataset.testid).length} ${$$('[data-testid="core-categories"] tbody td:first-child', detail!).map(text).join()}`)
  check("detail: month totals equal the table (revenue, both years)", `${cell(detail, "revenue", 1)} ${cell(detail, "revenue", 2)}`,
    $$("td", $('[data-testid="monthly-total"]', detail!)!).slice(1).map(text).join(" "))
  // $100 a night ex tax. Nov 29 - Dec 5, 2026: only Dec 1 and 2 are December nights inside "Jan 1 to Dec 2".
  // Dec 1 - 4, 2025: the full month would be $300; cut to Dec 2 like 2026, it is $200.
  check("detail: months cut to the period (Dec 2026 and Dec 2025)", "$200 $200", (() => {
    const dec = $$('[data-testid="monthly-table"] tbody tr', detail!).find(x => text(x.children[0]) === "Dec")!
    return `${text(dec.children[1])} ${text(dec.children[2])}`
  })())
  await ui.act(() => click($('[data-testid="back-to-units"]')!))
  check("Back returns to both tables", "true true false", `${!!$('[data-testid="portfolio"]')} ${!!$('[data-testid="by-unit"]')} ${!!$('[data-testid="unit-detail"]')}`)

  await ui.act(() => key(row("Oneida Upper")!, "Enter"))
  check("Enter on a focused row opens it", "Oneida Upper", text($("h2", $('[data-testid="unit-detail"]')!)))
  await ui.act(() => click($('[data-testid="back-to-units"]')!))
  await ui.act(() => key(row("Oneida Lower")!, " "))
  check("Space on a focused row opens it", "Oneida Lower", text($("h2", $('[data-testid="unit-detail"]')!)))
  check("a unit with no bookings shows no data, not zero", true, text($('[data-testid="unit-detail"]')).includes("no data"))
  await ui.act(() => click($('[data-testid="back-to-units"]')!))

  // Month mode captions
  const monthBtn = $$("button").find(b => text(b) === "Month vs same month last year")!
  await ui.act(() => click(monthBtn))
  check("month mode, current month: month to date", "Month to date: Dec 1 to Dec 2, 2026 compared with Dec 1 to Dec 2, 2025", text($("p", $('[data-testid="period-caption"]')!)))
  const monthSelect = $$("select").find(s => [...(s as HTMLSelectElement).options].some(o => o.text === "May")) as HTMLSelectElement
  await ui.act(() => { monthSelect.value = "5"; monthSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true })) })
  check("month mode, finished month", "May 2026 compared with May 2025", text($("p", $('[data-testid="period-caption"]')!)))
  await ui.act(() => click(row("Oneida Upper")!.children[1]))
  check("month mode: detail opens, May column matches the table", `${cell($('[data-testid="unit-detail"]'), "revenue", 1)}`,
    text($$('[data-testid="monthly-table"] tbody tr').find(x => text(x.children[0]) === "May")!.children[1]))
  await ui.unmount()
}

// ── Production data (read-only) ─────────────────────────────────────────────
function readOnly(sql: string): any[] {
  const ref = readFileSync(join(ROOT, "supabase/.temp/project-ref"), "utf8").trim()
  if (!/^[a-z0-9]{20}$/.test(ref)) throw new Error("Supabase CLI is not linked")
  const dir = mkdtempSync(join(tmpdir(), "compare-ui-"))
  try {
    writeFileSync(join(dir, "q.sql"), sql)
    const out = execSync(`npx --yes supabase@3.4.0 db query --read-only --remote=${ref} --file "${join(dir, "q.sql")}"`,
      { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).toString()
    return JSON.parse(out.slice(out.indexOf("{"))).rows ?? []
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function productionChecks() {
  const L = await import("../lib/compare")
  const { todayLocal } = await import("../lib/local-date")
  const n = (v: unknown) => (v == null ? null : Number(v))
  const props = {
    today: todayLocal(),
    bookings: readOnly("SELECT property_id::text, arrival::text, departure::text, status, booking_type, is_block, total_amount, tax_total, host_fees, kept_revenue FROM public.visible_bookings WHERE status IN ('confirmed','cancelled')")
      .map(b => ({ ...b, total_amount: n(b.total_amount), tax_total: n(b.tax_total), host_fees: n(b.host_fees), kept_revenue: n(b.kept_revenue) })),
    properties: readOnly("SELECT id::text, coalesce(internal_name, external_name) AS name, parent_property_id::text, is_active FROM public.visible_properties"),
    buildings: readOnly("SELECT building, kind, upper_split_pct::float AS upper_split_pct, short_term_share_pct::float AS short_term_share_pct, shared_categories, whole_property_id::text, upper_property_id::text, lower_property_id::text FROM public.expense_buildings"),
    expenses: readOnly("SELECT building, expense_date::text, source_year, amount::float AS amount, category, profit_group, unit_scope FROM public.visible_property_expenses"),
  }
  const ui = await render(props)
  const units = $$("tr[data-unit]").map(r => r.dataset.unit!)
  check("production: units listed", "Jefferson, Lawrence Lower, Lawrence Upper, Morrison, Oneida Lower, Oneida Upper, Polonia", units.join(", "))

  const cmp   = L.comparePeriods("year", { year: Number(props.today.slice(0, 4)), compareYear: Number(props.today.slice(0, 4)) - 1 }, props.today)
  const built = L.buildUnits(props.properties, props.buildings, props.bookings)
  const bOf   = new Map(props.buildings.map((b: any) => [b.building, b]))
  for (const name of units) {
    const before = errors.length
    await ui.act(() => click(row(name)!.children[1]))
    const d = $('[data-testid="unit-detail"]')
    const shown = `${!!d} ${text($("h2", d!)).replace("inactive", "").trim()} ${$$('[data-testid="monthly-table"] tbody tr', d!).length}`
    // The months add up to the table: rendered totals, and the exact numbers behind them.
    const rendered = `${cell(d, "revenue", 1)} ${cell(d, "revenue", 2)}` === $$("td", $('[data-testid="monthly-total"]', d!)!).slice(1).map(text).join(" ")
    const u = built.find(x => x.name === name)!, b = u.building ? bOf.get(u.building) ?? null : null
    const sums = [cmp.current, cmp.previous].map(p => {
      const t = L.unitMetrics(u, props.bookings, props.expenses, b, p, "month")
      const m = L.unitMonthly(u, props.bookings, props.expenses, b, p).filter(Boolean) as ReturnType<typeof L.unitMetrics>[]
      const sum = (f: (x: typeof t) => number) => m.reduce((s, x) => s + f(x), 0)
      return Math.abs(sum(x => x.revenue) - t.revenue) < 0.05 && sum(x => x.nights) === t.nights && Math.abs(sum(x => x.coreExpenses) - t.coreExpenses) < 0.05
        && Math.abs(sum(x => x.channelFees) - t.channelFees) < 0.05
    })
    // The table's year view uses spreadsheet years; the months use expense dates. They must agree for this data.
    const yearBasis = [cmp.current, cmp.previous].map(p => L.unitMetrics(u, props.bookings, props.expenses, b, p, "year").coreExpenses ===
      L.unitMetrics(u, props.bookings, props.expenses, b, p, "month").coreExpenses)
    check(`production: ${name} detail renders, months add up`, `true ${name} 13 true true,true true,true 0`,
      `${shown} ${rendered} ${sums.join()} ${yearBasis.join()} ${errors.length - before}`)
    await ui.act(() => click($('[data-testid="back-to-units"]')!))
  }
  await ui.unmount()
}

async function main() {
  await uiChecks()
  if (process.argv.includes("--production")) await productionChecks()
  check("no React errors or warnings while rendering", "none", errors.length ? errors.slice(0, 3).join(" | ").slice(0, 300) : "none")
  console.error = realError
  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-compare-ui: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error = realError; console.error(e); process.exit(1) })
