"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { ArrowLeft, ChevronRight } from "lucide-react"
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import { cn } from "@/lib/utils"
import {
  buildUnits, CELL_EXPLANATION, change, comparePeriods, periodCaption, portfolioMetrics, portfolioProfit, unitMetrics, unitMonthly, unitProfit,
  type CompareBooking, type CompareMode, type CompareProperty, type CompareUnit, type ExpenseInputRow, type MetricKey,
  type CategoryAmount, type Period, type PortfolioMetrics, type UnitBuilding, type UnitMetrics,
} from "@/lib/compare"
import { buildingCoreExpenses, buildingOwnership, buildingProfit, longTermIncome, type BuildingProfit, type LongTermRent } from "@/lib/building"
import { ownedUntilOf, ownershipForUnit, periodShare, portfolioOwnership, profitAfterOwnership, type OwnershipCostRow, type OwnershipParts } from "@/lib/ownership"

// Display names for expense categories (the stored names stay as imported).
const CATEGORY_LABEL: Record<string, string> = { "Furnishings & Decor": "Furniture & decor" }
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

const usd  = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
const usdS = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${usd(Math.abs(n))}`
const num  = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 })

type Row = { key: MetricKey; label: string; fmt: (n: number) => string; diffFmt: (n: number) => string }
const ROWS: Row[] = [
  { key: "revenue",            label: "Revenue (ex tax)",    fmt: usd,                         diffFmt: usdS },
  { key: "nights",             label: "Nights",              fmt: num,                         diffFmt: n => `${n > 0 ? "+" : n < 0 ? "−" : ""}${num(Math.abs(n))}` },
  { key: "occupancy",          label: "Occupancy",           fmt: n => `${n.toFixed(1)}%`,     diffFmt: n => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(1)} pts` },
  { key: "adr",                label: "ADR",                 fmt: usd,                         diffFmt: usdS },
  { key: "channelFees",        label: "Channel fees",        fmt: usd,                         diffFmt: usdS },
  { key: "coreExpenses",       label: "Core expenses",       fmt: usd,                         diffFmt: usdS },
  { key: "profit",             label: "Operating profit",    fmt: usd,                         diffFmt: usdS },
  { key: "ownershipCosts",     label: "Ownership costs",     fmt: usd,                         diffFmt: usdS },
  { key: "profitAfterOwnership", label: "Profit after ownership costs", fmt: usd,              diffFmt: usdS },
  { key: "additionalExpenses", label: "Extra expenses",      fmt: usd,                         diffFmt: usdS },
  { key: "keptRevenue",        label: "Kept revenue (cancelled)", fmt: usd,                    diffFmt: usdS },
]

type AnyMetrics = UnitMetrics | PortfolioMetrics

// Ownership costs of one unit or the portfolio for one period: total = null when something is not entered.
type Own = { total: number | null; missing: boolean; missingLabel: string } | null
const ownOfUnit = (p: OwnershipParts | null): Own => p && { total: p.total, missing: p.total == null, missingLabel: "not entered" }

// null = "no data": booking figures need bookings, expense figures need expense rows, ownership figures need ownership costs.
function valueOf(m: AnyMetrics, key: MetricKey, profit: number | null, hasMapping: boolean, own: Own = null): number | null {
  switch (key) {
    case "revenue": case "nights": case "channelFees": return m.hasBookings ? m[key] : null
    case "occupancy": return m.occupancy
    case "adr":       return m.adr
    case "keptRevenue": return m.hasBookings || m.keptRevenue > 0 ? m.keptRevenue : null
    case "coreExpenses": case "additionalExpenses": return hasMapping && m.hasExpenses ? m[key] : null
    case "profit": return profit
    case "ownershipCosts": return own?.total ?? null
    case "profitAfterOwnership": return profitAfterOwnership(profit, own?.total ?? null)
  }
}

