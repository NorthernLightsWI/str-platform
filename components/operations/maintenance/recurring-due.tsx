"use client"

import { useState } from "react"
import { CalendarCheck, EyeOff } from "lucide-react"
import { cn } from "@/lib/utils"
import { DoneForm } from "@/components/operations/recurring/done-form"
import type { DueStatus } from "@/lib/recurring"

export type DueRow = {
  id           : string
  item_name    : string
  unit         : string
  next_due_date: string
  status       : DueStatus
  daysLeft     : number
  notes        : string | null
}

function label(r: DueRow) {
  const late = -r.daysLeft
  if (r.daysLeft > 0)   return `Due in ${r.daysLeft} day${r.daysLeft === 1 ? "" : "s"}`
  if (r.daysLeft === 0) return "Due today"
  return `${late} day${late === 1 ? "" : "s"} overdue`
}

const fmt = (ymd: string) => new Date(ymd + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })

export function RecurringDue({ rows, today, canComplete, note }: { rows: DueRow[]; today: string; canComplete: boolean; note: string | null }) {
  const [openId, setOpenId] = useState<string | null>(null)
  return (
    <section className="rounded-xl border border-border bg-card">
      <h2 className="border-b border-border px-5 py-4 text-sm font-semibold text-foreground">Recurring tasks due ({rows.length})</h2>
      {rows.length === 0
        ? <p className="px-5 py-4 text-sm text-muted-foreground">Nothing due in the next 14 days.</p>
        : (
          <ul className="divide-y divide-border">
            {rows.map(r => (
              <li key={r.id} className="space-y-2 px-5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{r.item_name} <span className="font-normal text-muted-foreground">· {r.unit}</span></p>
                    <p className="text-xs text-muted-foreground">Due {fmt(r.next_due_date)}{r.notes ? ` · ${r.notes}` : ""}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium",
                      r.status === "overdue-late" ? "bg-red-600 text-white"
                        : r.status === "overdue" ? "bg-red-100 text-red-700"
                        : "bg-amber-100 text-amber-700")}>
                      {r.status === "overdue-late" ? `OVERDUE · ${label(r)}` : label(r)}
                    </span>
                    {canComplete && (
                      <button type="button" onClick={() => setOpenId(openId === r.id ? null : r.id)}
                        className="flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/80 transition-colors">
                        <CalendarCheck className="size-3" /> Mark done
                      </button>
                    )}
                  </div>
                </div>
                {openId === r.id && <DoneForm id={r.id} today={today} onClose={() => setOpenId(null)} />}
              </li>
            ))}
          </ul>
        )}
      {note && (
        <p className="flex items-center gap-1.5 border-t border-border px-5 py-3 text-xs text-muted-foreground"><EyeOff className="size-3 shrink-0" /> {note}</p>
      )}
    </section>
  )
}
