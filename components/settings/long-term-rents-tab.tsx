"use client"

// Settings -> Long-term rents (admins only). Morrison's long-term units: monthly rent and the dates it applies, used by the
// whole-building view on Compare. A rent change = end the old rent, add the new one. Unit labels only, never tenant names.

import { useState, useTransition } from "react"
import { Check, Loader2, Plus } from "lucide-react"
import { cn } from "@/lib/utils"
import { LONG_TERM_UNITS, RENT_UNITS, SHORT_TERM_UNIT } from "@/lib/building"
import { endLongTermRent, saveLongTermRent } from "@/app/actions/long-term-rents"

export type RentTabRow = { id: string; building: string; unit_label: string; monthly_rent: number; start_date: string; end_date: string | null; note: string | null }

const inputCls = "rounded-md border border-input bg-background px-2 py-1 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 })

function RentForm({ building, unit, row, today, onDone }: { building: string; unit: string; row?: RentTabRow; today: string; onDone: (r: RentTabRow) => void }) {
  const [f, setF] = useState({ rent: row ? String(row.monthly_rent) : "", start: row?.start_date ?? "", end: row?.end_date ?? "", note: row?.note ?? "" })
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const save = () => start(async () => {
    setError(null)
    const res = await saveLongTermRent({ id: row?.id ?? null, building, unit_label: unit, monthly_rent: f.rent, start_date: f.start, end_date: f.end || null, note: f.note })
    if (res.error) { setError(res.error); return }
    onDone({ id: res.id ?? row?.id ?? `new-${today}-${Math.random()}`, building, unit_label: unit, monthly_rent: Number(f.rent.replace(/[$,\s]/g, "")), start_date: f.start, end_date: f.end || null, note: f.note.trim() || null })
  })
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border/60 bg-muted/30 p-2" data-testid="rent-form">
      <label className="text-[11px] text-muted-foreground">Monthly rent
        <input aria-label={`${unit} monthly rent`} inputMode="decimal" value={f.rent} onChange={e => setF(p => ({ ...p, rent: e.target.value }))} className={cn(inputCls, "block w-28 text-right tabular-nums")} />
      </label>
      <label className="text-[11px] text-muted-foreground">From
        <input aria-label={`${unit} start date`} type="date" value={f.start} onChange={e => setF(p => ({ ...p, start: e.target.value }))} className={cn(inputCls, "block")} />
      </label>
      <label className="text-[11px] text-muted-foreground">To (empty = still running)
        <input aria-label={`${unit} end date`} type="date" value={f.end} onChange={e => setF(p => ({ ...p, end: e.target.value }))} className={cn(inputCls, "block")} />
      </label>
      <label className="text-[11px] text-muted-foreground">Note (no tenant names)
        <input aria-label={`${unit} note`} value={f.note} onChange={e => setF(p => ({ ...p, note: e.target.value }))} className={cn(inputCls, "block w-48 text-xs")} />
      </label>
      <button type="button" onClick={save} disabled={pending} data-testid="rent-save"
        className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50">
        {pending ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />} Save
      </button>
      {error && <div className="basis-full text-[11px] text-destructive" data-testid="rent-error">{error}</div>}
    </div>
  )
}