const TONE = { good: "text-emerald-600 dark:text-emerald-400", bad: "text-red-600 dark:text-red-400", neutral: "text-muted-foreground" }
const NoData = () => <span className="text-xs text-muted-foreground/70 italic">no data</span>
const NotEntered = ({ label }: { label: string }) => <span className="text-xs text-amber-600 dark:text-amber-400 italic" data-testid="not-entered">{label}</span>
// What an empty cell says: ownership figures with missing costs say "not entered" (or "incomplete" for the portfolio).
function Empty({ k, own, profit }: { k: MetricKey; own: Own; profit: number | null }) {
  if (k === "ownershipCosts" && own?.missing) return <NotEntered label={own.missingLabel} />
  if (k === "profitAfterOwnership" && own?.missing && profit != null) return <NotEntered label={own.missingLabel} />
  return <NoData />
}

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="flex items-center gap-1 rounded-xl bg-muted p-1 w-fit">
      {options.map(o => (
        <button key={o.value} type="button" onClick={() => onChange(o.value)}
          className={cn("rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
            value === o.value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

function Select({ label, value, options, onChange }: { label: string; value: number; options: { value: number; label: string }[]; onChange: (v: number) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm text-muted-foreground">
      {label}
      <select value={value} onChange={e => onChange(Number(e.target.value))}
        className="rounded-lg border border-border bg-card px-2 py-1.5 text-sm text-foreground">
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  )
}

function Card({ title, subtitle, children, className, testId }: { title: React.ReactNode; subtitle?: React.ReactNode; children: React.ReactNode; className?: string; testId?: string }) {
  return (
    <div className={cn("rounded-xl border border-border bg-card p-5", className)} data-testid={testId}>
      <div className="mb-3">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        {subtitle && <div className="mt-0.5 text-xs text-muted-foreground">{subtitle}</div>}
      </div>
      {children}
    </div>
  )
}

// One metric table: both periods side by side with the change in dollars (or points) and percent.
function MetricTable({ cur, prev, curProfit, prevProfit, hasMapping, curLabel, prevLabel, curOwn = null, prevOwn = null }: {
  cur: AnyMetrics; prev: AnyMetrics; curProfit: number | null; prevProfit: number | null; hasMapping: boolean; curLabel: string; prevLabel: string
  curOwn?: Own; prevOwn?: Own
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th className="py-2 pr-4 text-left font-medium">Metric</th>
            <th className="py-2 px-3 text-right font-medium">{curLabel}</th>
            <th className="py-2 px-3 text-right font-medium">{prevLabel}</th>
            <th className="py-2 px-3 text-right font-medium">Change</th>
            <th className="py-2 pl-3 text-right font-medium">%</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map(r => {
            const a = valueOf(cur, r.key, curProfit, hasMapping, curOwn), b = valueOf(prev, r.key, prevProfit, hasMapping, prevOwn)
            const c = change(a, b, r.key)
            return (
              <tr key={r.key} data-metric={r.key} className={cn("border-b border-border/50 last:border-0", (r.key === "profit" || r.key === "profitAfterOwnership") && "font-semibold",
                (r.key === "additionalExpenses" || r.key === "keptRevenue") && "text-muted-foreground")}>
                <td className="py-2 pr-4">{r.label}</td>
                <td className="py-2 px-3 text-right tabular-nums">{a == null ? <Empty k={r.key} own={curOwn} profit={curProfit} /> : r.fmt(a)}</td>
                <td className="py-2 px-3 text-right tabular-nums">{b == null ? <Empty k={r.key} own={prevOwn} profit={prevProfit} /> : r.fmt(b)}</td>
                <td className={cn("py-2 px-3 text-right tabular-nums", TONE[c.tone])}>{c.diff == null ? "—" : r.diffFmt(c.diff)}</td>
                <td className={cn("py-2 pl-3 text-right tabular-nums", TONE[c.tone])}>{c.pct == null ? "—" : `${c.pct > 0 ? "+" : ""}${c.pct.toFixed(1)}%`}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

type UnitRow = { unit: CompareUnit; building: UnitBuilding | null; cur: UnitMetrics; prev: UnitMetrics; curOwn: OwnershipParts | null; prevOwn: OwnershipParts | null }

export function CompareClient({ bookings, properties, buildings, expenses, today, ownership = [], rents = [] }: {
  bookings: CompareBooking[]; properties: CompareProperty[]; buildings: UnitBuilding[]; expenses: ExpenseInputRow[]; today: string
  ownership?: OwnershipCostRow[]   // per building and year (Settings -> Ownership costs)
  rents?: LongTermRent[]           // long-term rents (Settings -> Long-term rents), for the whole-building view
}) {
  const thisYear  = Number(today.slice(0, 4))
  const thisMonth = Number(today.slice(5, 7))
  const firstYear = useMemo(() => {
    const ys = [...bookings.map(b => Number(b.arrival.slice(0, 4))), ...expenses.map(e => Number(e.source_year ?? e.expense_date.slice(0, 4)))]
    return ys.length ? Math.min(...ys) : thisYear - 1
  }, [bookings, expenses, thisYear])
  const years = Array.from({ length: thisYear - firstYear + 1 }, (_, i) => thisYear - i)

  const [mode, setMode]               = useState<CompareMode>("year")
  const [year, setYear]               = useState(thisYear)
  const [compareYear, setCompareYear] = useState(thisYear - 1)
  const [month, setMonth]             = useState(thisMonth)
  const [subtractFees, setSubtractFees] = useState(false)
  const [includeLongTerm, setIncludeLongTerm] = useState(false)   // long-term tenants (booking_overrides) left out by default
  const [showInactive, setShowInactive]       = useState(true)
  const [selected, setSelected]       = useState<string | null>(null)
  const topRef = useRef<HTMLDivElement>(null)

  const safeMonth = year === thisYear ? Math.min(month, thisMonth) : month
  const cmp = useMemo(() => comparePeriods(mode, { year, compareYear, month: safeMonth }, today), [mode, year, compareYear, safeMonth, today])
  const caption = periodCaption(cmp)

  const units = useMemo(() => buildUnits(properties, buildings, bookings), [properties, buildings, bookings])
  const buildingOf = useMemo(() => new Map(buildings.map(b => [b.building, b])), [buildings])

  // A unit's mortgage, insurance and property tax for a period (null when the unit has no building mapping).
  const ownOf = (unit: CompareUnit, building: UnitBuilding | null, p: Period): OwnershipParts | null =>
    building && unit.scope ? ownershipForUnit(ownership.find(o => o.building === building.building && o.year === Number(p.start.slice(0, 4))), building, unit.scope, p) : null

  const rows: UnitRow[] = useMemo(() => units.map(unit => {
    const building = unit.building ? buildingOf.get(unit.building) ?? null : null
    return {
      unit, building,
      cur : unitMetrics(unit, bookings, expenses, building, cmp.current,  mode, { includeLongTerm }),
      prev: unitMetrics(unit, bookings, expenses, building, cmp.previous, mode, { includeLongTerm }),
      curOwn : ownOf(unit, building, cmp.current),
      prevOwn: ownOf(unit, building, cmp.previous),
    }
  // Active units always; inactive ones only when they had bookings in one of the two periods, and only while
  // "Show inactive units" is on. The portfolio totals cover exactly the units listed.
  }).filter(r => r.unit.active || (showInactive && (r.cur.hasBookings || r.prev.hasBookings))),
  [units, buildingOf, bookings, expenses, cmp, mode, includeLongTerm, showInactive, ownership])
  const excludedStays = rows.reduce((t, r) => t + r.cur.excludedStays + r.prev.excludedStays, 0)

  const pCur  = portfolioMetrics(rows.map(r => r.cur))
  const pPrev = portfolioMetrics(rows.map(r => r.prev))
  // Portfolio ownership: a total only when every listed unit has its costs entered; otherwise "incomplete".
  const portOwn = (list: (OwnershipParts | null)[]): Own => {
    const o = portfolioOwnership(list.filter((x): x is OwnershipParts => !!x))
    return { total: o.complete ? o.total : null, missing: !o.complete, missingLabel: `incomplete (${o.missingUnits} unit${o.missingUnits === 1 ? "" : "s"} not entered)` }
  }
  const pCurOwn = portOwn(rows.map(r => r.curOwn)), pPrevOwn = portOwn(rows.map(r => r.prevOwn))
  const label = (p: Period) => mode === "year" ? String(p.year) : `${MONTHS[(p.month ?? 1) - 1]} ${p.year}`
  const noTax = [pCur.bookingsWithoutTax, pPrev.bookingsWithoutTax]
  const detail = rows.find(r => r.unit.id === selected) ?? null

  // Opening or closing a unit brings the top of the comparison into view (the detail replaces the tables).
  useEffect(() => { if (selected) topRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" }) }, [selected])

  const notes = (r: UnitRow) => {
    const n: string[] = []
    if (r.building && Number(r.building.short_term_share_pct ?? 100) < 100) {
      n.push("short-term share of building costs; long-term rent is not included")
      n.push(`ownership costs at the ${Number(r.building.short_term_share_pct)}% short-term share (change it in Settings → Ownership costs)`)
    }
    if (r.building?.kind === "duplex") {
      const up = Number(r.building.upper_split_pct ?? 50)
      n.push(`shared costs split ${up % 1 ? up.toFixed(1) : up}/${(100 - up) % 1 ? (100 - up).toFixed(1) : 100 - up}`)
    }
    const sold = ownedUntilOf(r.building)
    if (sold && (r.curOwn?.cutAt || r.curOwn?.afterSale || r.prevOwn?.cutAt || r.prevOwn?.afterSale))
      n.push(`owned until ${sold}: ownership costs stop after that date (change it in Settings → Ownership costs)`)
    if (!r.building) n.push("no expense data for this unit, so no profit")
    return n
  }

  const open = (id: string) => setSelected(id)

  return (
    <div className="space-y-4" ref={topRef}>
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-3">
        <Toggle value={mode} onChange={setMode}
          options={[{ value: "year", label: "Year vs year" }, { value: "month", label: "Month vs same month last year" }]} />
        {mode === "year" ? (
          <>
            <Select label="Year" value={year} onChange={setYear} options={years.map(y => ({ value: y, label: String(y) }))} />
            <Select label="vs" value={compareYear} onChange={setCompareYear} options={years.filter(y => y !== year).map(y => ({ value: y, label: String(y) }))} />
          </>
        ) : (
          <>
            <Select label="Month" value={safeMonth} onChange={setMonth}
              options={MONTHS.map((m, i) => ({ value: i + 1, label: m })).filter(o => year < thisYear || o.value <= thisMonth)} />
            <Select label="Year" value={year} onChange={setYear} options={years.slice(0, -1).map(y => ({ value: y, label: String(y) }))} />
          </>
        )}
        <label className="ml-auto flex items-center gap-2 text-sm text-muted-foreground cursor-pointer select-none">
          <input type="checkbox" checked={subtractFees} onChange={e => setSubtractFees(e.target.checked)} className="size-4 accent-primary" />
          Subtract channel fees
        </label>
        <label className="flex items-center gap-2 text-sm text-muted-foreground cursor-pointer select-none">
          <input type="checkbox" data-testid="include-long-term" checked={includeLongTerm} onChange={e => setIncludeLongTerm(e.target.checked)} className="size-4 accent-primary" />
          Include long-term tenants
        </label>
        <label className="flex items-center gap-2 text-sm text-muted-foreground cursor-pointer select-none">
          <input type="checkbox" data-testid="show-inactive" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} className="size-4 accent-primary" />
          Show inactive units
        </label>
      </div>

      {/* What is being compared, in plain words, right under the selectors */}
      <div className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground space-y-1" data-testid="period-caption">
        <p className="text-sm font-medium text-foreground">{caption}</p>
        <p>
          Revenue excludes tax and is counted by night stayed. {cmp.expenseBasis}. Operating profit = revenue − core expenses
          {subtractFees ? " − channel fees" : ""}; extra expenses (furniture and decor, repairs and other one-offs) and kept revenue are never in profit.
        </p>
        <p data-testid="ownership-caption">
          Profit after ownership costs = operating profit − mortgage, insurance and property tax (Settings → Ownership costs), prorated to the dates
          compared: mortgage by months ({periodShare(cmp.current).months.toFixed(2)} of 12), insurance and tax by days ({periodShare(cmp.current).days} of the year).
          Duplex costs are split Upper/Lower; a single building counts at its short-term share.
        </p>
        {(noTax[0] > 0 || noTax[1] > 0) && (
          <p>{noTax[0]} booking{noTax[0] === 1 ? "" : "s"} in {label(cmp.current)} and {noTax[1]} in {label(cmp.previous)} without tax detail (counted at their full amount).</p>
        )}
        {!includeLongTerm && excludedStays > 0 && (
          <p data-testid="long-term-note">
            {excludedStays} long-term stay{excludedStays === 1 ? "" : "s"} excluded (revenue, nights and available nights). Turn on “Include long-term tenants” to count {excludedStays === 1 ? "it" : "them"}.
          </p>
        )}
      </div>

      {detail ? (
        <>
          <button type="button" onClick={() => setSelected(null)} data-testid="back-to-units"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted transition-colors">
            <ArrowLeft className="size-4" /> Back to all units
          </button>
          <UnitDetail row={detail} bookings={bookings} expenses={expenses} periods={[cmp.current, cmp.previous]} caption={caption}
            curLabel={label(cmp.current)} prevLabel={label(cmp.previous)} subtractFees={subtractFees} notes={notes(detail)} includeLongTerm={includeLongTerm}
            mode={mode} ownership={ownership} rents={rents} />
        </>
      ) : (
        <>
          {/* Portfolio */}
          <Card title="Portfolio" subtitle={<>{caption} · {rows.length} units</>} testId="portfolio">
            <MetricTable cur={pCur} prev={pPrev} curProfit={portfolioProfit(pCur, subtractFees)} prevProfit={portfolioProfit(pPrev, subtractFees)} curOwn={pCurOwn} prevOwn={pPrevOwn}
              hasMapping curLabel={label(cmp.current)} prevLabel={label(cmp.previous)} />
          </Card>

          {/* Per unit */}
          <Card title="By unit" testId="by-unit" subtitle={<>
            <span className="block">{caption}</span>
            <span className="block">{CELL_EXPLANATION} Click a unit (or press Enter on it) for its month-by-month detail.</span>
          </>}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th className="py-2 pr-4 text-left font-medium">Unit</th>
                    {ROWS.map(r => <th key={r.key} className="py-2 px-3 text-right font-medium whitespace-nowrap">{r.label.replace(" (ex tax)", "").replace(" (cancelled)", "")}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => {
                    const hasMap = !!r.building
                    const cp = unitProfit(r.cur, hasMap, subtractFees), pp = unitProfit(r.prev, hasMap, subtractFees)
                    return (
                      <tr key={r.unit.id} data-unit={r.unit.name}
                        role="button" tabIndex={0} aria-label={`Show month-by-month details for ${r.unit.name}`}
                        onClick={() => open(r.unit.id)}
                        onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(r.unit.id) } }}
                        className="group border-b border-border/50 last:border-0 align-top cursor-pointer transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
                        <td className="py-2 pr-4">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-foreground group-hover:underline">{r.unit.name}</span>
                            {!r.unit.active && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">inactive</span>}
                          </div>
                          {notes(r).map(n => <div key={n} className="text-[11px] text-muted-foreground">{n}</div>)}
                          <div className="mt-0.5 inline-flex items-center text-[11px] font-medium text-primary">Details <ChevronRight className="size-3" /></div>
                        </td>
                        {ROWS.map(m => {
                          const co = ownOfUnit(r.curOwn), po = ownOfUnit(r.prevOwn)
                          const a = valueOf(r.cur, m.key, cp, hasMap, co), b = valueOf(r.prev, m.key, pp, hasMap, po)
                          const c = change(a, b, m.key)
                          return (
                            <td key={m.key} className="py-2 px-3 text-right tabular-nums whitespace-nowrap">
                              <div>{a == null ? <Empty k={m.key} own={co} profit={cp} /> : m.fmt(a)}</div>
                              <div className="text-xs text-muted-foreground">{b == null ? <Empty k={m.key} own={po} profit={pp} /> : m.fmt(b)}</div>
                              <div className={cn("text-xs", TONE[c.tone])}>
                                {c.diff == null ? "—" : `${m.diffFmt(c.diff)}${c.pct == null ? "" : ` (${c.pct > 0 ? "+" : ""}${c.pct.toFixed(0)}%)`}`}
                              </div>
                            </td>
                          )
                        })}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}

// The three parts of a unit's ownership costs, both periods, each "not entered" when missing.
function OwnershipBreakdown({ row, curLabel, prevLabel }: { row: UnitRow; curLabel: string; prevLabel: string }) {
  const a = row.curOwn, b = row.prevOwn
  if (!a || !b) return null
  const share = Math.round(a.share * 1000) / 10
  const parts: { key: "mortgage" | "insurance" | "tax" | "total"; label: string }[] = [
    { key: "mortgage", label: "Mortgage" }, { key: "insurance", label: "Insurance" }, { key: "tax", label: "Property tax" }, { key: "total", label: "Ownership costs" },
  ]
  const show = (p: OwnershipParts, k: (typeof parts)[number]["key"]) => {
    const v = p[k]
    if ((k === "insurance" || k === "tax") && p.escrow) return <span className="text-xs text-muted-foreground italic">in mortgage</span>
    return v == null ? <NotEntered label="not entered" /> : usd(v)
  }
  return (
    <>
      <h3 className="mt-5 mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Ownership costs</h3>
      <p className="mb-2 text-[11px] text-muted-foreground" data-testid="ownership-share">
        {share === 100 ? "The whole building's costs." : `${share}% of the building's costs${row.building?.kind === "duplex" ? ` (${row.unit.scope === "upper" ? "Upper" : "Lower"} share)` : " (short-term share; change it in Settings → Ownership costs)"}.`}
      </p>
      <table className="w-full text-sm" data-testid="ownership-breakdown">
        <thead><tr className="border-b border-border text-xs text-muted-foreground">
          <th className="py-1.5 pr-4 text-left font-medium">Part</th>
          <th className="py-1.5 px-3 text-right font-medium">{curLabel}</th>
          <th className="py-1.5 px-3 text-right font-medium">{prevLabel}</th>
        </tr></thead>
        <tbody>{parts.map(p => (
          <tr key={p.key} data-part={p.key} className={cn("border-b border-border/50 last:border-0", p.key === "total" && "font-medium")}>
            <td className="py-1.5 pr-4">{p.label}</td>
            <td className="py-1.5 px-3 text-right tabular-nums">{show(a, p.key)}</td>
            <td className="py-1.5 px-3 text-right tabular-nums">{show(b, p.key)}</td>
          </tr>
        ))}</tbody>
      </table>
    </>
  )
}

type ChartMetric = "revenue" | "nights" | "coreExpenses" | "profit"
const CHART_METRICS: { value: ChartMetric; label: string }[] = [
  { value: "revenue", label: "Revenue" }, { value: "nights", label: "Nights" }, { value: "coreExpenses", label: "Core expenses" }, { value: "profit", label: "Operating profit" },
]

function UnitDetail({ row, bookings, expenses, periods, caption, curLabel, prevLabel, subtractFees, notes, includeLongTerm, mode = "year", ownership = [], rents = [] }: {
  row: UnitRow; bookings: CompareBooking[]; expenses: ExpenseInputRow[]; periods: [Period, Period]; caption: string
  curLabel: string; prevLabel: string; subtractFees: boolean; notes: string[]; includeLongTerm: boolean
  mode?: CompareMode; ownership?: OwnershipCostRow[]; rents?: LongTermRent[]
}) {
  const [metric, setMetric] = useState<ChartMetric>("revenue")
  const hasMap = !!row.building
  const [pA, pB] = periods
  const yearView = pA.month == null
  // Bars and columns are named by year (month view labels would repeat the month name).
  const kA = String(pA.year), kB = pB.year === pA.year ? `${pB.year} ` : String(pB.year)

  // Month by month for both compared periods, each clipped to its period, expenses by expense date.
  const monthly = useMemo(() => ({
    a: unitMonthly(row.unit, bookings, expenses, row.building, pA, { includeLongTerm }),
    b: unitMonthly(row.unit, bookings, expenses, row.building, pB, { includeLongTerm }),
  }), [row, bookings, expenses, pA, pB, includeLongTerm])

  const pick = (m: UnitMetrics | null): number | null => {
    if (!m) return null
    if (metric === "revenue")      return m.hasBookings ? m.revenue : null
    if (metric === "nights")       return m.hasBookings ? m.nights : null
    if (metric === "coreExpenses") return hasMap && m.hasExpenses ? m.coreExpenses : null
    return unitProfit(m, hasMap, subtractFees)
  }
  const series = MONTHS.map((name, i) => ({ month: name, [kA]: pick(monthly.a[i]), [kB]: pick(monthly.b[i]) }))
  const total = (k: string) => { const v = series.map(s => s[k] as number | null).filter((x): x is number => x != null); return v.length ? v.reduce((t, x) => t + x, 0) : null }
  const fmt = (v: number | null) => (v == null ? <NoData /> : metric === "nights" ? num(v) : usd(v))

  const categoryTable = (title: string, testId: string, pickList: (m: UnitMetrics) => CategoryAmount[], key: "coreExpenses" | "additionalExpenses") => {
    const names = [...new Set([...pickList(row.cur), ...pickList(row.prev)].map(c => c.category))].sort()
    const cats = names.map(n => ({ category: n, a: pickList(row.cur).find(c => c.category === n)?.amount ?? null, b: pickList(row.prev).find(c => c.category === n)?.amount ?? null }))
    return (
      <>
        <h3 className="mt-5 mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
        {cats.length === 0 ? <NoData /> : (
          <table className="w-full text-sm" data-testid={testId}>
            <thead><tr className="border-b border-border text-xs text-muted-foreground">
              <th className="py-1.5 pr-4 text-left font-medium">Category</th>
              <th className="py-1.5 px-3 text-right font-medium">{curLabel}</th>
              <th className="py-1.5 px-3 text-right font-medium">{prevLabel}</th>
              <th className="py-1.5 pl-3 text-right font-medium">Change</th>
            </tr></thead>
            <tbody>{cats.map(c => {
              const ch = change(c.a ?? (row.cur.hasExpenses ? 0 : null), c.b ?? (row.prev.hasExpenses ? 0 : null), key)
              return (
                <tr key={c.category} data-category={c.category} className="border-b border-border/50 last:border-0">
                  <td className="py-1.5 pr-4">{CATEGORY_LABEL[c.category] ?? c.category}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums">{c.a == null ? (row.cur.hasExpenses ? usd(0) : <NoData />) : usd(c.a)}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums">{c.b == null ? (row.prev.hasExpenses ? usd(0) : <NoData />) : usd(c.b)}</td>
                  <td className={cn("py-1.5 pl-3 text-right tabular-nums", TONE[ch.tone])}>{ch.diff == null ? "—" : usdS(ch.diff)}</td>
                </tr>
              )
            })}</tbody>
          </table>
        )}
      </>
    )
  }

  return (
    <Card testId="unit-detail" title={<>{row.unit.name}{!row.unit.active && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">inactive</span>}</>}
      subtitle={<>{caption}{notes.length > 0 && <> · {notes.join(" · ")}</>}</>}>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div>
          <MetricTable cur={row.cur} prev={row.prev} curProfit={unitProfit(row.cur, hasMap, subtractFees)} prevProfit={unitProfit(row.prev, hasMap, subtractFees)}
            hasMapping={hasMap} curLabel={curLabel} prevLabel={prevLabel} curOwn={ownOfUnit(row.curOwn)} prevOwn={ownOfUnit(row.prevOwn)} />
          <OwnershipBreakdown row={row} curLabel={curLabel} prevLabel={prevLabel} />
          {categoryTable("Core expenses by category", "core-categories", m => m.coreByCategory, "coreExpenses")}
          {categoryTable("Extra expenses by category (never in profit)", "extra-categories", m => m.extraByCategory, "additionalExpenses")}
          <WholeBuilding row={row} bookings={bookings} expenses={expenses} periods={periods} mode={mode} subtractFees={subtractFees}
            includeLongTerm={includeLongTerm} ownership={ownership} rents={rents} curLabel={curLabel} prevLabel={prevLabel} />
        </div>
        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Month by month</h3>
            <Toggle value={metric} onChange={setMetric} options={CHART_METRICS} />
          </div>
          <div data-testid="monthly-chart">
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis dataKey="month" tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={(v: number) => (metric === "nights" ? String(v) : `$${Math.round(v / 1000)}k`)} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} width={48} />
                <Tooltip formatter={(v: unknown) => (typeof v === "number" ? (metric === "nights" ? num(v) : usd(v)) : "no data")}
                  contentStyle={{ background: "var(--card)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey={kA} fill="var(--chart-1)" radius={[3, 3, 0, 0]} />
                <Bar dataKey={kB} fill="var(--chart-2)" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <table className="mt-3 w-full text-xs" data-testid="monthly-table">
            <thead><tr className="border-b border-border text-muted-foreground">
              <th className="py-1 pr-3 text-left font-medium">Month</th>
              <th className="py-1 px-2 text-right font-medium">{kA}</th>
              <th className="py-1 pl-2 text-right font-medium">{kB}</th>
            </tr></thead>
            <tbody>
              {series.map(s => (
                <tr key={s.month} className="border-b border-border/40">
                  <td className="py-1 pr-3">{s.month}</td>
                  <td className="py-1 px-2 text-right tabular-nums">{fmt(s[kA] as number | null)}</td>
                  <td className="py-1 pl-2 text-right tabular-nums">{fmt(s[kB] as number | null)}</td>
                </tr>
              ))}
              {yearView && (
                <tr className="font-medium" data-testid="monthly-total">
                  <td className="py-1 pr-3">Total</td>
                  <td className="py-1 px-2 text-right tabular-nums">{fmt(total(kA))}</td>
                  <td className="py-1 pl-2 text-right tabular-nums">{fmt(total(kB))}</td>
                </tr>
              )}
            </tbody>
          </table>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {yearView
              ? "Each month is cut to the compared period, so the months add up to the period."
              : `Months of each year up to the compared month; the ${MONTHS[(pA.month ?? 1) - 1]} figures are the compared period.`}
            {" "}Expenses by expense date; empty months have no data.
          </p>
        </div>
      </div>
    </Card>
  )
}

// ── Whole building (a single building that is partly long-term, e.g. Morrison) ──
// The short-term (25% share) figures above stay as they are; this adds the long-term rents and counts the building's
// costs at 100%. lib/building.ts has the rules (proration, the flagged long-term stay, missing data).
function WholeBuilding({ row, bookings, expenses, periods, mode, subtractFees, includeLongTerm, ownership, rents, curLabel, prevLabel }: {
  row: UnitRow; bookings: CompareBooking[]; expenses: ExpenseInputRow[]; periods: [Period, Period]; mode: CompareMode; subtractFees: boolean
  includeLongTerm: boolean; ownership: OwnershipCostRow[]; rents: LongTermRent[]; curLabel: string; prevLabel: string
}) {
  const b = row.building
  if (!b || b.kind !== "single" || Number(b.short_term_share_pct ?? 100) >= 100) return null
  const calc = (m: UnitMetrics, p: Period): BuildingProfit => buildingProfit({
    shortTermRevenue: m.revenue, channelFees: m.channelFees, subtractChannelFees: subtractFees,
    longTerm: longTermIncome(rents, b.building, bookings, row.unit.memberIds, p, includeLongTerm),
    coreExpensesTotal: buildingCoreExpenses(expenses, b, p, mode)?.total ?? null,
    ownership: buildingOwnership(ownership.find(o => o.building === b.building && o.year === p.year), b, p),
  })
  const A = calc(row.cur, periods[0]), B = calc(row.prev, periods[1])
  const catsA = buildingCoreExpenses(expenses, b, periods[0], mode)?.byCategory ?? [], catsB = buildingCoreExpenses(expenses, b, periods[1], mode)?.byCategory ?? []
  const catNames = [...new Set([...catsA, ...catsB].map(c => c.category))].sort()
  const incomplete = A.incomplete.length > 0 || B.incomplete.length > 0
  const NE = () => <NotEntered label="not entered" />
  const INC = () => <NotEntered label="incomplete" />

  type Line = { key: string; label: string; a: number | null; b: number | null; empty: (x: BuildingProfit) => React.ReactNode; k: MetricKey; strong?: boolean; sub?: boolean }
  const unitLines: Line[] = A.longTerm.units.map((u, i) => ({
    key: `rent-${u.unit}`, label: u.unit, a: u.amount, b: B.longTerm.units.find(x => x.unit === u.unit)?.amount ?? null, empty: () => <NE />, k: "revenue", sub: true,
  }))
  const flaggedA = A.longTerm.flagged.reduce((t, f) => t + f.amount, 0), flaggedB = B.longTerm.flagged.reduce((t, f) => t + f.amount, 0)
  const showFlagged = A.longTerm.flagged.length > 0 || B.longTerm.flagged.length > 0
  const lines: Line[] = [
    { key: "shortTermRevenue", label: "Short-term revenue", a: A.shortTermRevenue, b: B.shortTermRevenue, empty: () => <NoData />, k: "revenue" },
    { key: "longTermRent", label: "Long-term rent income", a: A.longTerm.total, b: B.longTerm.total, empty: () => <NE />, k: "revenue" },
    ...unitLines,
    ...(showFlagged ? [{ key: "flaggedStay", label: includeLongTerm ? "Flagged long-term stay (already in short-term revenue)" : "Flagged long-term stay (lease booked in OwnerRez)",
      a: includeLongTerm ? 0 : flaggedA, b: includeLongTerm ? 0 : flaggedB, empty: () => <NoData />, k: "revenue" as MetricKey, sub: true }] : []),
    { key: "totalIncome", label: "Total building income", a: A.totalIncome, b: B.totalIncome, empty: () => <INC />, k: "revenue", strong: true },
    { key: "coreExpenses", label: "Building expenses (100%)", a: A.coreExpenses, b: B.coreExpenses, empty: () => <NoData />, k: "coreExpenses" },
    ...catNames.map(n => ({ key: `cat-${n}`, label: CATEGORY_LABEL[n] ?? n, a: catsA.find(c => c.category === n)?.total ?? (A.coreExpenses == null ? null : 0),
      b: catsB.find(c => c.category === n)?.total ?? (B.coreExpenses == null ? null : 0), empty: () => <NoData />, k: "coreExpenses" as MetricKey, sub: true })),
    ...(subtractFees ? [{ key: "channelFees", label: "Channel fees", a: A.channelFees, b: B.channelFees, empty: () => <NoData />, k: "channelFees" as MetricKey }] : []),
    { key: "profitBefore", label: "Building profit before ownership costs", a: A.profitBefore, b: B.profitBefore, empty: () => <INC />, k: "profit", strong: true },
    { key: "mortgage", label: "Mortgage (100%)", a: A.ownership.mortgage, b: B.ownership.mortgage, empty: () => <NE />, k: "ownershipCosts", sub: true },
    { key: "insurance", label: "Insurance (100%)", a: A.ownership.insurance, b: B.ownership.insurance, empty: () => <NE />, k: "ownershipCosts", sub: true },
    { key: "tax", label: "Property tax (100%)", a: A.ownership.tax, b: B.ownership.tax, empty: () => <NE />, k: "ownershipCosts", sub: true },
    { key: "ownership", label: "Ownership costs (100%)", a: A.ownership.total, b: B.ownership.total, empty: () => <NE />, k: "ownershipCosts" },
    { key: "profitAfter", label: "Building profit after ownership costs", a: A.profitAfter, b: B.profitAfter, empty: () => <INC />, k: "profitAfterOwnership", strong: true },
  ]
  return (
    <div data-testid="whole-building">
      <h3 className="mt-6 mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Whole building{incomplete && <span className="ml-2 normal-case tracking-normal text-amber-600 dark:text-amber-400" data-testid="building-incomplete">incomplete</span>}
      </h3>
      <p className="mb-2 text-[11px] text-muted-foreground">
        {b.building}: short-term revenue plus long-term rents, with every building cost at 100% (not the {Number(b.short_term_share_pct)}% short-term share used above).
        Rents are prorated by days (Settings → Long-term rents). {includeLongTerm
          ? "The flagged long-term stay is counted in short-term revenue (Include long-term tenants is on), so it is not added to long-term rent."
          : "The flagged long-term stay counts as long-term rent income, not short-term revenue."}
        {" "}A rent entered for the short-term unit is not counted on nights that stay covers.
      </p>
      <table className="w-full text-sm" data-testid="building-table">
        <thead><tr className="border-b border-border text-xs text-muted-foreground">
          <th className="py-1.5 pr-4 text-left font-medium">Item</th>
          <th className="py-1.5 px-3 text-right font-medium">{curLabel}</th>
          <th className="py-1.5 px-3 text-right font-medium">{prevLabel}</th>
          <th className="py-1.5 pl-3 text-right font-medium">Change</th>
        </tr></thead>
        <tbody>{lines.map(l => {
          const ch = change(l.a, l.b, l.k)
          return (
            <tr key={l.key} data-line={l.key} className={cn("border-b border-border/50 last:border-0", l.strong && "font-semibold", l.sub && "text-xs text-muted-foreground")}>
              <td className={cn("py-1.5 pr-4", l.sub && "pl-4")}>{l.label}</td>
              <td className="py-1.5 px-3 text-right tabular-nums">{l.a == null ? l.empty(A) : usd(l.a)}</td>
              <td className="py-1.5 px-3 text-right tabular-nums">{l.b == null ? l.empty(B) : usd(l.b)}</td>
              <td className={cn("py-1.5 pl-3 text-right tabular-nums", TONE[ch.tone])}>{ch.diff == null ? "—" : usdS(ch.diff)}</td>
            </tr>
          )
        })}</tbody>
      </table>
      {incomplete && (
        <ul className="mt-2 space-y-0.5 text-[11px] text-amber-600 dark:text-amber-400" data-testid="building-missing">
          {A.incomplete.map(m => <li key={`a-${m}`}>{curLabel}: {m}</li>)}
          {B.incomplete.map(m => <li key={`b-${m}`}>{prevLabel}: {m}</li>)}
        </ul>
      )}
    </div>
  )
}
