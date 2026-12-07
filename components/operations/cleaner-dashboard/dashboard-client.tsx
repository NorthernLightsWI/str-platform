"use client"

import { useMemo, useState } from "react"
import { AlertTriangle, ArrowRight, CalendarDays, Repeat } from "lucide-react"
import { cn } from "@/lib/utils"
import { formatLocalTime } from "@/lib/stay-times"
import { DEFAULT_RANGE, fmtSpan, inRange, LOOKBACK_DAYS, RANGES, type RangeKey, type Turnover } from "@/lib/cleaning-schedule"
import { TaskCard } from "./task-card"

function fmtDate(ymd: string) {
  return new Date(ymd + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })
}

export function DashboardClient({
  units, attention, upcoming, today, nowISO, timesWarning,
}: {
  units       : { id: string; name: string }[]
  attention   : Turnover[]    // checked out, not marked clean, oldest first
  upcoming    : Turnover[]    // checkouts still ahead, soonest first
  today       : string        // YYYY-MM-DD, Central
  nowISO      : string
  timesWarning: string | null
}) {
  const [range, setRange] = useState<RangeKey>(DEFAULT_RANGE)
  const [unit,  setUnit]  = useState<string>("all")

  const byUnit   = (t: Turnover) => unit === "all" || t.unitId === unit
  const needs    = attention.filter(byUnit)
  const mine     = upcoming.filter(byUnit)
  const counts   = useMemo(() => Object.fromEntries(RANGES.map(r => [r.key, mine.filter(t => inRange(t, r.key, today)).length])) as Record<RangeKey, number>,
    [mine, today])
  const shown    = mine.filter(t => inRange(t, range, today))
  const rangeLbl = RANGES.find(r => r.key === range)!.label

  return (
    <div className="space-y-6">
      {timesWarning && (
        <p role="status" data-testid="times-warning" className="rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs text-yellow-600 dark:text-yellow-400">
          {timesWarning}
        </p>
      )}

      {/* Property filter */}
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="unit-filter" className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Property</label>
        <select
          id="unit-filter"
          value={unit}
          onChange={e => setUnit(e.target.value)}
          className="rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
        >
          <option value="all">All properties</option>
          {units.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
      </div>

      {/* Needs attention: always shown, whatever the range */}
      <section data-testid="needs-attention" className="space-y-3">
        <div className="flex items-center gap-2">
          <AlertTriangle className={cn("size-4", needs.length ? "text-red-500" : "text-muted-foreground")} />
          <h2 className="text-base font-semibold text-foreground">Needs attention</h2>
          <span data-testid="attention-count" className="rounded-full bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">{needs.length}</span>
        </div>
        {needs.length === 0 ? (
          <p className="rounded-xl border border-border bg-card px-4 py-4 text-sm text-muted-foreground">
            Every checkout in the last {LOOKBACK_DAYS} days has been marked clean or the next guest is already in.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {needs.map(t => (
              <TaskCard
                key={t.bookingId}
                propertyId={t.propertyId}
                propertyName={t.unitName}
                city={t.city}
                state={t.state}
                lastGuestName={t.guestName}
                departureDate={t.departureDate}
                checkoutISO={t.checkoutISO}
                waitingLabel={`Waiting ${fmtSpan((Date.parse(nowISO) - Date.parse(t.checkoutISO)) / 60_000)}`}
                nextGuestName={t.nextGuestName}
                nextArrivalDate={t.nextArrivalDate}
                nextCheckinISO={t.nextCheckinISO}
                lastBookingId={t.bookingId}
                existingRecordId={t.existingRecordId}
                existingNotes={t.existingNotes}
              />
            ))}
          </div>
        )}
      </section>

      {/* Upcoming cleans */}
      <section data-testid="upcoming" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-foreground">Upcoming cleans</h2>
          <div role="tablist" className="flex flex-wrap items-center gap-1 rounded-xl bg-muted p-1">
            {RANGES.map(r => (
              <button
                key={r.key}
                role="tab"
                aria-selected={range === r.key}
                data-range={r.key}
                onClick={() => setRange(r.key)}
                className={cn(
                  "flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                  range === r.key ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {r.label}
                <span data-testid={`count-${r.key}`} className={cn(
                  "min-w-[20px] rounded-full px-1.5 py-0.5 text-center text-xs font-semibold",
                  range === r.key ? "bg-primary/10 text-foreground" : "bg-muted-foreground/15 text-muted-foreground",
                )}>
                  {counts[r.key]}
                </span>
              </button>
            ))}
          </div>
        </div>

        {shown.length === 0 ? (
          <p data-testid="upcoming-empty" className="rounded-xl border border-border bg-card px-4 py-6 text-center text-sm text-muted-foreground">
            No checkouts {range === "today" ? "later today" : `in the next ${rangeLbl}`}.
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-xl border border-border bg-card">
            {shown.map(t => (
              <li key={t.bookingId} data-testid="upcoming-row" className="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between">
                <div className="min-w-0">
                  <p className="font-semibold text-foreground truncate" data-testid="row-property">{t.unitName}</p>
                  <p className="text-xs text-muted-foreground">
                    {t.guestName ? `${t.guestName} · ` : ""}{t.nights} {t.nights === 1 ? "night" : "nights"}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span className="flex items-center gap-1.5">
                    <CalendarDays className="size-3.5 text-muted-foreground" />
                    <span className="text-muted-foreground">Out</span>
                    <span data-testid="row-checkout" className="font-medium text-foreground">{fmtDate(t.departureDate)}, {formatLocalTime(t.checkoutISO)}</span>
                  </span>
                  <ArrowRight className="size-3.5 text-muted-foreground hidden md:block" />
                  {t.nextArrivalDate && t.nextCheckinISO ? (
                    <span className="flex items-center gap-1.5">
                      <span className="text-muted-foreground">Next in</span>
                      <span data-testid="row-next" className="font-medium text-foreground">{fmtDate(t.nextArrivalDate)}, {formatLocalTime(t.nextCheckinISO)}</span>
                    </span>
                  ) : (
                    <span data-testid="row-next" className="text-muted-foreground">No next booking</span>
                  )}
                  {t.sameDay && t.windowMinutes !== null && (
                    <span data-testid="same-day" className="flex items-center gap-1 rounded-full bg-red-500/15 px-2 py-0.5 text-xs font-semibold text-red-500">
                      <Repeat className="size-3" />
                      Same-day turnover · {fmtSpan(t.windowMinutes)} window
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