function RentLine({ row, today, onChange }: { row: RentTabRow; today: string; onChange: (r: RentTabRow) => void }) {
  const [mode, setMode] = useState<"view" | "edit" | "end">("view")
  const [endDate, setEndDate] = useState(today)
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const running = row.end_date == null
  if (mode === "edit") return <RentForm building={row.building} unit={row.unit_label} row={row} today={today} onDone={r => { onChange(r); setMode("view") }} />
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="rent-line">
      <span className="tabular-nums font-medium">{usd(row.monthly_rent)}/month</span>
      <span className="text-muted-foreground">{row.start_date} to {row.end_date ?? "now"}</span>
      {running && <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-emerald-600 dark:text-emerald-400">running</span>}
      {row.note && <span className="text-xs text-muted-foreground">{row.note}</span>}
      <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => setMode("edit")}>Edit</button>
      {running && mode === "view" && <button type="button" className="text-xs font-medium text-primary hover:underline" data-testid="rent-end" onClick={() => setMode("end")}>End rent</button>}
      {mode === "end" && (
        <span className="flex items-center gap-2 text-xs">
          Last day <input type="date" aria-label={`${row.unit_label} last day`} value={endDate} onChange={e => setEndDate(e.target.value)} className={inputCls} />
          <button type="button" disabled={pending} className="rounded-md border border-border px-2 py-1 font-medium hover:bg-muted disabled:opacity-50"
            onClick={() => start(async () => { const r = await endLongTermRent(row.id, endDate); if (r.error) setError(r.error); else { onChange({ ...row, end_date: endDate }); setMode("view") } })}>Confirm</button>
          <button type="button" className="text-muted-foreground hover:underline" onClick={() => setMode("view")}>Cancel</button>
        </span>
      )}
      {error && <span className="basis-full text-[11px] text-destructive">{error}</span>}
    </div>
  )
}

export function LongTermRentsTab({ building, rows: initial, today }: { building: string | null; rows: RentTabRow[]; today: string }) {
  const [rows, setRows] = useState(initial)
  const [adding, setAdding] = useState<string | null>(null)
  if (!building) return <div className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground">No building with long-term units (a single building with a short-term share under 100%).</div>
  const ofUnit = (u: string) => rows.filter(r => r.unit_label === u).sort((a, b) => b.start_date.localeCompare(a.start_date))
  const noRent = LONG_TERM_UNITS.filter(u => ofUnit(u).length === 0)
  const noCurrent = LONG_TERM_UNITS.filter(u => ofUnit(u).length > 0 && !ofUnit(u).some(r => r.start_date <= today && (r.end_date == null || r.end_date >= today)))
  const upsert = (r: RentTabRow) => setRows(p => [...p.filter(x => x.id !== r.id), r])
  return (
    <div className="space-y-5" data-testid="rents-tab">
      <div className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground space-y-1">
        <p className="font-medium text-foreground">Long-term rents: {building}</p>
        <p>The monthly rent of each long-term unit and the dates it applies. Compare uses them for the whole-building view, prorated by days.
          When a rent changes, end the old rent and add the new one. Enter 0 for a vacant stretch, so it is not shown as missing. Unit labels only: no tenant names.</p>
        <p>The 2025 lease flagged as a long-term tenant (OwnerRez booking) already counts as long-term rent of the short-term unit; do not enter it here.</p>
        <p data-testid="rents-missing" className={cn(noRent.length ? "text-amber-600 dark:text-amber-400" : "")}>
          {noRent.length === 0 ? "Every long-term unit has a rent entered." : `No rent entered: ${noRent.join(", ")}.`}
          {noCurrent.length > 0 && ` No running rent today: ${noCurrent.join(", ")}.`}
        </p>
      </div>
      {RENT_UNITS.map(u => {
        const list = ofUnit(u)
        return (
          <div key={u} className="rounded-xl border border-border bg-card p-5 space-y-2" data-unit={u}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">{u}</h3>
              {u === SHORT_TERM_UNIT
                ? <span className="text-xs text-muted-foreground">Optional: only if the short-term unit is leased outside OwnerRez. Nights covered by a flagged long-term booking are not counted again.</span>
                : list.length === 0 && <span className="text-xs italic text-amber-600 dark:text-amber-400" data-testid="unit-no-rent">no rent entered</span>}
            </div>
            {list.map(r => <RentLine key={r.id} row={r} today={today} onChange={upsert} />)}
            {adding === u
              ? <RentForm building={building} unit={u} today={today} onDone={r => { upsert(r); setAdding(null) }} />
              : <button type="button" onClick={() => setAdding(u)} data-testid="rent-add"
                  className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-muted"><Plus className="size-3" /> Add rent</button>}
          </div>
        )
      })}
    </div>
  )
}
