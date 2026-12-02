"use client"

import { useMemo, useState } from "react"
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import { cn } from "@/lib/utils"
import {
  buildUnits, change, comparePeriods, monthPeriods, portfolioMetrics, portfolioProfit, unitMetrics, unitProfit,
  type CompareBooking, type CompareMode, type CompareProperty, type CompareUnit, type ExpenseInputRow, type MetricKey,
  type PortfolioMetrics, type UnitBuilding, type UnitMetrics,
} from "@/lib/compare"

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
  { key: "profit",             label: "Profit",              fmt: usd,                         diffFmt: usdS },
  { key: "additionalExpenses", label: "Additional expenses", fmt: usd,                         diffFmt: usdS },
  { key: "keptRevenue",        label: "Kept revenue (cancelled)", fmt: usd,                    diffFmt: usdS },
]

type AnyMetrics = UnitMetrics | PortfolioMetrics

// null = "no data": booking figures need bookings, expense figures need expense rows.
function valueOf(m: AnyMetrics, key: MetricKey, profit: number | null, hasMapping: boolean): number | null {
  switch (key) {
    case "revenue": case "nights": case "channelFees": return m.hasBookings ? m[key] : null
    case "occupancy": return m.occupancy
    case "adr":       return m.adr
    case "keptRevenue": return m.hasBookings || m.keptRevenue > 0 ? m.keptRevenue : null
    case "coreExpenses": case "additionalExpenses": return hasMapping && m.hasExpenses ? m[key] : null
    case "profit": return profit
  }
}

