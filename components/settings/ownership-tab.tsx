"use client"

// Settings -> Ownership costs (admins only). Per building and year: the full monthly mortgage payment, yearly insurance
// and yearly property tax, used for "Profit after ownership costs" on the Compare page. Empty = not entered.

import { useState, useTransition } from "react"
import { Check, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { OWNERSHIP_YEARS } from "@/lib/ownership"
import { saveOwnedUntil, saveOwnershipCosts, saveShortTermShare } from "@/app/actions/ownership"

export type OwnershipTabRow = {
  building: string; year: number
  monthly_mortgage: number | null; mortgage_includes_escrow: boolean
  annual_insurance: number | null; annual_property_tax: number | null
  source: string | null; source_detail: string | null; note: string | null
}
export type OwnershipTabBuilding = { building: string; kind: "single" | "duplex"; short_term_share_pct: number | null; upper_split_pct: number | null; owned_until?: string | null }

const money = (v: number | null) => (v == null ? "" : String(v))
const inputCls = "w-28 rounded-md border border-input bg-background px-2 py-1 text-right text-sm tabular-nums outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"

function YearRow({ building, year, row }: { building: string; year: number; row: OwnershipTabRow | undefined }) {
  const [f, setF] = useState({
    mortgage: money(row?.monthly_mortgage ?? null), escrow: !!row?.mortgage_includes_escrow,
    insurance: money(row?.annual_insurance ?? null), tax: money(row?.annual_property_tax ?? null), note: row?.note ?? "",
  })
  const [saved, setSaved] = useState<{ source: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const source = saved ? saved.source : row?.source ?? null
  const missing = [!f.mortgage.trim() && "mortgage", !f.escrow && !f.insurance.trim() && "insurance", !f.escrow && !f.tax.trim() && "property tax"].filter(Boolean) as string[]
  const save = () => start(async () => {
    setError(null)
    const res = await saveOwnershipCosts({ building, year, monthly_mortgage: f.mortgage, mortgage_includes_escrow: f.escrow, annual_insurance: f.insurance, annual_property_tax: f.tax, note: f.note })
    if (res.error) setError(res.error); else setSaved({ source: "entered" })
  })
  const cell = (key: "mortgage" | "insurance" | "tax", label: string, disabled = false) => (
    <td className="py-1.5 px-2">
      <input aria-label={`${building} ${year} ${label}`} data-testid={`own-${key}`} inputMode="decimal" disabled={disabled}
        value={disabled ? "" : f[key]} placeholder={disabled ? "in mortgage" : "not entered"}
        onChange={e => setF(p => ({ ...p, [key]: e.target.value }))}
        className={cn(inputCls, !disabled && !f[key].trim() && "border-amber-500/60 bg-amber-500/5", disabled && "opacity-60")} />
    </td>
  )
  return (
    <tr className="border-b border-border/50 align-top" data-year={year}>
      <td className="py-1.5 pr-2 font-medium">{year}</td>
      {cell("mortgage", "monthly mortgage payment")}
      <td className="py-1.5 px-2 text-center">
        <input type="checkbox" aria-label={`${building} ${year} mortgage includes escrow`} checked={f.escrow} onChange={e => setF(p => ({ ...p, escrow: e.target.checked }))} className="size-4 accent-primary" />
      </td>
      {cell("insurance", "yearly insurance", f.escrow)}
      {cell("tax", "yearly property tax", f.escrow)}
      <td className="py-1.5 px-2">
        <input aria-label={`${building} ${year} note`} value={f.note} onChange={e => setF(p => ({ ...p, note: e.target.value }))}
          className="w-56 rounded-md border border-input bg-background px-2 py-1 text-xs outline-none focus-visible:border-ring" />
        <div className="mt-0.5 text-[11px] text-muted-foreground">
          {source === "tax workbook" ? <span data-testid="own-source">Pre-filled from the tax workbook{row?.source_detail ? ` (${row.source_detail})` : ""}</span> : source === "entered" ? "Entered" : "Nothing saved yet"}
        </div>
        {missing.length > 0 && <div className="text-[11px] text-amber-600 dark:text-amber-400" data-testid="own-missing">Missing: {missing.join(", ")}</div>}
        {error && <div className="text-[11px] text-destructive">{error}</div>}
      </td>
      <td className="py-1.5 pl-2">
        <button type="button" onClick={save} disabled={pending}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50">
          {pending ? <Loader2 className="size-3 animate-spin" /> : saved ? <Check className="size-3" /> : null} Save
        </button>
      </td>
    </tr>
  )
}

function ShareSetting({ b }: { b: OwnershipTabBuilding }) {
  const [pct, setPct] = useState(String(b.short_term_share_pct ?? 100))
  const [msg, setMsg] = useState<string | null>(null)
  const [pending, start] = useTransition()
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="share-setting">
      <label htmlFor={`share-${b.building}`}>Short-term share of this building</label>
      <input id={`share-${b.building}`} value={pct} onChange={e => setPct(e.target.value)} inputMode="decimal" className="w-16 rounded-md border border-input bg-background px-2 py-1 text-right text-sm" />%
      <button type="button" disabled={pending} onClick={() => start(async () => { const r = await saveShortTermShare(b.building, pct); setMsg(r.error ?? "Saved") })}
        className="rounded-md border border-border px-2 py-1 font-medium text-foreground hover:bg-muted disabled:opacity-50">Save share</button>
      {msg && <span>{msg}</span>}
      <span className="basis-full">Used on Compare for this building&apos;s ownership costs and its shared utilities, snow and lawn.</span>
    </div>
  )
}

function OwnedUntilSetting({ b, available }: { b: OwnershipTabBuilding; available: boolean }) {
  const [date, setDate] = useState(b.owned_until ?? "")
  const [msg, setMsg] = useState<string | null>(null)
  const [pending, start] = useTransition()
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="owned-until-setting">
      <label htmlFor={`owned-until-${b.building}`}>Owned until (sale date)</label>
      <input id={`owned-until-${b.building}`} type="date" value={date} onChange={e => setDate(e.target.value)} data-testid="owned-until"
        className="rounded-md border border-input bg-background px-2 py-1 text-sm" />
      <button type="button" disabled={pending} onClick={() => start(async () => { const r = await saveOwnedUntil(b.building, date); setMsg(r.error ?? "Saved") })}
        className="rounded-md border border-border px-2 py-1 font-medium text-foreground hover:bg-muted disabled:opacity-50">Save date</button>
      {msg && <span>{msg}</span>}
      <span className="basis-full">
        {available ? "Empty = still owned. Compare counts mortgage, insurance and property tax only up to this date." : "Needs database migration 20261215000002_ownership_owned_until.sql before a date can be saved."}
      </span>
    </div>
  )
}

