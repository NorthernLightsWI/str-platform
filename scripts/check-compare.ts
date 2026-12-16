// Run: npx tsx scripts/check-compare.ts
//
// The Compare page's definitions (lib/compare.ts), with fixtures: revenue by night across month boundaries,
// ex-tax revenue with and without tax detail, what is left out (cancelled, pending, owner, block), kept revenue,
// the same-days-to-date partial periods, occupancy with grouped listings, expenses by period, profit with and
// without channel fees, additional expenses never in profit, "no data", change colors, and the admin-only gate.
// Never connects to Supabase.

import { readFileSync } from "fs"
import { join } from "path"
import {
  buildUnits, canViewFinancials, change, comparePeriods, countsAsKept, countsAsRevenue, expensesInPeriod, exTaxRevenue, monthPeriods,
  monthsOfPeriod, nightsInPeriod, periodCaption, portfolioMetrics, portfolioProfit, unitMetrics, unitProfit,
  type CompareBooking, type CompareProperty, type ExpenseInputRow, type Period, type UnitBuilding,
} from "../lib/compare"

const ROOT = join(__dirname, "..")
const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── Fixtures ────────────────────────────────────────────────────────────────
const bk = (over: Partial<CompareBooking> = {}): CompareBooking => ({
  property_id: "W", arrival: "2026-01-30", departure: "2026-02-03", status: "confirmed", booking_type: "booking", is_block: false,
  total_amount: 440, tax_total: 40, host_fees: 20, kept_revenue: null, ...over,
})
const P = (start: string, end: string, year = Number(start.slice(0, 4)), month: number | null = null): Period => ({ start, end, year, month, cut: false })
const JAN = P("2026-01-01", "2026-01-31", 2026, 1), FEB = P("2026-02-01", "2026-02-28", 2026, 2), Y2026 = P("2026-01-01", "2026-12-31")

// Morrison-like single (Weekly W + Monthly child M) and a duplex with Upper U and Lower L
const PROPS: CompareProperty[] = [
  { id: "W", name: "309 Morrison (Unit 1) - Weekly", parent_property_id: null, is_active: true },
  { id: "M", name: "309 Morrison (Unit 1) - Monthly", parent_property_id: "W", is_active: true },
  { id: "U", name: "1509 Oneida (Upper)", parent_property_id: null, is_active: true },
  { id: "L", name: "1509 Oneida (Lower)", parent_property_id: null, is_active: true },
  { id: "X", name: "Old Place", parent_property_id: null, is_active: false },
]
const BUILDINGS: UnitBuilding[] = [
  { building: "309 Morrison", kind: "single", upper_split_pct: null, short_term_share_pct: 25, shared_categories: ["Utilities", "Snow", "Lawn"], whole_property_id: "W" },
  { building: "1509 Oneida", kind: "duplex", upper_split_pct: 50, short_term_share_pct: 100, upper_property_id: "U", lower_property_id: "L" },
]
const ex = (building: string, expense_date: string, amount: number, category = "Utilities", over: Partial<ExpenseInputRow> = {}): ExpenseInputRow =>
  ({ building, expense_date, source_year: Number(expense_date.slice(0, 4)), amount, category, profit_group: "core", unit_scope: "whole", ...over })

