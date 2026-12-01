"use client"

import { useState, useTransition } from "react"
import { Check, Loader2, Trash2, Undo2, X } from "lucide-react"
import { deleteRecurringItem, markRecurringComplete, undoRecurringCompletion } from "@/app/actions/recurring"
import { INTERVAL_CHOICES, MAX_INTERVAL_DAYS } from "@/lib/recurring"

const INPUT = "rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
const GHOST = "flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"

/** Date, optional note, save. Opens under an item. */
export function DoneForm({ id, today, onClose }: { id: string; today: string; onClose: () => void }) {
  const [date, setDate]   = useState(today)
  const [notes, setNotes] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, start]  = useTransition()
  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="block">Done on</span>
          <input type="date" value={date} max={today} onChange={e => setDate(e.target.value)} className={INPUT} />
        </label>
        <label className="min-w-40 flex-1 space-y-1 text-xs text-muted-foreground">
          <span className="block">Note (optional)</span>
          <input type="text" value={notes} onChange={e => setNotes(e.target.value)} className={`${INPUT} w-full`} />
        </label>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex gap-2">
        <button type="button" onClick={onClose} disabled={pending} className={GHOST}><X className="size-3" /> Cancel</button>
        <button type="button" disabled={pending}
          onClick={() => start(async () => {
            const r = await markRecurringComplete(id, { completedOn: date, notes })
            if (r.error) setError(r.error); else onClose()
          })}
          className="flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/80 transition-colors disabled:opacity-50">
          {pending ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />} Save
        </button>
      </div>
    </div>
  )
}

export function UndoButton({ id, historyId }: { id: string; historyId: string }) {
  const [error, setError] = useState<string | null>(null)
  const [pending, start]  = useTransition()
  return (
    <>
      <button type="button" disabled={pending} className={GHOST}
        onClick={() => start(async () => { const r = await undoRecurringCompletion(id, historyId); setError(r.error ?? null) })}>
        {pending ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />} Undo last
      </button>
      {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
    </>
  )
}

/** Asks first. */
export function DeleteButton({ id, name }: { id: string; name: string }) {
  const [asking, setAsking] = useState(false)
  const [error, setError]   = useState<string | null>(null)
  const [pending, start]    = useTransition()
  if (!asking) {
    return (
      <button type="button" aria-label={`Delete ${name}`} onClick={() => setAsking(true)}
        className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors">
        <Trash2 className="size-3.5" />
      </button>
    )
  }
  return (
    <span role="alertdialog" aria-label={`Delete ${name}?`} className="flex flex-wrap items-center gap-1.5 text-xs text-foreground">
      Delete {name}?
      <button type="button" disabled={pending} className="rounded-lg bg-destructive px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50"
        onClick={() => start(async () => { const r = await deleteRecurringItem(id); setError(r.error ?? null) })}>
        {pending ? "Deleting…" : "Delete"}
      </button>
      <button type="button" disabled={pending} onClick={() => setAsking(false)} className={GHOST}>Keep</button>
      {error && <span role="alert" className="text-destructive">{error}</span>}
    </span>
  )
}

/** The usual intervals, or any number of days. */
export function IntervalInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [custom, setCustom] = useState(!INTERVAL_CHOICES.map(String).includes(value))
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="Interval" value={custom ? "custom" : value} className={INPUT}
        onChange={e => { if (e.target.value === "custom") setCustom(true); else { setCustom(false); onChange(e.target.value) } }}>
        {INTERVAL_CHOICES.map(d => <option key={d} value={d}>Every {d} days</option>)}
        <option value="custom">Custom</option>
      </select>
      {custom && (
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="number" aria-label="Custom interval in days" min={1} max={MAX_INTERVAL_DAYS} step={1} value={value}
            onChange={e => onChange(e.target.value)} className={`${INPUT} w-24`} /> days
        </label>
      )}
    </div>
  )
}