export function OwnershipTab({ buildings, rows, ownedUntilAvailable = true }: { buildings: OwnershipTabBuilding[]; rows: OwnershipTabRow[]; ownedUntilAvailable?: boolean }) {
  const find = (b: string, y: number) => rows.find(r => r.building === b && r.year === y)
  const missingCount = buildings.reduce((n, b) => n + OWNERSHIP_YEARS.filter(y => {
    const r = find(b.building, y)
    return !r || r.monthly_mortgage == null || (!r.mortgage_includes_escrow && (r.annual_insurance == null || r.annual_property_tax == null))
  }).length, 0)
  return (
    <div className="space-y-5" data-testid="ownership-tab">
      <div className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground space-y-1">
        <p className="font-medium text-foreground">Ownership costs</p>
        <p>The full monthly mortgage payment (principal and interest; tick “escrow” when it also pays insurance and tax), yearly insurance and yearly property tax.
          Compare subtracts them for “Profit after ownership costs”, prorated to the dates compared. Empty means not entered; enter 0 for none.</p>
        <p>Duplexes are split between Upper and Lower like their shared costs; a single building counts at its short-term share.</p>
        <p data-testid="own-missing-count">{missingCount === 0 ? "Everything is entered." : `${missingCount} building-year${missingCount === 1 ? "" : "s"} still have missing values.`}</p>
      </div>
      {buildings.map(b => (
        <div key={b.building} className="rounded-xl border border-border bg-card p-5" data-building={b.building}>
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">{b.building}</h3>
            <span className="text-xs text-muted-foreground">{b.kind === "duplex" ? `Duplex: Upper ${b.upper_split_pct ?? 50}% / Lower ${100 - Number(b.upper_split_pct ?? 50)}%` : `Single building: ${b.short_term_share_pct ?? 100}% counted as short-term`}</span>
          </div>
          {b.kind === "single" && <div className="mb-3"><ShareSetting b={b} /></div>}
          <div className="mb-3"><OwnedUntilSetting b={b} available={ownedUntilAvailable} /></div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b border-border text-xs text-muted-foreground">
                <th className="py-1.5 pr-2 text-left font-medium">Year</th>
                <th className="py-1.5 px-2 text-left font-medium">Monthly mortgage</th>
                <th className="py-1.5 px-2 text-center font-medium">Escrow</th>
                <th className="py-1.5 px-2 text-left font-medium">Yearly insurance</th>
                <th className="py-1.5 px-2 text-left font-medium">Yearly property tax</th>
                <th className="py-1.5 px-2 text-left font-medium">Note / source</th>
                <th />
              </tr></thead>
              <tbody>{OWNERSHIP_YEARS.map(y => <YearRow key={y} building={b.building} year={y} row={find(b.building, y)} />)}</tbody>
            </table>
          </div>
        </div>
      ))}
    </div>
  )
}
