"use server"

// Guest feedback (Settings > Integrations and Settings > Guest feedback). Admins only.
// The AI key is saved with saveSettings (app_settings.anthropic_api_key, admin-only, never sent back to the browser).

import { revalidatePath } from "next/cache"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { runGuestFeedbackScan } from "@/lib/guest-feedback/scan"
import { approveProposal, dismissProposal, setScanEnabled } from "@/lib/guest-feedback/review"

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error("Unauthorized")
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single()
  if (profile?.role !== "admin") throw new Error("Admin only")
  return user
}

const fail = (e: unknown) => ({ error: e instanceof Error ? e.message : "Unknown error" })

export async function setGuestFeedbackScanEnabled(enabled: boolean): Promise<{ ok?: boolean; error?: string }> {
  try {
    await requireAdmin()
    const r = await setScanEnabled(createAdminClient(), enabled === true)
    if ("error" in r) return r
    revalidatePath("/settings")
    return { ok: true }
  } catch (e) { return fail(e) }
}

export async function scanGuestFeedbackNow(): Promise<{ ok?: boolean; error?: string; message?: string }> {
  try {
    await requireAdmin()
    const r = await runGuestFeedbackScan({ db: createAdminClient() })
    revalidatePath("/settings")
    if (r.disabled) return { error: "The scan is switched off" }
    if (r.skipped)  return { error: "A scan is already running" }
    if (r.error)    return { error: r.error }
    const parts = [
      `${r.threadsScanned} conversation${r.threadsScanned === 1 ? "" : "s"} checked`,
      `${r.aiCalls} AI call${r.aiCalls === 1 ? "" : "s"}`,
      `${r.proposals} new proposal${r.proposals === 1 ? "" : "s"}`,
    ]
    if (r.threadsFailed) parts.push(`${r.threadsFailed} failed (retried next run)`)
    if (r.threadsDeferred) parts.push(`${r.threadsDeferred} left for the next run`)
    if (r.capReached) parts.push("daily AI limit reached")
    return { ok: true, message: parts.join(" · ") }
  } catch (e) { return fail(e) }
}

export async function approveGuestFeedback(id: string): Promise<{ ok?: boolean; error?: string }> {
  try {
    const user = await requireAdmin()
    const r = await approveProposal(createAdminClient(), String(id), user.id)
    if ("error" in r) return r
    revalidatePath("/settings")
    revalidatePath("/operations/maintenance")
    return { ok: true }
  } catch (e) { return fail(e) }
}

export async function dismissGuestFeedback(id: string): Promise<{ ok?: boolean; error?: string }> {
  try {
    await requireAdmin()
    const r = await dismissProposal(createAdminClient(), String(id))
    if ("error" in r) return r
    revalidatePath("/settings")
    return { ok: true }
  } catch (e) { return fail(e) }
}
