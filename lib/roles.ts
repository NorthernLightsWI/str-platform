// User roles. Pure and client-safe.
//
// A signed-in user with no profile, or with a role we do not know, has NO role: they are denied everything a role
// would allow. (This used to fall back to "admin"; it must never do that.)

export type Role = "admin" | "cleaner" | "maintenance"
export const ROLES: readonly Role[] = ["admin", "cleaner", "maintenance"]

/** The user's role, or null when there is no profile or the role is unknown. */
export function knownRole(role: unknown): Role | null {
  return typeof role === "string" && (ROLES as readonly string[]).includes(role) ? (role as Role) : null
}

export const isAdminRole = (role: unknown) => knownRole(role) === "admin"

// ── Tasks (table tasks) ─────────────────────────────────────────────────────
// Admins: everything. Cleaners and maintenance: read and change the status of tasks assigned to them, nothing else.
// The database enforces the same (migration 20261209000001: RLS plus a trigger on the other columns).

export const TASK_STATUSES = ["open", "in_progress", "completed"] as const

export type TaskDecision = { ok: true } | { ok: false; error: string }

export function canChangeTaskStatus(role: unknown, userId: string, task: { assigned_to: string | null } | null): TaskDecision {
  const r = knownRole(role)
  if (!r) return { ok: false, error: "Forbidden" }
  if (!task) return { ok: false, error: "Task not found" }
  if (r === "admin") return { ok: true }
  return task.assigned_to === userId ? { ok: true } : { ok: false, error: "Forbidden" }
}

export const canCreateTask = (role: unknown) => isAdminRole(role)
export const canDeleteTask = (role: unknown) => isAdminRole(role)

// ── Cleaning records ────────────────────────────────────────────────────────
// Admins and cleaners record cleans. A cleaner only changes their own records (assigned_to); admins any.

export const canRecordCleaning = (role: unknown) => { const r = knownRole(role); return r === "admin" || r === "cleaner" }