function revenueRules() {
  // 4 nights Jan 30 - Feb 3: 2 in January, 2 in February; ex-tax 400 -> 200 each
  check("nights across a month boundary", "2 2 4", [nightsInPeriod(bk(), JAN.start, JAN.end), nightsInPeriod(bk(), FEB.start, FEB.end), nightsInPeriod(bk(), Y2026.start, Y2026.end)].join(" "))
  check("checkout day is not a night", 0, nightsInPeriod(bk({ arrival: "2026-01-25", departure: "2026-02-01" }), FEB.start, FEB.end))
  const units = buildUnits(PROPS, BUILDINGS, [bk()])
  const W = units.find(u => u.id === "W")!
  const jan = unitMetrics(W, [bk()], [], null, JAN, "month"), feb = unitMetrics(W, [bk()], [], null, FEB, "month")
  check("revenue allocated by night across months, ex tax", "200 200 2 2", `${jan.revenue} ${feb.revenue} ${jan.nights} ${feb.nights}`)
  check("channel fees allocated the same way", "10 10", `${jan.channelFees} ${feb.channelFees}`)
  check("ADR = revenue / nights", "100", jan.adr)

  check("ex tax: total minus tax_total", "400 true", Object.values(exTaxRevenue({ total_amount: 440, tax_total: 40 })).join(" "))
  check("ex tax: tax_total 0 is real tax detail", "440 true", Object.values(exTaxRevenue({ total_amount: 440, tax_total: 0 })).join(" "))
  check("ex tax: missing tax_total falls back to total_amount, flagged", "440 false", Object.values(exTaxRevenue({ total_amount: 440, tax_total: null })).join(" "))
  const noTax = unitMetrics(W, [bk(), bk({ arrival: "2026-03-01", departure: "2026-03-03", tax_total: null, total_amount: 300 })], [], null, Y2026, "year")
  check("bookings without tax detail are counted", "2 1 700", `${noTax.bookings} ${noTax.bookingsWithoutTax} ${noTax.revenue}`)

  // Exclusions
  const others = [
    bk({ status: "cancelled", kept_revenue: 150, arrival: "2026-05-01", departure: "2026-05-04" }),
    bk({ status: "pending", arrival: "2026-06-01", departure: "2026-06-03" }),
    bk({ booking_type: "owner", arrival: "2026-07-01", departure: "2026-07-05" }),
    bk({ is_block: true, arrival: "2026-08-01", departure: "2026-08-05" }),
    bk({ booking_type: null, arrival: "2026-09-01", departure: "2026-09-05" }),
  ]
  check("only confirmed guest bookings count as revenue", "false false false false false", others.map(countsAsRevenue).join(" "))
  const m = unitMetrics(W, [bk(), ...others], [], null, Y2026, "year")
  check("cancelled, pending, owner and block stays add no revenue or nights", "400 4 1", `${m.revenue} ${m.nights} ${m.bookings}`)
  check("kept revenue from a cancelled booking is its own figure, no nights", "150 4", `${m.keptRevenue} ${m.nights}`)
  check("kept revenue needs a cancelled guest booking with money kept", "true false false",
    [countsAsKept(others[0]), countsAsKept(bk({ status: "cancelled", kept_revenue: 0 })), countsAsKept(bk({ status: "cancelled", kept_revenue: 90, booking_type: "owner" }))].join(" "))
  check("kept revenue spread over the would-be nights", "100 50", (() => {
    const c = bk({ status: "cancelled", kept_revenue: 150, arrival: "2026-01-30", departure: "2026-02-02" })
    return `${unitMetrics(W, [c], [], null, JAN, "month").keptRevenue} ${unitMetrics(W, [c], [], null, FEB, "month").keptRevenue}`
  })())
}

