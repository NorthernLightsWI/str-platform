"use server"

import { revalidatePath } from "next/cache"
import { createClient }      from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { canChangeTaskStatus, canCreateTask, canDeleteTask, knownRole, TASK_STATUSES } from "@/lib/roles"

// Admins: every task. Cleaners and maintenance: only the status of tasks assigned to them (tasks.assigned_to).
// A user with no profile or an unknown role is denied. The database enforces the same rules (RLS and a trigger).

async function getUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null
  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single()
  return { id: user.id, role: knownRole(profile?.role) }   // null = no profile / unknown role: denied below
}

export async function createTask(data: {
  property_id              : string
  recommendation_id?       : string
  title                    : string
  description?             : string
  priority                 : string
  estimated_revenue_impact?: number | null
  due_date?                : string | null
}): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!canCreateTask(user.role)) return { error: "Forbidden" }

  const admin = createAdminClient() as any
  const { error } = await admin.from("tasks").insert({
    property_id              : data.property_id,
    recommendation_id        : data.recommendation_id ?? null,
    title                    : data.title,
    description              : data.description ?? null,
    priority                 : data.priority,
    estimated_revenue_impact : data.estimated_revenue_impact ?? null,
    due_date                 : data.due_date ?? null,
    created_by               : user.id,
  })

  if (error) return { error: error.message }
  revalidatePath(`/properties/${data.property_id}`)
  revalidatePath("/tasks")
  return { ok: true }
}

export async function updateTaskStatus(
  id        : string,
  propertyId: string,
  status    : string,
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!user.role) return { error: "Forbidden" }
  if (!(TASK_STATUSES as readonly string[]).includes(status)) return { error: "Unknown status" }

  const admin = createAdminClient() as any
  // Admins change any task, as before (no lookup). Anyone else only a task assigned to them.
  if (user.role !== "admin") {
    const { data: task, error: re } = await admin.from("visible_tasks").select("id, assigned_to").eq("id", id).maybeSingle()
    if (re) return { error: re.message }
    const allowed = canChangeTaskStatus(user.role, user.id, task)
    if (!allowed.ok) return { error: allowed.error }
  }

  const patch: Record<string, unknown> = { status }
  if (status === "completed") patch.completed_at = new Date().toISOString()

  let q = admin.from("tasks").update(patch).eq("id", id)
  if (user.role !== "admin") q = q.eq("assigned_to", user.id)   // still theirs at the moment of the write
  const { error } = await q
  if (error) return { error: error.message }
  revalidatePath(`/properties/${propertyId}`)
  revalidatePath("/tasks")
  return { ok: true }
}

export async function deleteTask(
  id        : string,
  propertyId: string,
): Promise<{ ok?: boolean; error?: string }> {
  const user = await getUser()
  if (!user) return { error: "Unauthorized" }
  if (!canDeleteTask(user.role)) return { error: "Forbidden" }

  const admin = createAdminClient() as any
  const { error } = await admin.from("tasks").delete().eq("id", id)
  if (error) return { error: error.message }
  revalidatePath(`/properties/${propertyId}`)
  revalidatePath("/tasks")
  return { ok: true }
}
