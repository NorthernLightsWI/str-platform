"use server"

// Guest feedback (Settings > Integrations and Settings > Guest feedback). Admins only.
// The AI key is saved with saveSettings (app_settings.anthropic_api_key, admin-only, never sent back to the browser).

import { revalidatePath } from "next/cache"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { runGuestFeedbackScan } from "@/lib/guest-feedback/scan"
import { reviewGroup, undoReview, setScanEnabled, setScanLimits, type ReviewAction } from "@/lib/guest-feedback/review"

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new Error("Unauthorized")
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single()
  if (profile?.role !== "admin") throw new Error("Admin only")
  return user
}

const fail = (e: unknown) => ({ error: e instanceof Error ? e.message : "Unknown error" })
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`

export async function setGuestFeedbackScanEnabled(enabled: boolean): Promise<{ ok?: boolean; error?: string }> {
  try {
    await requireAdmin()
    const r = await setScanEnabled(createAdminClient(), enabled === true)
    if ("error" in r) return r
    revalidatePath("/settings")
    return { ok: true }
  } catch (e) { return fail(e) }
}

export async function setGuestFeedbackLimits(lookbackDays: number, dailyCap: number): Promise<{ ok?: boolean; error?: string }> {
  try {
    await requireAdmin()
    const r = await setScanLimits(createAdminClient(), { lookbackDays: Number(lookbackDays), dailyCap: Number(dailyCap) })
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
      `${plural(r.threadsScanned, "conversation")} checked`,
      plural(r.aiCalls, "AI call"),
      `${plural(r.proposals, "new proposal")}${r.grouped ? ` (${r.grouped} grouped with similar ones)` : ""}`,
    ]
    if (r.threadsFailed) parts.push(`${r.threadsFailed} failed (retried next run)`)
    if (r.threadsWaiting) parts.push(`${plural(r.threadsWaiting, "thread")} waiting`)
    if (r.capReached) parts.push("daily AI limit reached")
    return { ok: true, message: parts.join(" · ") }
  } catch (e) { return fail(e) }
}

/** Approve, Already handled or Dismiss a whole group (key = the group's root proposal id). */
export async function reviewGuestFeedback(key: string, action: ReviewAction, note?: string): Promise<{ ok?: boolean; error?: string }> {
  try {
    const user = await requireAdmin()
    if (action !== "approve" && action !== "handled" && action !== "dismiss") return { error: "Unknown action" }
    const r = await reviewGroup(createAdminClient(), String(key), action, user.id, { note: typeof note === "string" ? note : undefined })
    if ("error" in r) return r
    revalidatePath("/settings")
    if (action !== "dismiss") revalidatePath("/operations/maintenance")
    return { ok: true }
  } catch (e) { return fail(e) }
}

export async function undoGuestFeedback(ids: string[]): Promise<{ ok?: boolean; error?: string }> {
  try {
    await requireAdmin()
    const r = await undoReview(createAdminClient(), Array.isArray(ids) ? ids.map(String) : [])
    if ("error" in r) return r
    revalidatePath("/settings")
    if (r.issueDeleted) revalidatePath("/operations/maintenance")
    return { ok: true }
  } catch (e) { return fail(e) }
}