function periods() {
  const y = comparePeriods("year", { year: 2026, compareYear: 2025 }, "2026-12-02")
  check("unfinished year: same days in both years", "2026-01-01..2026-12-02 vs 2025-01-01..2025-12-02 true",
    `${y.current.start}..${y.current.end} vs ${y.previous.start}..${y.previous.end} ${y.partial}`)
  check("label says so", "Jan 1 to Dec 2, both years", y.label)
  check("only the earlier one is marked as cut", "false true", `${y.current.cut} ${y.previous.cut}`)
  const full = comparePeriods("year", { year: 2025, compareYear: 2024 }, "2026-12-02")
  check("finished years: full years", "2025-12-31 2024-12-31 false Full years 2025 and 2024", `${full.current.end} ${full.previous.end} ${full.partial} ${full.label}`)
  check("any earlier year can be compared", "2026-12-02 2023-12-02", (c => `${c.current.end} ${c.previous.end}`)(comparePeriods("year", { year: 2026, compareYear: 2023 }, "2026-12-02")))
  check("leap day: Feb 29 becomes Feb 28 in the other year", "2028-02-29 2027-02-28", (c => `${c.current.end} ${c.previous.end}`)(comparePeriods("year", { year: 2028, compareYear: 2027 }, "2028-02-29")))
  const m = comparePeriods("month", { year: 2026, month: 5 }, "2026-05-14")
  check("unfinished month: same days last year", "2026-05-01..2026-05-14 vs 2025-05-01..2025-05-14 May 1 to May 14, both years",
    `${m.current.start}..${m.current.end} vs ${m.previous.start}..${m.previous.end} ${m.label}`)
  check("finished month: full months", "2026-04-30 2025-04-30 false", (c => `${c.current.end} ${c.previous.end} ${c.partial}`)(comparePeriods("month", { year: 2026, month: 4 }, "2026-05-14")))
  check("February in a leap year vs not", "2028-02-29 2027-02-28", (c => `${c.current.end} ${c.previous.end}`)(comparePeriods("month", { year: 2028, month: 2 }, "2028-03-10")))
  check("future periods are refused", "true true", [() => comparePeriods("year", { year: 2027 }, "2026-12-02"), () => comparePeriods("month", { year: 2026, month: 12 }, "2026-11-30")]
    .map(f => { try { f(); return false } catch { return true } }).join(" "))
  check("month series stops at today", "2026-11-30 2026-12-02 12", (s => `${s[10]!.end} ${s[11]!.end} ${s.length}`)(monthPeriods(2026, "2026-12-02")))
  check("month series: future months have no data", "null", String(monthPeriods(2026, "2026-06-15")[7]))
  check("months of a cut period stop at its end (Dec 2025 to Dec 2)", "2025-12-01..2025-12-02 true 2025-11-30 false",
    (ms => `${ms[11]!.start}..${ms[11]!.end} ${ms[11]!.cut} ${ms[10]!.end} ${ms[10]!.cut}`)(monthsOfPeriod(y.previous)))
  check("months after a period's end have no data", "null", String(monthsOfPeriod(m.current)[5]))
  check("caption: year to date", "Year to date: Jan 1 to Dec 2, 2026 compared with Jan 1 to Dec 2, 2025", periodCaption(y))
  check("caption: full years", "Full year 2025 compared with full year 2024", periodCaption(full))
  check("caption: month", "April 2026 compared with April 2025", periodCaption(comparePeriods("month", { year: 2026, month: 4 }, "2026-05-14")))
  check("caption: month to date", "Month to date: May 1 to May 14, 2026 compared with May 1 to May 14, 2025", periodCaption(m))

  // Partial period with bookings: a stay running past the cut-off only counts nights up to it
  const units = buildUnits(PROPS, BUILDINGS, [bk()])
  const W = units.find(u => u.id === "W")!
  const stay = bk({ arrival: "2026-11-30", departure: "2026-12-05", total_amount: 500, tax_total: 0 })
  // Nov 30, Dec 1 and Dec 2 are inside "Jan 1 to Dec 2"; Dec 3 and 4 are not. 500 over 5 nights -> 300.
  check("unfinished period counts nights up to the cut-off day", "3 300", (r => `${r.nights} ${r.revenue}`)(unitMetrics(W, [stay], [], null, y.current, "year")))
}

