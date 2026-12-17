// Guest feedback: what the Settings page shows and what an admin can do with proposals.
// Callers (app/actions/guest-feedback.ts) check that the user is an admin first; `db` is the service-role client.
//
// Proposals are reviewed in GROUPS: similar notes for the same property and category share a group key
// (duplicate_of, or the proposal's own id when it is the first). Every action applies to the whole group:
//   approve   new -> approved; ONE open maintenance issue for the group
//   handled   new -> approved + handled; ONE maintenance issue created as already resolved (resolved_at now), with an
//             optional note (up to 200 characters, refused if it looks like an email address or phone number)
//   dismiss   new -> dismissed
//   undo      a reviewed group -> new again; the issue it created is deleted, but only if nobody edited it since
//             (otherwise nothing changes and the admin is told)
// Every review sets reviewed_at (Undo clears it). A group is reviewed once: actions only change proposals that are
// still 'new', so a double click or two admins at once cannot create two issues. Hidden properties: not listed,
// cannot be reviewed. Proposals hold only the AI's short note and OwnerRez ids; issues get the same, never message text.

import { SYNC_TYPE, lookbackOf, LOOKBACK_DAYS, MAX_LOOKBACK_DAYS } from "./scan"

export type ReviewStatus = "new" | "approved" | "dismissed"
export type ProposalGroup = {
  key           : string            // the group root's id
  ids           : string[]
  property_id   : string
  property_name : string
  category      : "maintenance" | "upgrade" | "other"
  note          : string            // the earliest note in the group
  count         : number
  first_date    : string
  latest_date   : string
  status        : ReviewStatus
  handled       : boolean
  reviewed_at   : string | null
  similar_to    : { status: ReviewStatus; handled: boolean; reviewed_at: string | null } | null   // an earlier, reviewed item
}

export type GuestFeedbackPanel = {
  available     : boolean           // false before the stage 1 migration is applied
  enabled       : boolean
  aiKeySet      : boolean
  oauthTokenSet : boolean
  aiCallsToday  : number
  aiDailyCap    : number
  lookbackDays  : number
  lastRunAt     : string | null
  lastSuccessAt : string | null
  lastRun       : { status: string; startedAt: string | null; proposals: number | null; failedThreads: number | null; error: string | null; threadsWaiting: number | null } | null
  toReview      : ProposalGroup[]   // newest message first
  reviewed      : ProposalGroup[]   // the last 20 reviewed groups, most recent first
}

const ISSUE_CATEGORY: Record<string, string> = {
  maintenance: "Guest feedback",
  upgrade    : "Guest feedback: upgrade idea",
  other      : "Guest feedback",
}
export const HANDLED_NOTE_MAX = 200
// The same contact-details refusal as the proposals' note check in the database
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i
const PHONE = /\d{3}[\s.()-]*\d{3}[\s.-]*\d{4}/

const keyOf = (p: any): string => p.duplicate_of ?? p.id
const ms = (d: unknown) => (typeof d === "string" ? Date.parse(d) : NaN)

function toGroup(members: any[], names: Map<string, string>, root: any | null): ProposalGroup {
  const sorted = [...members].sort((a, b) => ms(a.message_date) - ms(b.message_date))
  const first = sorted[0], last = sorted[sorted.length - 1]
  const key = keyOf(first)
  return {
    key, ids: sorted.map(p => p.id), property_id: first.property_id, property_name: names.get(first.property_id) ?? "",
    category: first.category, note: first.note, count: sorted.length, first_date: first.message_date, latest_date: last.message_date,
    status: first.status, handled: sorted.some(p => p.handled === true), reviewed_at: first.reviewed_at ?? null,
    similar_to: root && !members.some(m => m.id === root.id) && root.status !== "new"
      ? { status: root.status, handled: root.handled === true, reviewed_at: root.reviewed_at ?? null } : null,
  }
}

