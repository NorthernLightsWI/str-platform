"use client"

import { useState, useTransition } from "react"
import { Check, Clock, Loader2, Pencil, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { formatTime12, stayTimesFor, toTimeInput } from "@/lib/stay-times"

export type StayTimesRow = { check_in_time?: string | null; check_out_time?: string | null } | null

// Check-in / check-out times. The thermostat planner warms the unit up before check-in and the alerts
// treat the stay as occupied between them. Only admins can change them (the save checks again).
export function StayTimesSection({
  row, defaults, canEdit, save,
}: {
  row     : StayTimesRow                              // this property's saved times (null = no row yet)
  defaults: { checkIn: string; checkOut: string }     // app defaults, shown until the property has its own
  canEdit : boolean
  save    : (checkIn: string, checkOut: string) => Promise<{ ok?: boolean; error?: string }>
}) {
  const times = stayTimesFor(row, defaults)
  const [editing, setEditing] = useState(false)
  const [form, setForm]       = useState({ checkIn: toTimeInput(times.checkIn), checkOut: toTimeInput(times.checkOut) })
  const [pending, startT]     = useTransition()
  const [error, setError]     = useState<string | null>(null)

  function open() {
    setForm({ checkIn: toTimeInput(times.checkIn), checkOut: toTimeInput(times.checkOut) })
    setError(null)
    setEditing(true)
  }

  function handleSave() {
    startT(async () => {
      const res = await save(form.checkIn, form.checkOut)
      if (res?.error) { setError(res.error); return }
      setEditing(false)
    })
  }

  const shown = (label: string, value: string, isDefault: boolean, testId: string) => (
    <div>
      <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-1">{label}</p>
      <p data-testid={testId} className={cn("text-sm font-semibold", isDefault ? "text-muted-foreground/60 font-normal" : "text-foreground")}>
        {formatTime12(value)}
        {isDefault && <>{" "}<span className="ml-1 text-xs italic">default</span></>}
      </p>
    </div>
  )

  const input = (label: string, key: "checkIn" | "checkOut") => (
    <div>
      <label htmlFor={`stay-${key}`} className="block text-xs font-medium text-muted-foreground uppercase tracking-wider mb-1">{label}</label>
      <input
        id={`stay-${key}`}
        type="time"
        step={900}
        value={form[key]}
        onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))}
        className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
      />
      {form[key] && <p className="mt-0.5 text-xs text-muted-foreground">{formatTime12(form[key])}</p>}
    </div>
  )

  return (
    <div className="rounded-xl border border-border bg-card" data-testid="stay-times">
      <div className="flex items-center justify-between px-5 py-4 border-b border-border">
        <div className="flex items-center gap-2">
          <div className="flex size-7 items-center justify-center rounded-lg bg-muted">
            <Clock className="size-3.5 text-muted-foreground" />
          </div>
          <p className="text-sm font-semibold text-foreground">Check-in &amp; Check-out</p>
        </div>
        {canEdit && !editing && (
          <button
            onClick={open}
            className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <Pencil className="size-3" /> Edit
          </button>
        )}
      </div>
      <div className="p-5">
        {error && <p className="mb-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
        {editing ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {input("Check-in time", "checkIn")}
              {input("Check-out time", "checkOut")}
            </div>
            <div className="flex items-center gap-2 pt-1">
              <button
                onClick={() => setEditing(false)}
                disabled={pending}
                className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
              >
                <X className="size-3.5" /> Cancel
              </button>
              <button
                onClick={handleSave}
                disabled={pending}
                className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/80 transition-colors disabled:opacity-50"
              >
                {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                {pending ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {shown("Check-in time", times.checkIn, times.fromDefaults.checkIn, "check-in")}
            {shown("Check-out time", times.checkOut, times.fromDefaults.checkOut, "check-out")}
            <p className="sm:col-span-2 text-xs text-muted-foreground">
              Local time. Thermostat warm-up and occupancy alerts use these.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