const TONE = { good: "text-emerald-600 dark:text-emerald-400", bad: "text-red-600 dark:text-red-400", neutral: "text-muted-foreground" }
const NoData = () => <span className="text-xs text-muted-foreground/70 italic">no data</span>

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="flex items-center gap-1 rounded-xl bg-muted p-1 w-fit">
      {options.map(o => (
        <button key={o.value} onClick={() => onChange(o.value)}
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

function Card({ title, subtitle, children, className }: { title: string; subtitle?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-xl border border-border bg-card p-5", className)}>
      <div className="mb-3">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        {subtitle && <div className="mt-0.5 text-xs text-muted-foreground">{subtitle}</div>}
      </div>
      {children}
    </div>
  )
}

// One metric table: both periods side by side with the change in dollars (or points) and percent.
function MetricTable({ cur, prev, curProfit, prevProfit, hasMapping, curLabel, prevLabel }: {
  cur: AnyMetrics; prev: AnyMetrics; curProfit: number | null; prevProfit: number | null; hasMapping: boolean; curLabel: string; prevLabel: string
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
            const a = valueOf(cur, r.key, curProfit, hasMapping), b = valueOf(prev, r.key, prevProfit, hasMapping)
            const c = change(a, b, r.key)
            return (
              <tr key={r.key} className={cn("border-b border-border/50 last:border-0", r.key === "profit" && "font-semibold",
                (r.key === "additionalExpenses" || r.key === "keptRevenue") && "text-muted-foreground")}>
                <td className="py-2 pr-4">{r.label}</td>
                <td className="py-2 px-3 text-right tabular-nums">{a == null ? <NoData /> : r.fmt(a)}</td>
                <td className="py-2 px-3 text-right tabular-nums">{b == null ? <NoData /> : r.fmt(b)}</td>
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

type UnitRow = { unit: CompareUnit; building: UnitBuilding | null; cur: UnitMetrics; prev: UnitMetrics }

export function CompareClient({ bookings, properties, buildings, expenses, today }: {
  bookings: CompareBooking[]; properties: CompareProperty[]; buildings: UnitBuilding[]; expenses: ExpenseInputRow[]; today: string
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
  const [selected, setSelected]       = useState<string | null>(null)

  const safeMonth = year === thisYear ? Math.min(month, thisMonth) : month
  const cmp = useMemo(() => comparePeriods(mode, { year, compareYear, month: safeMonth }, today), [mode, year, compareYear, safeMonth, today])

  const units = useMemo(() => buildUnits(properties, buildings, bookings), [properties, buildings, bookings])
  const buildingOf = useMemo(() => new Map(buildings.map(b => [b.building, b])), [buildings])

  const rows: UnitRow[] = useMemo(() => units.map(unit => {
    const building = unit.building ? buildingOf.get(unit.building) ?? null : null
    return {
      unit, building,
      cur : unitMetrics(unit, bookings, expenses, building, cmp.current,  mode),
      prev: unitMetrics(unit, bookings, expenses, building, cmp.previous, mode),
    }
  // Active units always; inactive ones only when they had bookings in one of the two periods.
  }).filter(r => r.unit.active || r.cur.hasBookings || r.prev.hasBookings), [units, buildingOf, bookings, expenses, cmp, mode])

  const pCur  = portfolioMetrics(rows.map(r => r.cur))
  const pPrev = portfolioMetrics(rows.map(r => r.prev))
  const label = (p: typeof cmp.current) => mode === "year" ? String(p.year) : `${MONTHS[(p.month ?? 1) - 1]} ${p.year}`
  const noTax = [pCur.bookingsWithoutTax, pPrev.bookingsWithoutTax]
  const detail = rows.find(r => r.unit.id === selected) ?? null

  const notes = (r: UnitRow) => {
    const n: string[] = []
    if (r.building && Number(r.building.short_term_share_pct ?? 100) < 100) n.push("short-term share of building costs; long-term rent is not included")
    if (r.building?.kind === "duplex") {
      const up = Number(r.building.upper_split_pct ?? 50)
      n.push(`shared costs split ${up % 1 ? up.toFixed(1) : up}/${(100 - up) % 1 ? (100 - up).toFixed(1) : 100 - up}`)
    }
    if (!r.building) n.push("no expense data for this unit, so no profit")
    return n
  }

  return (
    <div className="space-y-4">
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
      </div>

      <div className="text-xs text-muted-foreground space-y-0.5">
        <p><span className="font-medium text-foreground">{label(cmp.current)} vs {label(cmp.previous)}</span> · {cmp.label}{cmp.partial && " (the current period is not finished)"}</p>
        <p>
          Revenue excludes tax and is counted by night stayed. {cmp.expenseBasis}. Profit = revenue − core expenses
          {subtractFees ? " − channel fees" : ""}; additional expenses and kept revenue are never in profit.
        </p>
        {(noTax[0] > 0 || noTax[1] > 0) && (
          <p>{noTax[0]} booking{noTax[0] === 1 ? "" : "s"} in {label(cmp.current)} and {noTax[1]} in {label(cmp.previous)} without tax detail (counted at their full amount).</p>
        )}
      </div>

      {/* Portfolio */}
      <Card title="Portfolio" subtitle={`${rows.length} units`}>
        <MetricTable cur={pCur} prev={pPrev} curProfit={portfolioProfit(pCur, subtractFees)} prevProfit={portfolioProfit(pPrev, subtractFees)}
          hasMapping curLabel={label(cmp.current)} prevLabel={label(cmp.previous)} />
      </Card>

      {/* Per unit */}
      <Card title="By unit" subtitle="Each cell: this period, the earlier period below it, and the change. Click a unit for its month-by-month detail.">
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
                  <tr key={r.unit.id} className={cn("border-b border-border/50 last:border-0 align-top", selected === r.unit.id && "bg-muted/40")}>
                    <td className="py-2 pr-4">
                      <button onClick={() => setSelected(selected === r.unit.id ? null : r.unit.id)} className="text-left font-medium text-foreground hover:underline">
                        {r.unit.name}
                      </button>
                      {!r.unit.active && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">inactive</span>}
                      {notes(r).map(n => <div key={n} className="text-[11px] text-muted-foreground">{n}</div>)}
                    </td>
                    {ROWS.map(m => {
                      const a = valueOf(r.cur, m.key, cp, hasMap), b = valueOf(r.prev, m.key, pp, hasMap)
                      const c = change(a, b, m.key)
                      return (
                        <td key={m.key} className="py-2 px-3 text-right tabular-nums whitespace-nowrap">
                          <div>{a == null ? <NoData /> : m.fmt(a)}</div>
                          <div className="text-xs text-muted-foreground">{b == null ? <NoData /> : m.fmt(b)}</div>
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

      {detail && <UnitDetail row={detail} bookings={bookings} expenses={expenses} today={today} mode={mode}
        years={[cmp.current.year, cmp.previous.year]} curLabel={label(cmp.current)} prevLabel={label(cmp.previous)}
        subtractFees={subtractFees} notes={notes(detail)} onClose={() => setSelected(null)} />}
    </div>
  )
}

type ChartMetric = "revenue" | "coreExpenses" | "profit"

function UnitDetail({ row, bookings, expenses, today, mode, years, curLabel, prevLabel, subtractFees, notes, onClose }: {
  row: UnitRow; bookings: CompareBooking[]; expenses: ExpenseInputRow[]; today: string; mode: CompareMode; years: [number, number]
  curLabel: string; prevLabel: string; subtractFees: boolean; notes: string[]; onClose: () => void
}) {
  const [metric, setMetric] = useState<ChartMetric>("revenue")
  const hasMap = !!row.building
  const [yA, yB] = years

  // Month by month for both years, expenses by expense date. Months after today have no data.
  const series = useMemo(() => {
    const per = (y: number) => monthPeriods(y, today).map(p => p ? unitMetrics(row.unit, bookings, expenses, row.building, p, "month") : null)
    const a = per(yA), b = per(yB)
    const pick = (m: UnitMetrics | null) => {
      if (!m) return null
      if (metric === "revenue")      return m.hasBookings ? m.revenue : null
      if (metric === "coreExpenses") return hasMap && m.hasExpenses ? m.coreExpenses : null
      return unitProfit(m, hasMap, subtractFees)
    }
    return MONTHS.map((name, i) => ({ month: name, [String(yA)]: pick(a[i]), [String(yB)]: pick(b[i]) }))
  }, [row, bookings, expenses, today, yA, yB, metric, hasMap, subtractFees])

  const cats = useMemo(() => {
    const names = [...new Set([...row.cur.coreByCategory, ...row.prev.coreByCategory].map(c => c.category))].sort()
    return names.map(n => ({
      category: n,
      a: row.cur.coreByCategory.find(c => c.category === n)?.amount ?? null,
      b: row.prev.coreByCategory.find(c => c.category === n)?.amount ?? null,
    }))
  }, [row])

  return (
    <Card title={row.unit.name} subtitle={<>
      {!row.unit.active && "Inactive · "}{notes.join(" · ")}
      <button onClick={onClose} className="ml-3 text-xs underline">close</button>
    </>}>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div>
          <MetricTable cur={row.cur} prev={row.prev} curProfit={unitProfit(row.cur, hasMap, subtractFees)} prevProfit={unitProfit(row.prev, hasMap, subtractFees)}
            hasMapping={hasMap} curLabel={curLabel} prevLabel={prevLabel} />
          <h3 className="mt-5 mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Core expenses by category</h3>
          {cats.length === 0 ? <NoData /> : (
            <table className="w-full text-sm">
              <thead><tr className="border-b border-border text-xs text-muted-foreground">
                <th className="py-1.5 pr-4 text-left font-medium">Category</th>
                <th className="py-1.5 px-3 text-right font-medium">{curLabel}</th>
                <th className="py-1.5 px-3 text-right font-medium">{prevLabel}</th>
                <th className="py-1.5 pl-3 text-right font-medium">Change</th>
              </tr></thead>
              <tbody>{cats.map(c => {
                const ch = change(c.a ?? (row.cur.hasExpenses ? 0 : null), c.b ?? (row.prev.hasExpenses ? 0 : null), "coreExpenses")
                return (
                  <tr key={c.category} className="border-b border-border/50 last:border-0">
                    <td className="py-1.5 pr-4">{c.category}</td>
                    <td className="py-1.5 px-3 text-right tabular-nums">{c.a == null ? (row.cur.hasExpenses ? usd(0) : <NoData />) : usd(c.a)}</td>
                    <td className="py-1.5 px-3 text-right tabular-nums">{c.b == null ? (row.prev.hasExpenses ? usd(0) : <NoData />) : usd(c.b)}</td>
                    <td className={cn("py-1.5 pl-3 text-right tabular-nums", TONE[ch.tone])}>{ch.diff == null ? "—" : usdS(ch.diff)}</td>
                  </tr>
                )
              })}</tbody>
            </table>
          )}
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Month by month, {yA} and {yB}</h3>
            <Toggle value={metric} onChange={setMetric}
              options={[{ value: "revenue", label: "Revenue" }, { value: "coreExpenses", label: "Core expenses" }, { value: "profit", label: "Profit" }]} />
          </div>
          <ResponsiveContainer width="100%" height={280}>
            <BarChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
              <XAxis dataKey="month" tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={(v: number) => `$${Math.round(v / 1000)}k`} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} width={48} />
              <Tooltip formatter={(v: unknown) => (typeof v === "number" ? usd(v) : "no data")}
                contentStyle={{ background: "var(--card)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey={String(yA)} fill="var(--chart-1)" radius={[3, 3, 0, 0]} />
              <Bar dataKey={String(yB)} fill="var(--chart-2)" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Full calendar months{mode === "year" ? "" : ` of ${yA} and ${yB}`}; expenses by expense date; empty months have no data.
          </p>
        </div>
      </div>
    </Card>
  )
}