export async function loadGuestFeedbackPanel(db: any): Promise<GuestFeedbackPanel> {
  const [stateR, settingsR, logR, newR, doneR, propsR] = await Promise.all([
    db.from("guest_feedback_scan_state").select("*").maybeSingle(),
    db.from("app_settings").select("key, value").in("key", ["anthropic_api_key", "ownerrez_oauth_token"]),
    db.from("sync_log").select("status, started_at, records_synced, records_failed, error_message, metadata").eq("sync_type", SYNC_TYPE).order("created_at", { ascending: false }).limit(1),
    db.from("guest_feedback_proposals").select("*").eq("status", "new").order("message_date", { ascending: false }).limit(1000),
    db.from("guest_feedback_proposals").select("*").neq("status", "new").order("reviewed_at", { ascending: false }).limit(200),
    db.from("visible_properties").select("id, external_name, internal_name"),
  ])
  const keys = new Set(((settingsR.data ?? []) as any[]).filter(s => typeof s.value === "string" ? s.value.replace(/^"|"$/g, "").trim() : s.value).map(s => s.key))
  const state = stateR.data as any
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date())
  const names = new Map<string, string>(((propsR.data ?? []) as any[]).map(p => [p.id, p.internal_name || p.external_name]))
  const visible = (p: any) => names.has(p.property_id)                // hidden properties are not shown

  // To review: new proposals grouped by key
  const newRows = ((newR.data ?? []) as any[]).filter(visible)
  const byKey = new Map<string, any[]>()
  for (const p of newRows) byKey.set(keyOf(p), [...(byKey.get(keyOf(p)) ?? []), p])
  // Roots that are not new themselves (already reviewed): for the "similar to an earlier item" label
  const doneRows = ((doneR.data ?? []) as any[]).filter(visible)
  const known = new Map<string, any>([...newRows, ...doneRows].map(p => [p.id, p]))
  const missingRoots = [...byKey.keys()].filter(k => !known.has(k))
  if (missingRoots.length) {
    const { data } = await db.from("guest_feedback_proposals").select("*").in("id", missingRoots)
    for (const p of (data ?? []) as any[]) known.set(p.id, p)
  }
  const toReview = [...byKey.entries()].map(([k, ms_]) => toGroup(ms_, names, known.get(k) ?? null))
    .sort((a, b) => ms(b.latest_date) - ms(a.latest_date))

  // Reviewed: grouped by key + the moment they were reviewed together
  const doneGroups = new Map<string, any[]>()
  for (const p of doneRows) {
    const k = `${keyOf(p)}|${p.status}|${ms(p.reviewed_at)}`
    doneGroups.set(k, [...(doneGroups.get(k) ?? []), p])
  }
  const reviewed = [...doneGroups.values()].map(g => toGroup(g, names, null))
    .sort((a, b) => ms(b.reviewed_at) - ms(a.reviewed_at)).slice(0, 20)

  const log = ((logR.data ?? []) as any[])[0]
  const waiting = log?.metadata && typeof log.metadata.threadsWaiting === "number" ? log.metadata.threadsWaiting : null
  return {
    available     : !stateR.error && !!state,
    enabled       : state?.enabled === true,
    aiKeySet      : keys.has("anthropic_api_key"),
    oauthTokenSet : keys.has("ownerrez_oauth_token"),
    aiCallsToday  : state?.ai_calls_date === today ? Number(state.ai_calls_today) || 0 : 0,
    aiDailyCap    : Number(state?.ai_daily_cap ?? 50),
    lookbackDays  : lookbackOf(state),
    lastRunAt     : state?.last_run_at ?? null,
    lastSuccessAt : state?.last_success_at ?? null,
    lastRun       : log ? { status: log.status, startedAt: log.started_at ?? null, proposals: log.records_synced ?? null, failedThreads: log.records_failed ?? null, error: log.error_message ?? null, threadsWaiting: waiting } : null,
    toReview, reviewed,
  }
}

/** The proposals of a group that are still new (the root itself if new, and every new proposal pointing at it). */
async function newMembers(db: any, key: string): Promise<any[] | { error: string }> {
  const [a, b] = await Promise.all([
    db.from("guest_feedback_proposals").select("*").eq("id", key).eq("status", "new"),
    db.from("guest_feedback_proposals").select("*").eq("duplicate_of", key).eq("status", "new"),
  ])
  if (a.error || b.error) return { error: "Could not read the proposals" }
  return [...(a.data ?? []), ...(b.data ?? [])]
}

