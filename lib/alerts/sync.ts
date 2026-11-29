// Turn evaluated rules into alert rows: open, update, auto-resolve. Storage is behind AlertStore.

import {
  SEVERITY_RANK,
  type AlertDetails,
  type EvaluatedAlert,
  type OpenAlert,
  type Severity,
} from "./types"

export type AlertPatch = Partial<Pick<OpenAlert, "severity" | "property_id" | "thermostat_id" | "details" | "acknowledged_at">>

export interface AlertStore {
  listOpen(): Promise<OpenAlert[]>
  /** Must be a no-op if an open alert with the same dedupe_key already exists. */
  open(row: Omit<OpenAlert, "id" | "acknowledged_at" | "notified_at">): Promise<void>
  update(id: string, patch: AlertPatch): Promise<void>
  resolve(id: string, at: string, reason: "condition_cleared" | "out_of_scope"): Promise<void>
}

export type SyncSummary = { opened: string[]; updated: string[]; resolved: string[]; held: string[] }

type Merged = { status: "firing" | "clear" | "unknown"; worst: EvaluatedAlert; severity: Severity; details: AlertDetails }

/** Merge thermostats that share a dedupe_key (grouped units): the worst firing result wins. */
export function mergeByKey(evaluated: EvaluatedAlert[]): Map<string, Merged> {
  const byKey = new Map<string, EvaluatedAlert[]>()
  for (const e of evaluated) byKey.set(e.dedupe_key, [...(byKey.get(e.dedupe_key) ?? []), e])

  const out = new Map<string, Merged>()
  for (const [key, list] of byKey) {
    const firing = list.filter(e => e.status === "firing").sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
    const worst  = firing[0] ?? list[0]
    out.set(key, {
      status  : firing.length > 0 ? "firing" : list.some(e => e.status === "unknown") ? "unknown" : "clear",
      worst,
      severity: worst.severity,
      details : firing.length > 1
        ? {
            ...worst.details,
            affected: firing.map(e => ({
              thermostat_id: e.thermostat_id, thermostat: e.details.thermostat, property: e.details.property,
              severity: e.severity, message: e.message,
            })),
          }
        : worst.details,
    })
  }
  return out
}

/**
 * full = every eligible thermostat was evaluated, so an open alert nobody evaluated is out of
 * scope (inactive or hidden property, device removed) and is resolved.
 */
export async function syncAlerts(
  store    : AlertStore,
  evaluated: EvaluatedAlert[],
  now      : Date,
  opts     : { full: boolean },
): Promise<SyncSummary> {
  const at      = now.toISOString()
  const open    = new Map((await store.listOpen()).map(a => [a.dedupe_key, a]))
  const merged  = mergeByKey(evaluated)
  const summary: SyncSummary = { opened: [], updated: [], resolved: [], held: [] }

  for (const [key, m] of merged) {
    const existing = open.get(key)
    if (m.status === "firing") {
      if (!existing) {
        await store.open({
          type: m.worst.type, severity: m.severity, property_id: m.worst.property_id,
          thermostat_id: m.worst.thermostat_id, dedupe_key: key, details: m.details, opened_at: at,
        })
        summary.opened.push(key)
      } else {
        const escalated = SEVERITY_RANK[m.severity] > SEVERITY_RANK[existing.severity]
        await store.update(existing.id, {
          severity: m.severity, property_id: m.worst.property_id, thermostat_id: m.worst.thermostat_id, details: m.details,
          ...(escalated ? { acknowledged_at: null } : {}),   // a worse alert needs a fresh look
        })
        summary.updated.push(key)
      }
    } else if (existing) {
      if (m.status === "clear") {
        await store.resolve(existing.id, at, "condition_cleared")
        summary.resolved.push(key)
      } else {
        summary.held.push(key)
      }
    }
  }

  if (opts.full) {
    for (const [key, a] of open) {
      if (merged.has(key)) continue
      await store.resolve(a.id, at, "out_of_scope")
      summary.resolved.push(key)
    }
  }
  return summary
}
