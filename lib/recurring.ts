// Recurring maintenance: presets, due dates, grouping and roles. Pure and client-safe.

import { addDays, daysBetween, isYmd } from "./local-date"
import { buildPropertyGroups } from "./property-groups"

export const RECURRING_PRESETS = [
  { name: "Carpet cleaning",        intervalDays: 180 },
  { name: "Couch cleaning",         intervalDays: 180 },
  { name: "Mattress flip / rotate", intervalDays: 180 },
]
export const INTERVAL_CHOICES = [30, 60, 90, 180, 365]
export const MAX_INTERVAL_DAYS = 3650

export const DUE_SOON_DAYS       = 14
export const GRACE_SETTING       = "recurring_overdue_grace_days"
export const DEFAULT_GRACE_DAYS  = 14

export function graceDaysFrom(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN
  return Number.isInteger(n) && n >= 0 && n <= 365 ? n : DEFAULT_GRACE_DAYS
}

export const validInterval = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_INTERVAL_DAYS

// ── Dates ────────────────────────────────────────────────────────────────────

/** Last done + interval, or today + interval. Never empty. */
export function firstDueDate(lastDone: string | null, intervalDays: number, today: string): string {
  return addDays(lastDone ?? today, intervalDays)
}

/** A date something was done. Error message or null. */
export function doneDateProblem(date: unknown, today: string): string | null {
  if (!isYmd(date)) return "Enter a valid date"
  return date > today ? "The date cannot be in the future" : null
}

export type DueStatus = "ok" | "due-soon" | "overdue" | "overdue-late"
export function dueStatus(nextDue: string, today: string, graceDays: number): DueStatus {
  const left = daysBetween(today, nextDue)
  if (left < -graceDays)      return "overdue-late"
  if (left < 0)               return "overdue"
  return left <= DUE_SOON_DAYS ? "due-soon" : "ok"
}

// ── Roles ────────────────────────────────────────────────────────────────────
// A missing role is nobody. Elsewhere in the app it falls back to admin; not here.

export const canEditRecurring     = (role: string | null | undefined) => role === "admin" || role === "cleaner"
export const canCompleteRecurring = (role: string | null | undefined) => canEditRecurring(role) || role === "maintenance"

// ── Grouped listings ─────────────────────────────────────────────────────────

export type RecurringProperty = { id: string; name: string; parent_property_id?: string | null; is_active: boolean }

/** Property → the listing its group's tasks belong to (the parent, or itself). */
export function groupRoots(properties: { id: string; parent_property_id?: string | null }[]): Map<string, string> {
  const roots = new Map(properties.map(p => [p.id, p.id]))
  for (const g of buildPropertyGroups(properties)) for (const id of g.allIds) roots.set(id, g.parent.id)
  return roots
}

/** Tasks to show for each listing: every task of its group. */
export function itemsByListing<T extends { property_id: string }>(items: T[], properties: RecurringProperty[]): Map<string, T[]> {
  const roots = groupRoots(properties)
  return new Map(properties.map(p => [p.id, items.filter(i => roots.get(i.property_id) === roots.get(p.id))]))
}

export type DueItem<T> = T & { unit: string; status: DueStatus; daysLeft: number }

/**
 * Due within DUE_SOON_DAYS or overdue, oldest first. `properties` are the visible ones, inactive
 * included: a task stays listed while any listing of its group is active. `notShown` counts every
 * task left out because nothing in its group is active.
 */
export function dueItems<T extends { property_id: string; next_due_date: string; item_name: string }>(
  items: T[], properties: RecurringProperty[], today: string, graceDays: number,
): { due: DueItem<T>[]; notShown: number } {
  const roots  = groupRoots(properties)
  const byId   = new Map(properties.map(p => [p.id, p]))
  const active = new Set(properties.filter(p => p.is_active).map(p => roots.get(p.id)!))
  const due: DueItem<T>[] = []
  let notShown = 0
  for (const i of items) {
    const root = roots.get(i.property_id)
    if (!root) continue                       // hidden listing: counted from the database instead
    if (!active.has(root)) { notShown++; continue }
    const status = dueStatus(i.next_due_date, today, graceDays)
    if (status === "ok") continue
    due.push({ ...i, unit: byId.get(root)!.name, status, daysLeft: daysBetween(today, i.next_due_date) })
  }
  due.sort((a, b) => a.next_due_date.localeCompare(b.next_due_date) || a.unit.localeCompare(b.unit) || a.item_name.localeCompare(b.item_name))
  return { due, notShown }
}

/** The same task more than once in one group. Nothing is ever deleted because of it. */
export function duplicateItems<T extends { property_id: string; item_name: string }>(
  items: T[], properties: { id: string; parent_property_id?: string | null }[],
): T[][] {
  const roots = groupRoots(properties)
  const by = new Map<string, T[]>()
  for (const i of items) {
    const key = `${roots.get(i.property_id) ?? i.property_id}|${i.item_name.trim().toLowerCase()}`
    by.set(key, [...(by.get(key) ?? []), i])
  }
  return [...by.values()].filter(l => new Set(l.map(i => i.property_id)).size > 1)
}

/** "2 recurring tasks are not shown: 1 on an inactive listing, 1 on a hidden listing." or null. */
export function hiddenNote(inactive: number, hidden: number): string | null {
  const total = inactive + hidden
  if (total === 0) return null
  const part = (n: number, what: string) => (n === 0 ? null : `${n} on ${n === 1 ? (what === "inactive" ? "an inactive" : "a hidden") + " listing" : what + " listings"}`)
  return `${total} recurring task${total === 1 ? " is" : "s are"} not shown: ${[part(inactive, "inactive"), part(hidden, "hidden")].filter(Boolean).join(", ")}.`
}