export function checkHandledNote(note: string | undefined): { note: string | null } | { error: string } {
  const n = (note ?? "").replace(/\s+/g, " ").trim()
  if (!n) return { note: null }
  if (n.length > HANDLED_NOTE_MAX) return { error: `The note is longer than ${HANDLED_NOTE_MAX} characters` }
  if (EMAIL.test(n) || PHONE.test(n)) return { error: "The note looks like it contains an email address or phone number" }
  return { note: n }
}

export type ReviewAction = "approve" | "handled" | "dismiss"

export async function reviewGroup(db: any, key: string, action: ReviewAction, userId: string, opts: { note?: string } = {}, now = new Date()):
  Promise<{ ok: true; count: number; issueId: string | null } | { error: string }> {
  const checked = action === "handled" ? checkHandledNote(opts.note) : { note: null }
  if ("error" in checked) return checked
  const found = await newMembers(db, String(key))
  if ("error" in found) return found
  if (!found.length) return { error: "Already reviewed or not found" }
  const propertyId = found[0].property_id
  const { data: visible } = await db.from("visible_properties").select("id").eq("id", propertyId).maybeSingle()
  if (!visible) return { error: "The property is hidden; unhide it first" }

  // Claim the group first (only rows still 'new'), so two clicks cannot both create an issue.
  const reviewedAt = now.toISOString()
  const status = action === "dismiss" ? "dismissed" : "approved"
  const { data: claimed, error: claimErr } = await db.from("guest_feedback_proposals")
    .update({ status, reviewed_at: reviewedAt, ...(action === "handled" ? { handled: true } : {}) })
    .in("id", found.map(p => p.id)).eq("status", "new").select("*")
  if (claimErr) return { error: "Could not update the proposals" }
  if (!claimed?.length) return { error: "Already reviewed or not found" }
  if (action === "dismiss") return { ok: true, count: claimed.length, issueId: null }

  const rows = [...claimed].sort((a: any, b: any) => ms(a.message_date) - ms(b.message_date))
  const first = rows[0], last = rows[rows.length - 1]
  const day = (d: string) => String(d).slice(0, 10)
  const threads = [...new Set(rows.map((p: any) => p.source_thread_id))]
  const from = rows.length === 1
    ? `From a guest message on ${day(first.message_date)} (OwnerRez thread ${first.source_thread_id}).`
    : `Mentioned in ${rows.length} guest messages, ${day(first.message_date)} to ${day(last.message_date)} (OwnerRez thread${threads.length === 1 ? "" : "s"} ${threads.join(", ")}).`
  const handled = action === "handled"
  const { data: issue, error: insErr } = await db.from("maintenance_issues").insert({
    property_id  : first.property_id,
    reported_by  : userId,
    reporter_name: "Guest feedback scan",
    title        : first.note,
    description  : `${from} Note written by the AI scan; ${handled ? "marked as already handled" : "approved"} by an admin.`,
    category     : ISSUE_CATEGORY[first.category] ?? "Guest feedback",
    priority     : first.category === "maintenance" ? "medium" : "low",
    status       : handled ? "resolved" : "open",
    resolved_at  : handled ? reviewedAt : null,
    notes        : handled ? checked.note : null,
  }).select("id").single()
  const ids = rows.map((p: any) => p.id)
  if (insErr || !issue) {
    // Put the group back so it can be reviewed again.
    await db.from("guest_feedback_proposals").update({ status: "new", reviewed_at: null, handled: false }).in("id", ids).eq("status", "approved")
    return { error: "Could not create the maintenance issue" }
  }
  await db.from("guest_feedback_proposals").update({ maintenance_issue_id: issue.id }).in("id", ids)
  return { ok: true, count: rows.length, issueId: issue.id }
}

