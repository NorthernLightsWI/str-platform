"use client"

import { useState, useTransition } from "react"
import { Check, Loader2, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { saveClimateOverrides, saveThermostatAlertSettings } from "@/app/actions/thermostat-alerts"
import {
  effectiveClimate,
  FREEZE_FLOOR_F,
  LIMIT_FIELDS,
  LIMIT_KEYS,
  MIN_GAP_SETTING,
  toBool,
  type OverrideKey,
  type PropertyOverrides,
  type SettingsMap,
} from "@/lib/thermostat/limits"
import { LONG_WARMUP_MINUTES, SETBACK_FIELDS, setbackFrom, type SetbackSettings } from "@/lib/thermostat/setback"
import { THRESHOLD_FIELDS, THRESHOLD_KEYS } from "@/lib/alerts/types"

export type ClimatePropertyRow = { id: string; name: string; overrides: PropertyOverrides }

const INPUT = "w-24 rounded-lg border border-input bg-white px-3 py-1.5 text-sm text-gray-900 outline-none focus-visible:border-ring"

function SaveButton({ pending, onClick, result }: { pending: boolean; onClick: () => void; result: { ok?: boolean; error?: string } | null }) {
  return (
    <div className="flex flex-wrap items-center gap-3 pt-1">
      <button
        onClick={onClick}
        disabled={pending}
        className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/80 transition-colors disabled:opacity-50"
      >
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />} Save
      </button>
      {result?.ok && <span role="status" className="flex items-center gap-1 text-xs text-emerald-600"><Check className="size-3" />Saved</span>}
      {result?.error && <span role="alert" className="flex items-center gap-1 text-xs text-red-500"><X className="size-3" />{result.error}</span>}
    </div>
  )
}

function Num({ id, label, value, placeholder, min, max, onChange, overridden }: {
  id: string; label: string; value: string; placeholder?: string; min?: number; max?: number
  onChange: (v: string) => void; overridden?: boolean
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {label}
        {overridden && <span className="rounded-full bg-[#E88159]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#E88159]">overridden</span>}
      </label>
      <input
        id={id} type="number" step="any" min={min} max={max} value={value} placeholder={placeholder}
        onChange={e => onChange(e.target.value)} className={INPUT}
      />
    </div>
  )
}

// ── Installer limits and bands ───────────────────────────────────────────────

export function ClimateLimitsCard({ properties, settings }: { properties: ClimatePropertyRow[]; settings: SettingsMap }) {
  const defaults = effectiveClimate(settings, null)
  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4">
      <div>
        <p className="text-sm font-semibold text-foreground">Installer Limits and Bands</p>
        <p className="mt-1 text-xs text-muted-foreground">
          The limits are what was set on the thermostats by hand. The app clamps everything it writes to them and
          alerts if a device goes past them. No heat value can go below the {FREEZE_FLOOR_F}°F freeze floor.
          Leave a field empty to use the default shown.
        </p>
      </div>
      <DefaultsForm settings={settings} />
      {properties.map(p => <OverrideForm key={p.id} property={p} defaults={defaults} />)}
    </div>
  )
}

function DefaultsForm({ settings }: { settings: SettingsMap }) {
  const climate = effectiveClimate(settings, null)
  const [values, setValues] = useState<Record<string, string>>({
    ...Object.fromEntries(LIMIT_KEYS.map(k => [LIMIT_FIELDS[k].setting, String(climate[k].value)])),
    [MIN_GAP_SETTING]: String(settings[MIN_GAP_SETTING] ?? 3),
  })
  const [pending, start]    = useTransition()
  const [result, setResult] = useState<{ ok?: boolean; error?: string } | null>(null)
  return (
    <div className="rounded-lg border border-border p-4 space-y-3">
      <p className="text-sm font-medium text-foreground">Defaults (°F)</p>
      <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
        {LIMIT_KEYS.map(k => {
          const f = LIMIT_FIELDS[k]
          return (
            <Num key={k} id={`def-${k}`} label={f.label} min={f.min} max={f.max} value={values[f.setting]}
              onChange={v => setValues(s => ({ ...s, [f.setting]: v }))} />
          )
        })}
        <Num id="def-gap" label="Min heat/cool gap" min={0} max={15} value={values[MIN_GAP_SETTING]}
          onChange={v => setValues(s => ({ ...s, [MIN_GAP_SETTING]: v }))} />
      </div>
      <SaveButton pending={pending} result={result} onClick={() => start(async () => setResult(await saveThermostatAlertSettings(values)))} />
    </div>
  )
}

