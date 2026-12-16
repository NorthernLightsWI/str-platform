// Guest feedback scan: turn maintenance problems and upgrade suggestions in guest messages into PROPOSALS that an
// admin approves or dismisses (guest_feedback_proposals). Runs from app/api/guest-feedback/scan (pg_cron at :20 and
// :50) and does nothing while the kill switch guest_feedback_scan_state.enabled is off.
//
// Each run:
//   1. kill switch off -> return at once (no OwnerRez or AI call, no log row)
//   2. overlap guard: one running scan at a time (sync_log, sync_type 'guest_feedback'); a second is logged 'skipped'
//   3. GET /v2/threads (up to 3 pages); keep threads with a message in the last 30 days whose last_message_id or
//      last_message_date_utc changed since the saved state; newest first, at most 15 per run
//   4. per thread: map OwnerRez property_id -> our property (none or hidden: skipped, state advanced);
//      GET /v2/messages?threadId=&limit=100 (following next_page_url, up to 5 pages); only messages from the guest
//      (from_role "guest"; OwnerRez also has "owner" and "support"), not drafts, newer than the saved state and the
//      30-day window (at most the newest 5 per thread); redact; one AI call per message within the daily cap;
//      a valid finding becomes a proposal (one per message, ever)
//   5. a thread's state advances only when it was fully processed; a failed thread (OwnerRez or AI error) or one cut
//      off by the daily cap is retried next run
//
// Stored and logged: ids, dates, counts, the AI's short note. Never message text, guest names or contact details,
// the OAuth token or the AI key. Errors are logged as path + HTTP status only.

import { todayLocal } from "@/lib/local-date"
import { redact } from "./redact"
import { classifyMessage, type Finding } from "./classify"
import { ownerRezReader, OwnerRezRateLimited, type OwnerRezFetch, type OwnerRezReader } from "./ownerrez"

export const SYNC_TYPE          = "guest_feedback"
export const MAX_THREADS_PER_RUN = 15
export const MAX_MESSAGES_PER_THREAD = 5
export const MAX_THREAD_PAGES   = 3
export const MAX_MESSAGE_PAGES  = 5       // per thread, 100 messages a page
export const LOOKBACK_DAYS      = 30
export const MIN_TEXT_CHARS     = 15      // shorter (after redaction) is never sent: "Thanks!", "On our way"
const STALE_RUN_MS = 10 * 60_000

export type ScanDeps = {
  db              : any                                  // service-role Supabase client
  ownerRezFetch?  : OwnerRezFetch                        // tests
  anthropicFetch? : typeof fetch                         // tests
  classify?       : typeof classifyMessage               // tests
  now?            : () => Date
  sleep?          : (ms: number) => Promise<void>
}

export type ScanResult = {
  disabled?: true; skipped?: true; error?: string
  threadsListed: number; threadsChanged: number; threadsScanned: number; threadsDeferred: number
  threadsNoProperty: number; threadsFailed: number
  messagesConsidered: number; messagesTooShort: number; aiCalls: number
  proposals: number; findingsDropped: number; duplicates: number; capReached: boolean
}

const empty = (): ScanResult => ({
  threadsListed: 0, threadsChanged: 0, threadsScanned: 0, threadsDeferred: 0, threadsNoProperty: 0, threadsFailed: 0,
  messagesConsidered: 0, messagesTooShort: 0, aiCalls: 0, proposals: 0, findingsDropped: 0, duplicates: 0, capReached: false,
})

const settingString = (v: unknown): string => {
  if (typeof v !== "string") return ""
  try { const p = JSON.parse(v); if (typeof p === "string") return p.trim() } catch { /* plain string */ }
  return v.trim()
}
const itemsOf = (b: any): any[] => (Array.isArray(b?.items) ? b.items : Array.isArray(b) ? b : [])
const ms = (d: unknown) => (typeof d === "string" ? Date.parse(d) : NaN)
const isGuest = (m: any) => typeof m?.from_role === "string" && /guest/i.test(m.from_role)

/** Guest name strings from a messages response (kept in memory for redaction only, never stored or logged). */
function guestNames(body: any): string[] {
  const out: string[] = []
  const g = body?.guest
  if (g && typeof g === "object") for (const [k, v] of Object.entries(g)) if (/name/i.test(k) && typeof v === "string") out.push(v)
  return out
}