/** Undo a reviewed group (the ids shown together in the reviewed list). */
export async function undoReview(db: any, ids: string[]): Promise<{ ok: true; count: number; issueDeleted: boolean } | { error: string }> {
  const list = [...new Set((ids ?? []).map(String))].slice(0, 500)
  if (!list.length) return { error: "Nothing to undo" }
  const { data: rows, error } = await db.from("guest_feedback_proposals").select("*").in("id", list)
  if (error) return { error: "Could not read the proposals" }
  if (!rows?.length || rows.length !== list.length) return { error: "Not found" }
  const status = rows[0].status
  if (rows.some((p: any) => p.status === "new")) return { error: "Not reviewed (nothing to undo)" }
  if (rows.some((p: any) => p.status !== status || keyOf(p) !== keyOf(rows[0]) || ms(p.reviewed_at) !== ms(rows[0].reviewed_at)))
    return { error: "These were not reviewed together" }
  const issueIds = [...new Set(rows.map((p: any) => p.maintenance_issue_id).filter(Boolean))] as string[]
  if (issueIds.length > 1) return { error: "These were not reviewed together" }
  // Approved with no linked issue: approved before Undo existed (the issue is not linked) or the issue was deleted.
  // Either way the issue cannot be found safely, so nothing changes.
  if (status === "approved" && !issueIds.length)
    return { error: "No linked maintenance issue (approved before Undo existed, or the issue was deleted); nothing changed" }

  let issueDeleted = false
  if (issueIds.length) {
    const { data: issue, error: readErr } = await db.from("maintenance_issues").select("id, created_at, updated_at").eq("id", issueIds[0]).maybeSingle()
    if (readErr) return { error: "Could not read the maintenance issue" }
    if (issue) {
      if (ms(issue.updated_at) !== ms(issue.created_at))
        return { error: "The maintenance issue was edited since; it was left as is and the review was not undone" }
      // Delete only if still unedited at this moment
      const { data: gone, error: delErr } = await db.from("maintenance_issues").delete().eq("id", issue.id).eq("updated_at", issue.updated_at).select("id")
      if (delErr) return { error: "Could not delete the maintenance issue" }
      if (!gone?.length) return { error: "The maintenance issue was edited since; it was left as is and the review was not undone" }
      issueDeleted = true
    }
  }
  const { data: back, error: upErr } = await db.from("guest_feedback_proposals")
    .update({ status: "new", reviewed_at: null, handled: false, maintenance_issue_id: null }).in("id", list).eq("status", status).select("id")
  if (upErr) return { error: issueDeleted ? "The issue was deleted but the proposals could not be reset; try Undo again" : "Could not update the proposals" }
  return { ok: true, count: back?.length ?? 0, issueDeleted }
}

export async function setScanEnabled(db: any, enabled: boolean, now = new Date()): Promise<{ ok: true } | { error: string }> {
  const { data, error } = await db.from("guest_feedback_scan_state")
    .update({ enabled, updated_at: now.toISOString() }).eq("id", true).select("enabled")
  if (error || !data?.length) return { error: "Could not change the switch (is the guest feedback migration applied?)" }
  return { ok: true }
}

/** The look-back (days, 1-365) and the daily AI cap (0-1000), the same limits as the table's checks. */
export async function setScanLimits(db: any, limits: { lookbackDays: number; dailyCap: number }, now = new Date()): Promise<{ ok: true } | { error: string }> {
  const lb = Number(limits.lookbackDays), cap = Number(limits.dailyCap)
  if (!Number.isInteger(lb) || lb < 1 || lb > MAX_LOOKBACK_DAYS) return { error: `Look-back must be a whole number of days from 1 to ${MAX_LOOKBACK_DAYS} (normally ${LOOKBACK_DAYS})` }
  if (!Number.isInteger(cap) || cap < 0 || cap > 1000) return { error: "Daily AI limit must be a whole number from 0 to 1000" }
  const { data, error } = await db.from("guest_feedback_scan_state")
    .update({ lookback_days: lb, ai_daily_cap: cap, updated_at: now.toISOString() }).eq("id", true).select("id")
  if (error || !data?.length) return { error: "Could not save (is the backfill migration applied?)" }
  return { ok: true }
}
