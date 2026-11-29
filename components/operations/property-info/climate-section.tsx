"use client"

import { useState, useTransition } from "react"
import { Pencil, Thermometer } from "lucide-react"
import { savePropertyLocation } from "@/app/actions/thermostat-alerts"
import { LIMIT_FIELDS, LIMIT_KEYS, type EffectiveClimate } from "@/lib/thermostat/limits"

export type PropertyClimate = {
  latitude : number | null
  longitude: number | null
  climate  : EffectiveClimate
}

export function ClimateSection({ propertyId, data, canEdit }: { propertyId: string; data: PropertyClimate; canEdit: boolean }) {
  const [editing, setEditing] = useState(false)
  const [lat, setLat]         = useState("")
  const [lon, setLon]         = useState("")
  const [error, setError]     = useState<string | null>(null)
  const [pending, start]      = useTransition()

  const input = "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
  const label = "block text-xs font-medium text-muted-foreground uppercase tracking-wider mb-1"

  return (
    <div className="rounded-xl border border-border bg-card">
      <div className="flex items-center justify-between px-5 py-4 border-b border-border">
        <div className="flex items-center gap-2">
          <div className="flex size-7 items-center justify-center rounded-lg bg-muted">
            <Thermometer className="size-3.5 text-muted-foreground" />
          </div>
          <p className="text-sm font-semibold text-foreground">Thermostat Limits &amp; Location</p>
        </div>
        {canEdit && !editing && (
          <button
            onClick={() => {
              setLat(data.latitude == null ? "" : String(data.latitude))
              setLon(data.longitude == null ? "" : String(data.longitude))
              setError(null)
              setEditing(true)
            }}
            className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <Pencil className="size-3" /> Edit location
          </button>
        )}
      </div>

      <div className="p-5 space-y-4">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          {LIMIT_KEYS.map(k => {
            const v = data.climate[k]
            return (
              <div key={k}>
                <p className={label}>{LIMIT_FIELDS[k].label}</p>
                <p className="text-sm text-foreground">
                  {v.value}°F
                  {v.overridden && (
                    <span className="ml-2 rounded-full bg-[#E88159]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#E88159]" title={`Default ${v.defaultValue}°F`}>
                      overridden
                    </span>
                  )}
                </p>
              </div>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          Heat max and cool min are the installer limits set on the thermostats. Admins change these in Settings → Thermostats.
        </p>

        {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}

        {editing ? (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor={`lat-${propertyId}`} className={label}>Latitude</label>
                <input id={`lat-${propertyId}`} inputMode="decimal" value={lat} onChange={e => setLat(e.target.value)} placeholder="44.2619" className={input} />
              </div>
              <div>
                <label htmlFor={`lon-${propertyId}`} className={label}>Longitude</label>
                <input id={`lon-${propertyId}`} inputMode="decimal" value={lon} onChange={e => setLon(e.target.value)} placeholder="-88.4154" className={input} />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button onClick={() => setEditing(false)} disabled={pending}
                className="rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors disabled:opacity-50">
                Cancel
              </button>
              <button
                disabled={pending}
                onClick={() => start(async () => {
                  const r = await savePropertyLocation(propertyId, lat, lon)
                  setError(r.error ?? null)
                  if (r.ok) setEditing(false)
                })}
                className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/80 transition-colors disabled:opacity-50"
              >
                {pending ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        ) : (
          <div>
            <p className={label}>Latitude / Longitude</p>
            <p className="text-sm text-foreground">
              {data.latitude == null || data.longitude == null
                ? <span className="italic text-muted-foreground/60">Not set — outdoor-temperature rules are skipped</span>
                : `${data.latitude}, ${data.longitude}`}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