function occupancyAndUnits() {
  const bookings = [
    bk({ property_id: "W", arrival: "2026-01-01", departure: "2026-01-11" }),   // 10 nights
    bk({ property_id: "M", arrival: "2026-01-05", departure: "2026-01-15" }),   // overlaps 6 nights with W
    bk({ property_id: "X", arrival: "2025-03-01", departure: "2025-03-11" }),   // inactive unit
  ]
  const units = buildUnits(PROPS, BUILDINGS, bookings)
  check("units: one per group, named by building", "Morrison(W,M) Old Place(X) Oneida Lower(L) Oneida Upper(U)",
    units.map(u => `${u.name}(${u.memberIds.join(",")})`).sort().join(" "))
  const W = units.find(u => u.id === "W")!
  const m = unitMetrics(W, bookings, [], null, JAN, "month")
  check("grouped listings: an overlapping night counts once", "14", m.nights)
  check("occupancy = merged nights / available nights", "14 31 45.2", `${m.nights} ${m.availableNights} ${m.occupancy!.toFixed(1)}`)
  check("available nights start at the unit's first booking", "2026-01-01 null", `${W.openFrom} ${W.openUntil}`)
  const X = units.find(u => u.id === "X")!
  check("inactive unit: open only between its first and last booked night", "2025-03-01 2025-03-10 false", `${X.openFrom} ${X.openUntil} ${X.active}`)
  check("inactive unit: available nights limited to that span", "10 100", (r => `${r.availableNights} ${r.occupancy}`)(unitMetrics(X, bookings, [], null, P("2025-01-01", "2025-12-31"), "year")))
  const none = unitMetrics(units.find(u => u.id === "U")!, bookings, [], null, JAN, "month")
  check("unit with no bookings: no data, not zero", "false null null", `${none.hasBookings} ${none.occupancy} ${none.adr}`)
  const pf = portfolioMetrics([m, none])
  check("portfolio occupancy leaves out units with no data", "14 31", `${pf.nights} ${pf.availableNights}`)
}

function expensesAndProfit() {
  const bookings = [bk({ property_id: "W", arrival: "2026-01-01", departure: "2026-01-11", total_amount: 1100, tax_total: 100, host_fees: 120 }),
                    bk({ property_id: "U", arrival: "2026-01-01", departure: "2026-01-06", total_amount: 600, tax_total: 100, host_fees: 50 })]
  const units = buildUnits(PROPS, BUILDINGS, bookings)
  const W = units.find(u => u.id === "W")!, U = units.find(u => u.id === "U")!, L = units.find(u => u.id === "L")!
  const rows = [
    ex("309 Morrison", "2026-01-10", 400, "Utilities"), ex("309 Morrison", "2026-01-12", 100, "Cleaning"), ex("309 Morrison", "2026-01-15", 60, "Internet"),
    ex("309 Morrison", "2026-01-20", 300, "Repairs & Maintenance", { profit_group: "additional" }),
    ex("1509 Oneida", "2026-01-05", 200, "Utilities"), ex("1509 Oneida", "2026-01-06", 80, "Cleaning", { unit_scope: "upper" }),
    ex("1509 Oneida", "2026-01-07", 1000, "Repairs & Maintenance", { profit_group: "additional" }),
  ]
  const b = (n: string) => BUILDINGS.find(x => x.building === n)!
  const w = unitMetrics(W, bookings, rows, b("309 Morrison"), JAN, "month")
  check("Morrison: utilities at 25%, cleaning and internet at 100%", "260 Cleaning 100, Internet 60, Utilities 100",
    `${w.coreExpenses} ${w.coreByCategory.map(c => `${c.category} ${c.amount}`).join(", ")}`)
  check("Morrison: additional at 100%, separate", 300, w.additionalExpenses)
  const u = unitMetrics(U, bookings, rows, b("1509 Oneida"), JAN, "month"), l = unitMetrics(L, bookings, rows, b("1509 Oneida"), JAN, "month")
  check("duplex: shared 50/50, unit row to its unit", "180 100 500 500", `${u.coreExpenses} ${l.coreExpenses} ${u.additionalExpenses} ${l.additionalExpenses}`)
  check("duplex units add back to the building", 280 + 1000, u.coreExpenses + l.coreExpenses + u.additionalExpenses + l.additionalExpenses)

  check("profit = revenue - core (fees switch off)", "740", unitProfit(w, true, false))
  check("profit with the channel fee switch on", "620", unitProfit(w, true, true))
  check("additional expenses never in profit", true, unitProfit(w, true, false) === w.revenue - w.coreExpenses)
  check("no expenses in the period: profit is no data", "null", unitProfit(unitMetrics(W, bookings, [], b("309 Morrison"), JAN, "month"), true, false))
  check("no bookings in the period: profit is no data", "null", unitProfit(l, true, false))
  check("no expense mapping: never a profit", "null", unitProfit(w, false, false))
  const pf = portfolioMetrics([w, u, l])
  check("portfolio profit = revenue - core; fees only when switched on", "1500 540 960 790", `${pf.revenue} ${pf.coreExpenses} ${portfolioProfit(pf, false)} ${portfolioProfit(pf, true)}`)
  check("portfolio additional expenses kept apart", 1300, pf.additionalExpenses)

  // Expense periods
  const yr = [ex("309 Morrison", "2025-12-30", 10, "Snow", { source_year: 2026 }), ex("309 Morrison", "2026-06-01", 20, "Snow"), ex("309 Morrison", "2026-12-20", 30, "Snow")]
  check("year view: by spreadsheet year", "3", expensesInPeriod(yr, P("2026-01-01", "2026-12-31", 2026), "year").length)
  check("year view, cut to date: sheet year and up to the cut-off", "10,20", expensesInPeriod(yr, P("2026-01-01", "2026-12-02", 2026), "year").map(r => r.amount).join())
  check("month view: by expense date", "20", expensesInPeriod(yr, P("2026-06-01", "2026-06-30", 2026, 6), "month").map(r => r.amount).join())
}