function OverrideForm({ property, defaults }: { property: ClimatePropertyRow; defaults: ReturnType<typeof effectiveClimate> }) {
  const [values, setValues] = useState(Object.fromEntries(
    LIMIT_KEYS.map(k => [k, property.overrides[k] == null ? "" : String(property.overrides[k])]),
  ) as Record<OverrideKey, string>)
  const [pending, start]    = useTransition()
  const [result, setResult] = useState<{ ok?: boolean; error?: string } | null>(null)
  const count = LIMIT_KEYS.filter(k => values[k].trim() !== "").length
  const shown = (k: OverrideKey) => (values[k].trim() === "" ? defaults[k].value : values[k])

  return (
    <details className="rounded-lg border border-border p-4">
      <summary className="cursor-pointer text-sm text-foreground">
        <span className="font-medium">{property.name}</span>
        <span className="ml-2 text-xs text-muted-foreground">
          heat max {shown("thermostat_limit_heat_max_f")}°F · cool min {shown("thermostat_limit_cool_min_f")}°F
        </span>
        <span className={cn("ml-2 rounded-full px-2 py-0.5 text-[10px] font-medium", count ? "bg-[#E88159]/15 text-[#E88159]" : "bg-muted text-muted-foreground")}>
          {count ? `${count} overridden` : "defaults"}
        </span>
      </summary>
      <div className="mt-3 space-y-3">
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
          {LIMIT_KEYS.map(k => (
            <Num key={k} id={`${property.id}-${k}`} label={LIMIT_FIELDS[k].label} min={LIMIT_FIELDS[k].min} max={LIMIT_FIELDS[k].max}
              value={values[k]} placeholder={String(defaults[k].value)} overridden={values[k].trim() !== ""}
              onChange={v => setValues(s => ({ ...s, [k]: v }))} />
          ))}
        </div>
        <SaveButton pending={pending} result={result} onClick={() => start(async () => setResult(await saveClimateOverrides(property.id, values)))} />
      </div>
    </details>
  )
}

// ── Setback and warm-up ──────────────────────────────────────────────────────

const SETBACK_GROUPS: { title: string; keys: (keyof SetbackSettings)[] }[] = [
  { title: "When and how far",  keys: ["minGapHours", "shallowGapHours", "shallowHeatF", "shallowCoolF", "coolCapF"] },
  { title: "Warm-up by outdoor temperature", keys: ["coldF", "veryColdF", "mildMinutes", "coldMinutes", "veryColdMinutes"] },
]

