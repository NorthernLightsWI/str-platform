// Guest feedback: what the Settings page shows and what an admin can do with a proposal.
// Callers (app/actions/guest-feedback.ts) check that the user is an admin first; `db` is the service-role client.
//
//   loadGuestFeedbackPanel  kill switch, last run counts, whether the AI key is saved, the proposals to review
//   approveProposal         new -> approved (reviewed_at set) and ONE maintenance_issues row (status open)
//   dismissProposal         new -> dismissed (reviewed_at set)
//   setScanEnabled          the kill switch
//
// A proposal is reviewed once: approve and dismiss only change a proposal that is still 'new', so a double click or
// two admins at once cannot create two issues. Proposals of hidden properties are not listed and cannot be approved.
// The proposal holds only the AI's short note and OwnerRez ids; the issue gets the same, never message text.

import { SYNC_TYPE } from "./scan"

export type ProposalRow = {
  id            : string
  property_id   : string
  property_name : string
  category      : "maintenance" | "upgrade" | "other"
  note          : string
  source_thread_id: number
  message_date  : string
  status        : "new" | "approved" | "dismissed"
  reviewed_at   : string | null
}

export type GuestFeedbackPanel = {
  available     : boolean           // false before the stage 1 migration is applied
  enabled       : boolean
  aiKeySet      : boolean
  oauthTokenSet : boolean
  aiCallsToday  : number
  aiDailyCap    : number
  lastRunAt     : string | null
  lastSuccessAt : string | null
  lastRun       : { status: string; startedAt: string | null; proposals: number | null; failedThreads: number | null; error: string | null } | null
  proposals     : ProposalRow[]     // new first (newest message first), then the last 20 reviewed
}

const ISSUE_CATEGORY: Record<string, string> = {
  maintenance: "Guest feedback",
  upgrade    : "Guest feedback: upgrade idea",
  other      : "Guest feedback",
}

export async function loadGuestFeedbackPanel(db: any): Promise<GuestFeedbackPanel> {
  const [stateR, settingsR, logR, newR, doneR, propsR] = await Promise.all([
    db.from("guest_feedback_scan_state").select("enabled, ai_calls_today, ai_calls_date, ai_daily_cap, last_run_at, last_success_at").maybeSingle(),
    db.from("app_settings").select("key, value").in("key", ["anthropic_api_key", "ownerrez_oauth_token"]),
    db.from("sync_log").select("status, started_at, records_synced, records_failed, error_message").eq("sync_type", SYNC_TYPE).order("created_at", { ascending: false }).limit(1),
    db.from("guest_feedback_proposals").select("id, property_id, category, note, source_thread_id, message_date, status, reviewed_at").eq("status", "new").order("message_date", { ascending: false }).limit(200),
    db.from("guest_feedback_proposals").select("id, property_id, category, note, source_thread_id, message_date, status, reviewed_at").neq("status", "new").order("reviewed_at", { ascending: false }).limit(20),
    db.from("visible_properties").select("id, external_name, internal_name"),
  ])
  const keys = new Set(((settingsR.data ?? []) as any[]).filter(s => typeof s.value === "string" ? s.value.replace(/^"|"$/g, "").trim() : s.value).map(s => s.key))
  const state = stateR.data as any
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date())
  const names = new Map(((propsR.data ?? []) as any[]).map(p => [p.id, p.internal_name || p.external_name]))
  const rows = [...((newR.data ?? []) as any[]), ...((doneR.data ?? []) as any[])]
    .filter(p => names.has(p.property_id))              // hidden properties are not shown
    .map(p => ({ ...p, property_name: names.get(p.property_id) as string })) as ProposalRow[]
  const log = ((logR.data ?? []) as any[])[0]
  return {
    available     : !stateR.error && !!state,
    enabled       : state?.enabled === true,
    aiKeySet      : keys.has("anthropic_api_key"),
    oauthTokenSet : keys.has("ownerrez_oauth_token"),
    aiCallsToday  : state?.ai_calls_date === today ? Number(state.ai_calls_today) || 0 : 0,
    aiDailyCap    : Number(state?.ai_daily_cap ?? 50),
    lastRunAt     : state?.last_run_at ?? null,
    lastSuccessAt : state?.last_success_at ?? null,
    lastRun       : log ? { status: log.status, startedAt: log.started_at ?? null, proposals: log.records_synced ?? null, failedThreads: log.records_failed ?? null, error: log.error_message ?? null } : null,
    proposals     : rows,
  }
}

/** new -> approved and one open maintenance issue. Returns the issue id. */
export async function approveProposal(db: any, id: string, userId: string, now = new Date()): Promise<{ ok: true; issueId: string } | { error: string }> {
  const { data: found, error: readErr } = await db.from("guest_feedback_proposals")
    .select("id, property_id, category, note, source_thread_id, message_date, status").eq("id", id).maybeSingle()
  if (readErr) return { error: "Could not read the proposal" }
  if (!found) return { error: "Proposal not found" }
  if (found.status !== "new") return { error: "Already reviewed" }
  const { data: visible } = await db.from("visible_properties").select("id").eq("id", found.property_id).maybeSingle()
  if (!visible) return { error: "The property is hidden; unhide it first" }

  // Claim it first (only while still 'new'), so two clicks cannot both create an issue.
  const reviewedAt = now.toISOString()
  const { data: claimed, error: claimErr } = await db.from("guest_feedback_proposals")
    .update({ status: "approved", reviewed_at: reviewedAt }).eq("id", id).eq("status", "new").select("id")
  if (claimErr) return { error: "Could not update the proposal" }
  if (!claimed?.length) return { error: "Already reviewed" }

  const day = String(found.message_date).slice(0, 10)
  const { data: issue, error: insErr } = await db.from("maintenance_issues").insert({
    property_id  : found.property_id,
    reported_by  : userId,
    reporter_name: "Guest feedback scan",
    title        : found.note,
    description  : `From a guest message on ${day} (OwnerRez thread ${found.source_thread_id}). Note written by the AI scan and approved by an admin.`,
    category     : ISSUE_CATEGORY[found.category] ?? "Guest feedback",
    priority     : found.category === "maintenance" ? "medium" : "low",
    status       : "open",
  }).select("id").single()
  if (insErr || !issue) {
    // Put the proposal back so it can be approved again.
    await db.from("guest_feedback_proposals").update({ status: "new", reviewed_at: null }).eq("id", id).eq("status", "approved")
    return { error: "Could not create the maintenance issue" }
  }
  return { ok: true, issueId: issue.id }
}

export async function dismissProposal(db: any, id: string, now = new Date()): Promise<{ ok: true } | { error: string }> {
  const { data, error } = await db.from("guest_feedback_proposals")
    .update({ status: "dismissed", reviewed_at: now.toISOString() }).eq("id", id).eq("status", "new").select("id")
  if (error) return { error: "Could not update the proposal" }
  if (!data?.length) return { error: "Already reviewed or not found" }
  return { ok: true }
}

export async function setScanEnabled(db: any, enabled: boolean, now = new Date()): Promise<{ ok: true } | { error: string }> {
  const { data, error } = await db.from("guest_feedback_scan_state")
    .update({ enabled, updated_at: now.toISOString() }).eq("id", true).select("enabled")
  if (error || !data?.length) return { error: "Could not change the switch (is the guest feedback migration applied?)" }
  return { ok: true }
}