function changes() {
  check("revenue up is good", "100 10 good", (c => `${c.diff} ${c.pct} ${c.tone}`)(change(1100, 1000, "revenue")))
  check("core expenses up is bad", "bad", change(1100, 1000, "coreExpenses").tone)
  check("channel fees down is good", "good", change(90, 100, "channelFees").tone)
  check("additional expenses up is bad", "bad", change(2, 1, "additionalExpenses").tone)
  check("profit down is bad", "bad", change(-5, 10, "profit").tone)
  check("no data on either side: no change, no percent", "null null neutral", (c => `${c.diff} ${c.pct} ${c.tone}`)(change(100, null, "revenue")))
  check("earlier value zero: no misleading percent", "50 null", (c => `${c.diff} ${c.pct}`)(change(50, 0, "keptRevenue")))
  check("occupancy change in points, no percent", "5 null good", (c => `${c.diff} ${c.pct} ${c.tone}`)(change(80, 75, "occupancy")))
  check("negative base: percent against its size", "100", change(0, -100, "profit").pct)
}

function adminGate() {
  check("only admins may view financials", "true false false false false false", ["admin", "cleaner", "maintenance", null, undefined, "Admin"].map(canViewFinancials).join(" "))
  const page = readFileSync(join(ROOT, "app/(dashboard)/compare/page.tsx"), "utf8")
  const gate = page.indexOf("if (!canViewFinancials(profile?.role)) redirect(")
  check("page: role checked on the server before any data is read", true, gate > 0 && gate < page.indexOf("createAdminClient()") && gate < page.indexOf("loadExpenseData("))
  check("page: signed-out users go to login", true, /if \(!user\) redirect\("\/login"\)/.test(page))
  check("page: reads only visible_* views", "visible_booking_overrides,visible_bookings,visible_properties,visible_ownership_costs,visible_long_term_rents", [...page.matchAll(/\.from\("([a-z_]+)"\)/g)].map(m => m[1]).filter(t => t !== "profiles").join())
  check("page: expenses read with the user's own session (admin-only RLS)", true, /loadExpenseData\(supabase[,)]/.test(page) && !/loadExpenseData\(admin/.test(page))
  const nav = readFileSync(join(ROOT, "components/sidebar.tsx"), "utf8")
  const adminList = nav.slice(nav.indexOf("const ADMIN_ITEMS"), nav.indexOf("const OPS_ITEMS"))
  check("nav: Compare is in the admin-only list and nowhere else", "true 1", `${adminList.includes('href: "/compare"')} ${nav.split('"/compare"').length - 1}`)
}

function main() {
  revenueRules()
  periods()
  occupancyAndUnits()
  expensesAndProfit()
  changes()
  adminGate()
  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-compare: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
