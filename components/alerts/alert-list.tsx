"use client"

import { useState, useTransition } from "react"
import Link from "next/link"
import { AlertTriangle, Check, Flame, Info, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { acknowledgeAlert } from "@/app/actions/thermostat-alerts"
import { ALERT_LABELS, type AlertDetails, type Severity, type ThermostatAlertType } from "@/lib/alerts/types"

export type AlertItem = {
  id             : string
  type           : string
  severity       : Severity
  property_id    : string
  thermostat_id  : string | null
  opened_at      : string
  resolved_at    : string | null
  acknowledged_at: string | null
  details        : AlertDetails
}

const STYLE: Record<Severity, { icon: React.ElementType; cls: string }> = {
  critical: { icon: Flame,         cls: "bg-red-500/15 text-red-600" },
  warning : { icon: AlertTriangle, cls: "bg-amber-500/15 text-amber-600" },
  info    : { icon: Info,          cls: "bg-blue-500/15 text-blue-600" },
}

const t = (v: number | null | undefined) => (v == null ? "—" : `${v}°F`)

function fmt(iso: string | null) {
  if (!iso) return "—"
  return new Date(iso).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago",
  })
}

function Details({ d }: { d: AlertDetails }) {
  const limitNote = (overridden: boolean) => (overridden ? " (overridden)" : "")
  const rows: [string, string][] = [
    ["Setpoint (heat / cool)", `${t(d.setpoint.heat_f)} / ${t(d.setpoint.cool_f)}${d.mode ? ` · mode ${d.mode}` : ""}`],
    ["Indoor / outdoor", `${t(d.indoor_temp_f)} / ${t(d.outdoor_temp_f)}`],
    ["Band used", `${d.band.name}: heat min ${t(d.band.minHeatF)}, cool max ${t(d.band.maxCoolF)}`],
    ["Installer limits", `heat max ${t(d.limits.heat_max_f)}${limitNote(d.limits.heat_max_overridden)}, cool min ${t(d.limits.cool_min_f)}${limitNote(d.limits.cool_min_overridden)}`],
    ["Scheduled setpoint", d.scheduled_setpoint
      ? `${t(d.scheduled_setpoint.heat_f)} / ${t(d.scheduled_setpoint.cool_f)} (${d.scheduled_setpoint.climate}${d.scheduled_setpoint.programmed ? "" : ", not programmed on device"})`
      : "—"],
    ["Reading / evaluated", `${fmt(d.reading_at)} / ${fmt(d.evaluated_at)}`],
    ["Guest change action", "Log only"],
  ]
  return (
    <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[160px_1fr]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="text-foreground">{v}</dd>
        </div>
      ))}
      {d.affected?.map(a => (
        <div key={a.thermostat_id} className="contents">
          <dt className="text-muted-foreground">{a.property} · {a.thermostat}</dt>
          <dd className="text-foreground">{a.message}</dd>
        </div>
      ))}
    </dl>
  )
}

export function AlertList({ alerts, empty }: { alerts: AlertItem[]; empty: string }) {
  const [pending, start]  = useTransition()
  const [error, setError] = useState<string | null>(null)

  if (alerts.length === 0) return <p className="px-5 py-6 text-sm text-muted-foreground">{empty}</p>

  return (
    <div>
      {error && <p role="alert" className="px-5 pt-3 text-xs text-red-500">{error}</p>}
      <ul className="divide-y divide-border">
        {alerts.map(a => {
          const { icon: Icon, cls } = STYLE[a.severity] ?? STYLE.info
          return (
            <li key={a.id} className="px-5 py-3.5">
              <div className="flex items-start gap-3">
                <span className={cn("mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg", cls)}>
                  <Icon className="size-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-medium text-foreground">
                      {ALERT_LABELS[a.type as ThermostatAlertType] ?? a.type}
                    </span>
                    <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium capitalize", cls)}>{a.severity}</span>
                    {a.acknowledged_at && !a.resolved_at && <span className="text-xs text-muted-foreground">Acknowledged</span>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <Link href={`/properties/${a.property_id}`} className="hover:underline">{a.details.property}</Link>
                    {" · "}
                    {a.thermostat_id
                      ? <Link href={`/thermostats/${a.thermostat_id}`} className="hover:underline">{a.details.thermostat}</Link>
                      : a.details.thermostat}
                    {" · opened "}{fmt(a.opened_at)}
                    {a.resolved_at && <>{" · resolved "}{fmt(a.resolved_at)}</>}
                  </p>
                  <p className="mt-1 text-sm text-foreground">{a.details.message}</p>
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">Why this fired</summary>
                    <Details d={a.details} />
                  </details>
                </div>
                {!a.resolved_at && !a.acknowledged_at && (
                  <button
                    disabled={pending}
                    onClick={() => start(async () => {
                      const r = await acknowledgeAlert(a.id)
                      setError(r.error ?? null)
                    })}
                    className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
                  >
                    {pending ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
                    Acknowledge
                  </button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