export async function runGuestFeedbackScan(deps: ScanDeps): Promise<ScanResult> {
  const db = deps.db
  const now = deps.now ?? (() => new Date())
  const r = empty()

  // 1. Kill switch
  const { data: state, error: stateErr } = await db.from("guest_feedback_scan_state").select("*").eq("id", true).maybeSingle()
  if (stateErr || !state) return { ...r, error: "guest feedback tables are not set up" }
  if (!state.enabled) return { ...r, disabled: true }

  // 2. Overlap guard (a run left 'running' for over 10 minutes crashed: close it first)
  const startedAt = now().toISOString()
  await db.from("sync_log").update({ status: "error", error_message: "abandoned: no finish within 10 minutes", completed_at: startedAt })
    .eq("sync_type", SYNC_TYPE).eq("status", "running").lt("started_at", new Date(now().getTime() - STALE_RUN_MS).toISOString())
  const { data: logRow, error: openErr } = await db.from("sync_log").insert({ sync_type: SYNC_TYPE, status: "running", started_at: startedAt }).select("id").single()
  if (openErr) {
    if (openErr.code === "23505") {
      await db.from("sync_log").insert({ sync_type: SYNC_TYPE, status: "skipped", started_at: startedAt, completed_at: now().toISOString(), records_synced: 0, records_failed: 0, metadata: { reason: "another scan was running" } })
      return { ...r, skipped: true }
    }
    return { ...r, error: "could not open the scan log entry" }
  }
  const logId = logRow?.id
  const finish = async (status: "success" | "error", error?: string) => {
    const { capReached, ...counts } = r
    await db.from("sync_log").update({
      status, error_message: error ?? null, completed_at: now().toISOString(),
      records_synced: r.proposals, records_failed: r.threadsFailed, metadata: { ...counts, capReached },
    }).eq("id", logId)
    const patch: Record<string, unknown> = { last_run_at: startedAt, updated_at: now().toISOString() }
    if (status === "success" && r.threadsFailed === 0) patch.last_success_at = now().toISOString()
    await db.from("guest_feedback_scan_state").update(patch).eq("id", true)
  }

  try {
    // Secrets (admin-only app_settings rows; read with the service role). Only the names appear in errors.
    const { data: settings } = await db.from("app_settings").select("key, value").in("key", ["ownerrez_oauth_token", "anthropic_api_key"])
    const get = (k: string) => settingString((settings ?? []).find((s: any) => s.key === k)?.value)
    const token = get("ownerrez_oauth_token"), aiKey = get("anthropic_api_key")
    const missing = [!token && "ownerrez_oauth_token", !aiKey && "anthropic_api_key"].filter(Boolean)
    if (missing.length) { await finish("error", `not set in Settings: ${missing.join(", ")}`); return { ...r, error: `not set: ${missing.join(", ")}` } }

    const or = ownerRezReader(token, { fetch: deps.ownerRezFetch, sleep: deps.sleep })
    const classify = deps.classify ?? classifyMessage

    // 3. Changed threads
    const threads: any[] = []
    let next: string | null = "/v2/threads?limit=100"
    for (let page = 0; next && page < MAX_THREAD_PAGES; page++) {
      const body = await or.get(next)
      threads.push(...itemsOf(body))
      next = typeof body?.next_page_url === "string" && body.next_page_url ? body.next_page_url : null
    }
    r.threadsListed = threads.length
    const cutoff = now().getTime() - LOOKBACK_DAYS * 86_400_000
    const recent = threads.filter(t => t?.id != null && ms(t.last_message_date_utc) >= cutoff)
    const ids = recent.map(t => Number(t.id))
    const { data: seenRows } = ids.length ? await db.from("guest_feedback_thread_state").select("*").in("thread_id", ids) : { data: [] }
    const seen = new Map<number, any>((seenRows ?? []).map((s: any) => [Number(s.thread_id), s]))
    const changed = recent.filter(t => {
      const s = seen.get(Number(t.id))
      return !s || Number(s.last_message_id) !== Number(t.last_message_id) || ms(s.last_message_date_utc) !== ms(t.last_message_date_utc)
    }).sort((a, b) => ms(b.last_message_date_utc) - ms(a.last_message_date_utc))
    r.threadsChanged = changed.length
    const batch = changed.slice(0, MAX_THREADS_PER_RUN)
    r.threadsDeferred = changed.length - batch.length

    // Property map (OwnerRez property id -> our property)
    const orIds = [...new Set(batch.map(t => t.property_id).filter((p: unknown) => p != null).map(String))]
    const { data: props } = orIds.length ? await db.from("properties").select("id, ownerrez_id, is_hidden").in("ownerrez_id", orIds) : { data: [] }
    const propOf = new Map<string, any>((props ?? []).map((p: any) => [String(p.ownerrez_id), p]))

    // Daily AI cap (America/Chicago day)
    const today = todayLocal(now())
    let callsToday = state.ai_calls_date === today ? Number(state.ai_calls_today ?? 0) : 0
    const cap = Number(state.ai_daily_cap ?? 50)

    const advance = (t: any) => db.from("guest_feedback_thread_state").upsert({
      thread_id: Number(t.id), last_message_id: t.last_message_id == null ? null : Number(t.last_message_id),
      last_message_date_utc: t.last_message_date_utc ?? null, updated_at: now().toISOString(),
    }, { onConflict: "thread_id" })

    // 4. Per thread
    threadLoop:
    for (const t of batch) {
      const prop = t.property_id == null ? null : propOf.get(String(t.property_id))
      if (!prop || prop.is_hidden) { r.threadsNoProperty++; await advance(t); continue }
      r.threadsScanned++
      try {
        // All pages of the thread (OwnerRez pages messages; long threads have more than one page)
        const body = await or.get(`/v2/messages?threadId=${encodeURIComponent(String(t.id))}&limit=100`)
        const names = guestNames(body)
        const all = [...itemsOf(body)]
        let nextMsgs: string | null = typeof body?.next_page_url === "string" && body.next_page_url ? body.next_page_url : null
        for (let page = 1; nextMsgs && page < MAX_MESSAGE_PAGES; page++) {
          const more = await or.get(nextMsgs)
          all.push(...itemsOf(more))
          nextMsgs = typeof more?.next_page_url === "string" && more.next_page_url ? more.next_page_url : null
        }
        const s = seen.get(Number(t.id))
        const lastId = s?.last_message_id == null ? null : Number(s.last_message_id)
        const lastAt = ms(s?.last_message_date_utc)
        const candidates = all
          .filter(m => m?.id != null && isGuest(m) && m.is_draft !== true && typeof m.body === "string")
          .filter(m => ms(m.date_utc) >= cutoff)
          .filter(m => lastId == null || Number(m.id) > lastId || (Number.isFinite(lastAt) && ms(m.date_utc) > lastAt))
          .sort((a, b) => ms(a.date_utc) - ms(b.date_utc))
          .slice(-MAX_MESSAGES_PER_THREAD)

        for (const m of candidates) {
          r.messagesConsidered++
          const text = redact(m.body, names)
          if (text.replace(/\[(?:email|phone|name|address|link|number)\]/g, "").replace(/\s+/g, " ").trim().length < MIN_TEXT_CHARS) { r.messagesTooShort++; continue }
          if (callsToday >= cap) { r.capReached = true; break threadLoop }       // this thread is not advanced
          callsToday++; r.aiCalls++
          await db.from("guest_feedback_scan_state").update({ ai_calls_date: today, ai_calls_today: callsToday, updated_at: now().toISOString() }).eq("id", true)
          const finding: Finding | null = await classify(text, names, { apiKey: aiKey, fetch: deps.anthropicFetch })
          if (finding === null) { r.findingsDropped++; continue }
          if (!finding.found) continue
          const { data: ins, error } = await db.from("guest_feedback_proposals").upsert({
            property_id: prop.id, category: finding.category, note: finding.note,
            source_thread_id: Number(t.id), source_message_id: Number(m.id), message_date: m.date_utc,
          }, { onConflict: "source_message_id", ignoreDuplicates: true }).select("id")
          if (error) { r.findingsDropped++; continue }                          // e.g. the note check refused it
          if (Array.isArray(ins) && ins.length === 0) r.duplicates++; else r.proposals++
        }
        await advance(t)
      } catch (e) {
        r.threadsFailed++
        if (e instanceof OwnerRezRateLimited) break                            // stop; the next run picks up
      }
    }
    await finish("success")
    return r
  } catch (e) {
    // Listing failed (OwnerRez down, rate limited, ...): log the path and status only; no thread state advances.
    const msg = e instanceof Error ? e.message.slice(0, 200) : "unknown error"
    await finish("error", msg)
    return { ...r, error: msg }
  }
}