export function SetbackCard({ settings }: { settings: SettingsMap }) {
  const current = setbackFrom(settings)
  const [values, setValues] = useState<Record<string, string>>(Object.fromEntries(
    SETBACK_GROUPS.flatMap(g => g.keys).map(k => [SETBACK_FIELDS[k].setting, String(current[k])]),
  ))
  const [pending, start]    = useTransition()
  const [result, setResult] = useState<{ ok?: boolean; error?: string } | null>(null)
  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4">
      <div>
        <p className="text-sm font-semibold text-foreground">Setback and Warm-up</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Empty time runs from check-out to the next warm-up. Too short to set back: the occupied setpoints are kept.
          Longer, but under the shallow limit: the shallow setpoints here. Anything longer, or no next booking: the deep
          setpoints, which are each property&apos;s Vacant heat and Vacant cool above. All of them stay inside the freeze
          floor, the installer limits and the minimum heat/cool gap.
        </p>
      </div>
      {SETBACK_GROUPS.map(g => (
        <div key={g.title} className="space-y-2">
          <p className="text-sm font-medium text-foreground">{g.title}</p>
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
            {g.keys.map(k => {
              const f = SETBACK_FIELDS[k]
              return (
                <Num key={k} id={f.setting} label={`${f.label} (${f.unit})`} min={f.min} max={f.max} value={values[f.setting]}
                  onChange={v => setValues(s => ({ ...s, [f.setting]: v }))} />
              )
            })}
          </div>
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        Never shorter than the property&apos;s own warm-up. If the outdoor temperature is unknown, the property&apos;s own warm-up is used.
        It applies to check-ins in the next 12 hours or so, and only ever makes a warm-up longer.
      </p>
      <p role="note" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-600">
        <strong>Keep warm-ups under {LONG_WARMUP_MINUTES / 60} hours unless needed.</strong> At about {LONG_WARMUP_MINUTES / 60} hours or more, a warm-up
        can start before the previous guest&apos;s check-out on a same-day turnover. The earlier stay then gives up the end of its
        schedule, and if creating the next one and restoring the first both fail, it can lose that part until the next run.
      </p>
      <SaveButton pending={pending} result={result} onClick={() => start(async () => setResult(await saveThermostatAlertSettings(values)))} />
    </div>
  )
}

// ── Alert thresholds, email and webhook ──────────────────────────────────────

export function AlertSettingsCard({ settings, webhookSecretSet }: { settings: SettingsMap; webhookSecretSet: boolean }) {
  const text = (k: string, d = "") => (typeof settings[k] === "string" ? (settings[k] as string) : d)
  const [values, setValues] = useState<Record<string, string>>({
    ...Object.fromEntries(THRESHOLD_KEYS.map(k => [THRESHOLD_FIELDS[k].setting, String(settings[THRESHOLD_FIELDS[k].setting] ?? THRESHOLD_FIELDS[k].fallback)])),
    alerts_email            : text("alerts_email"),
    alerts_quiet_hours_start: text("alerts_quiet_hours_start", "22:00"),
    alerts_quiet_hours_end  : text("alerts_quiet_hours_end", "07:00"),
    seam_webhook_secret     : "",
  })
  const [notify, setNotify] = useState(toBool(settings.alerts_notifications_enabled))
  const [poll, setPoll]     = useState(toBool(settings.thermostat_polling_enabled))
  const [pending, start]    = useTransition()
  const [result, setResult] = useState<{ ok?: boolean; error?: string } | null>(null)
  const set = (k: string) => (v: string) => setValues(s => ({ ...s, [k]: v }))

  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4">
      <p className="text-sm font-semibold text-foreground">Thermostat Alerts</p>

      <div className="space-y-2 text-sm text-foreground">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={notify} onChange={e => setNotify(e.target.checked)} />
          Email critical alerts (off by default)
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={poll} onChange={e => setPoll(e.target.checked)} />
          Allow the poll route to read devices from Seam (off by default)
        </label>
        <p className="text-xs text-muted-foreground">Guest thermostat changes are logged only. The app never reverts them. Critical freeze and system-off emails ignore quiet hours.</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>Alert email (empty = report email)</span>
          <input type="email" value={values.alerts_email} onChange={e => set("alerts_email")(e.target.value)} className={cn(INPUT, "w-full")} />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>Quiet hours start</span>
          <input type="time" value={values.alerts_quiet_hours_start} onChange={e => set("alerts_quiet_hours_start")(e.target.value)} className={cn(INPUT, "w-full")} />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>Quiet hours end</span>
          <input type="time" value={values.alerts_quiet_hours_end} onChange={e => set("alerts_quiet_hours_end")(e.target.value)} className={cn(INPUT, "w-full")} />
        </label>
      </div>

      <label className="block space-y-1 text-xs text-muted-foreground">
        <span>Seam webhook secret ({webhookSecretSet ? "saved — leave empty to keep it" : "not set, so the webhook rejects everything"})</span>
        <input type="password" autoComplete="off" value={values.seam_webhook_secret} placeholder="whsec_…"
          onChange={e => set("seam_webhook_secret")(e.target.value)} className={cn(INPUT, "w-full")} />
      </label>

      <details>
        <summary className="cursor-pointer text-sm text-foreground">Thresholds</summary>
        <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
          {THRESHOLD_KEYS.map(k => {
            const f = THRESHOLD_FIELDS[k]
            return <Num key={k} id={f.setting} label={`${f.label} (${f.unit})`} min={f.min} max={f.max} value={values[f.setting]} onChange={set(f.setting)} />
          })}
        </div>
      </details>

      <SaveButton pending={pending} result={result} onClick={() => start(async () => {
        const r = await saveThermostatAlertSettings({ ...values, alerts_notifications_enabled: notify, thermostat_polling_enabled: poll })
        setResult(r)
        if (r.ok) set("seam_webhook_secret")("")
      })} />
    </div>
  )
}
