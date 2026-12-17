// Run: npx tsx scripts/check-guest-feedback-review.tsx
//
// Offline check of the guest feedback review. No network; the database is a fake.
//   1. lib/guest-feedback/similar.ts: which notes count as "similar" (the grouping thresholds)
//   2. lib/guest-feedback/review.ts:
//      - the panel: groups (similar notes together, "similar to an earlier reviewed item"), hidden properties left out,
//        the AI key only as "saved or not", look-back, threads waiting
//      - Approve / Already handled / Dismiss on a whole group: reviewed_at set, ONE issue (open, or resolved with
//        resolved_at and the optional note), never twice, refused for a hidden property, rolled back if the issue
//        cannot be created; the handled note: up to 200 characters, no email address or phone number
//      - Undo: back to review; the issue is deleted only if unedited, otherwise nothing changes
//      - the kill switch and the limits (look-back 1-365, daily cap 0-1000)
//   3. app/actions/guest-feedback.ts: every action checks for an admin first
//   4. the Settings components in a browser-like DOM (jsdom)

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { FakeSupabase } from "./lib/fake-supabase"
import { similarNotes, findGroupRoot, contentWords } from "../lib/guest-feedback/similar"
import { loadGuestFeedbackPanel, reviewGroup, undoReview, setScanEnabled, setScanLimits, checkHandledNote } from "../lib/guest-feedback/review"

const ROOT = join(__dirname, "..")
const JSDOM_VERSION = "25.0.1"
const AIKEY = "sk-ant-TESTKEY-must-not-leak"
const TOKEN = "oauth_TOKEN_must_not_leak"
const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
const check = (area: string, name: string, expected: unknown, actual: unknown) =>
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
const err = (r: any) => ("error" in r ? r.error : "ok")

const NOW = new Date("2026-12-17T18:00:00Z")
const LATER = new Date("2026-12-17T19:00:00Z")

// ── 1. Similar notes ────────────────────────────────────────────────────────
function similar() {
  check("similar", "faucet drips ~ faucet is leaking (2 of 3 words)", true, similarNotes("Kitchen faucet drips constantly.", "The kitchen faucet is leaking."))
  check("similar", "wifi drops in bedroom !~ bedroom TV remote missing (1 shared)", false, similarNotes("Wifi drops in the bedroom.", "Bedroom TV remote is missing."))
  check("similar", "same words, different order", true, similarNotes("Hot tub cover is torn.", "Torn cover on the hot tub."))
  check("similar", "one shared word is never enough", false, similarNotes("Add a coffee grinder.", "Coffee maker is broken."))
  check("similar", "2 shared but under 60% of the shorter note", false, similarNotes("Kitchen sink faucet handle loose and wobbly", "Kitchen faucet replaced, shower drain slow, towels thin"))
  check("similar", "endings trimmed: drips/drip, towels/towel", "drip,towel", [...contentWords("drips towels")].join(","))
  check("similar", "empty or stop-words only: never similar", false, similarNotes("It is the.", "It is the."))
  const existing = [
    { id: "a", note: "Kitchen faucet drips.", message_date: "2026-10-01T00:00:00Z", duplicate_of: null },
    { id: "b", note: "Kitchen faucet keeps dripping.", message_date: "2026-11-01T00:00:00Z", duplicate_of: "a" },
    { id: "c", note: "Wifi is slow.", message_date: "2026-09-01T00:00:00Z", duplicate_of: null },
  ]
  check("similar", "group root: the earliest similar one, flattened", "a a null", `${findGroupRoot("Faucet in the kitchen drips", existing)} ${findGroupRoot("Kitchen faucet dripping again", existing.slice(1))} ${findGroupRoot("Bathroom fan loud", existing)}`)
}

// ── Fixtures ────────────────────────────────────────────────────────────────
function world() {
  const db = new FakeSupabase()
  db.add("properties", { id: "p1", external_name: "Oneida Upper", internal_name: "1509 Oneida (Upper)", is_hidden: false })
  db.add("properties", { id: "p2", external_name: "Jefferson", internal_name: null, is_hidden: false })
  db.add("properties", { id: "p3", external_name: "Hidden place", internal_name: null, is_hidden: true })
  db.add("app_settings", { key: "anthropic_api_key", value: JSON.stringify(AIKEY) })
  db.add("app_settings", { key: "ownerrez_oauth_token", value: TOKEN })
  db.add("guest_feedback_scan_state", { id: true, enabled: false, ai_calls_today: 7, ai_calls_date: "2026-12-17", ai_daily_cap: 50, lookback_days: 240, last_run_at: "2026-12-17T17:50:00Z", last_success_at: "2026-12-17T17:50:00Z" })
  db.add("sync_log", { sync_type: "guest_feedback", status: "success", started_at: "2026-12-17T17:50:00Z", records_synced: 2, records_failed: 0, error_message: null, created_at: "2026-12-17T17:50:00Z", metadata: { threadsWaiting: 37 } })
  db.add("sync_log", { sync_type: "full", status: "error", started_at: "2026-12-17T17:55:00Z", records_synced: 0, records_failed: 0, error_message: "other sync", created_at: "2026-12-17T17:55:00Z" })
  const prop = (id: string, property_id: string, category: string, note: string, message_date: string, extra: Record<string, unknown> = {}) =>
    db.add("guest_feedback_proposals", { id, property_id, category, note, source_thread_id: 9000 + Number(id.replace(/\D/g, "")), source_message_id: Number(id.replace(/\D/g, "")), message_date,
      status: "new", reviewed_at: null, handled: false, duplicate_of: null, maintenance_issue_id: null, created_at: message_date, ...extra })
  // A group of 3 for p1: g1 (root) + g5 + g6 similar
  prop("g1", "p1", "maintenance", "Kitchen faucet drips.", "2026-06-12T10:00:00Z")
  prop("g5", "p1", "maintenance", "Kitchen faucet keeps dripping.", "2026-09-01T10:00:00Z", { duplicate_of: "g1" })
  prop("g6", "p1", "maintenance", "The kitchen faucet is leaking.", "2026-12-10T10:00:00Z", { duplicate_of: "g1" })
  prop("g2", "p2", "upgrade", "Add a coffee grinder in the kitchen.", "2026-12-16T08:00:00Z")
  prop("g3", "p3", "maintenance", "Hot tub cover torn.", "2026-12-15T08:00:00Z")
  // Reviewed earlier: dismissed g4; a new g7 similar to it shows "similar to an item dismissed"
  prop("g4", "p1", "other", "Welcome basket was missing.", "2026-12-01T08:00:00Z", { status: "dismissed", reviewed_at: "2026-12-02T08:00:00Z" })
  prop("g7", "p1", "other", "Welcome basket missing again.", "2026-12-14T08:00:00Z", { duplicate_of: "g4" })
  return db
}

async function review() {
  const db = world()
  const panel = await loadGuestFeedbackPanel(db)
  check("panel", "available, switch OFF, key and token saved, look-back 240, 37 threads waiting", "true false true true 240 37",
    `${panel.available} ${panel.enabled} ${panel.aiKeySet} ${panel.oauthTokenSet} ${panel.lookbackDays} ${panel.lastRun?.threadsWaiting}`)
  check("panel", "to review: 3 groups (keys), latest first, hidden property left out", "g2 g4 g1", panel.toReview.map(g => g.key).join(" "))
  const g1 = panel.toReview.find(g => g.key === "g1")!
  check("panel", "the faucet group: 3 members, the earliest note, first and latest date", "3 g1,g5,g6 Kitchen faucet drips. 2026-06-12 2026-12-10",
    `${g1.count} ${g1.ids.join(",")} ${g1.note} ${g1.first_date.slice(0, 10)} ${g1.latest_date.slice(0, 10)}`)
  const g7 = panel.toReview.find(g => g.key === "g4")
  check("panel", "a new note similar to a dismissed one: its own row, labelled", "g7 dismissed", `${panel.toReview.find(g => g.ids.includes("g7"))?.ids.join(",")} ${panel.toReview.find(g => g.ids.includes("g7"))?.similar_to?.status}`)
  check("panel", "(its group key is the dismissed root)", "g4", g7?.key ?? panel.toReview.find(g => g.ids.includes("g7"))?.key)
  check("panel", "reviewed: the dismissed one", "g4 dismissed", panel.reviewed.map(g => `${g.key} ${g.status}`).join("|"))
  check("panel", "the key and the token are not in what goes to the browser", false, JSON.stringify(panel).includes(AIKEY) || JSON.stringify(panel).includes(TOKEN))
  const before = await loadGuestFeedbackPanel(new FakeSupabase())
  check("panel", "before the migrations: not available, look-back 30, no crash", "false 30 0", `${before.available} ${before.lookbackDays} ${before.toReview.length}`)

  // Approve a group of 3
  const r = await reviewGroup(db, "g1", "approve", "admin-1", {}, NOW)
  const issues = db.rows("maintenance_issues")
  const members = db.rows("guest_feedback_proposals").filter(p => ["g1", "g5", "g6"].includes(p.id))
  check("approve", "group of 3: ok, ONE issue", "ok 3 1", `${err(r)} ${"ok" in r ? r.count : 0} ${issues.length}`)
  check("approve", "all 3 approved, same reviewed_at, linked to the issue", true, members.every(p => p.status === "approved" && p.reviewed_at === NOW.toISOString() && p.maintenance_issue_id === issues[0].id && p.handled === false))
  const i = issues[0]
  check("approve", "issue: property, earliest note as title, open, medium, category, reporter", "p1|Kitchen faucet drips.|open|medium|Guest feedback|Guest feedback scan|admin-1|none",
    [i.property_id, i.title, i.status, i.priority, i.category, i.reporter_name, i.reported_by, i.resolved_at ?? "none"].join("|"))
  check("approve", "issue description: count, dates and OwnerRez threads only", "Mentioned in 3 guest messages, 2026-06-12 to 2026-12-10 (OwnerRez threads 9001, 9005, 9006). Note written by the AI scan; approved by an admin.", i.description)
  check("approve", "a second approve: refused, still one issue", "Already reviewed or not found 1", `${err(await reviewGroup(db, "g1", "approve", "admin-1", {}, NOW))} ${db.rows("maintenance_issues").length}`)
  const up = await reviewGroup(db, "g2", "approve", "admin-1", {}, NOW)
  check("approve", "an upgrade idea: low priority, its own category, single-message description", "ok low Guest feedback: upgrade idea true",
    `${err(up)} ${db.rows("maintenance_issues")[1]?.priority} ${db.rows("maintenance_issues")[1]?.category} ${/^From a guest message on 2026-12-16 \(OwnerRez thread 9002\)\./.test(db.rows("maintenance_issues")[1]?.description)}`)
  check("approve", "hidden property: refused, nothing created, still new", "The property is hidden; unhide it first 2 new",
    `${err(await reviewGroup(db, "g3", "approve", "admin-1", {}, NOW))} ${db.rows("maintenance_issues").length} ${db.rows("guest_feedback_proposals").find(p => p.id === "g3")!.status}`)
  check("approve", "unknown key refused", "Already reviewed or not found", err(await reviewGroup(db, "nope", "approve", "admin-1", {}, NOW)))
  const dbF = world()
  dbF.beforeInsert = t => (t === "maintenance_issues" ? { code: "23514", message: "check violation" } : null)
  const failed = await reviewGroup(dbF, "g1", "handled", "admin-1", { note: "Fixed" }, NOW)
  check("approve", "issue insert fails: error; the whole group back to new, no reviewed_at, not handled", "Could not create the maintenance issue true",
    `${err(failed)} ${dbF.rows("guest_feedback_proposals").filter(p => ["g1", "g5", "g6"].includes(p.id)).every(p => p.status === "new" && p.reviewed_at === null && p.handled === false)}`)

  // Already handled
  const dbH = world()
  const h = await reviewGroup(dbH, "g1", "handled", "admin-1", { note: "  Plumber replaced the cartridge   in November. " }, NOW)
  const hi = dbH.rows("maintenance_issues")[0]
  check("handled", "group of 3: ok, ONE issue created as resolved, resolved_at = now, note kept", `ok resolved ${NOW.toISOString()} Plumber replaced the cartridge in November.`,
    `${err(h)} ${hi?.status} ${hi?.resolved_at} ${hi?.notes}`)
  check("handled", "all 3: approved + handled, reviewed_at, linked", true, dbH.rows("guest_feedback_proposals").filter(p => ["g1", "g5", "g6"].includes(p.id)).every(p => p.status === "approved" && p.handled === true && p.reviewed_at === NOW.toISOString() && p.maintenance_issue_id === hi.id))
  check("handled", "description says marked as already handled", true, /marked as already handled by an admin\.$/.test(hi?.description))
  check("handled", "no note: fine, notes empty", "ok null", `${err(await reviewGroup(dbH, "g2", "handled", "admin-1", {}, NOW))} ${dbH.rows("maintenance_issues")[1]?.notes}`)
  const before3 = dbH.rows("maintenance_issues").length
  check("handled", "note with an email / a phone number / over 200 characters: refused, nothing changed",
    "The note looks like it contains an email address or phone number|The note looks like it contains an email address or phone number|The note is longer than 200 characters|new",
    [err(await reviewGroup(dbH, "g7", "handled", "admin-1", { note: "Told jane@example.com" }, NOW)), err(await reviewGroup(dbH, "g7", "handled", "admin-1", { note: "Called 920-555-0100" }, NOW)),
     err(await reviewGroup(dbH, "g7", "handled", "admin-1", { note: "x".repeat(201) }, NOW)), dbH.rows("guest_feedback_proposals").find(p => p.id === "g7")!.status].join("|"))
  check("handled", "(no issue created by the refused ones)", before3, dbH.rows("maintenance_issues").length)
  check("handled", "the note check: 200 characters exactly is fine; spaces trimmed; empty is none", "200 null", `${(checkHandledNote("y".repeat(200)) as any).note?.length} ${(checkHandledNote("   ") as any).note}`)
  const hp = await loadGuestFeedbackPanel(dbH)
  check("handled", "reviewed list: the group shows handled, 3 members", "true 3", `${hp.reviewed.find(g => g.key === "g1")?.handled} ${hp.reviewed.find(g => g.key === "g1")?.count}`)

  // Dismiss
  const dbD = world()
  const d = await reviewGroup(dbD, "g1", "dismiss", "admin-1", {}, NOW)
  check("dismiss", "whole group dismissed with reviewed_at, no issue", "ok true 0", `${err(d)} ${dbD.rows("guest_feedback_proposals").filter(p => ["g1", "g5", "g6"].includes(p.id)).every(p => p.status === "dismissed" && p.reviewed_at === NOW.toISOString())} ${dbD.rows("maintenance_issues").length}`)
  check("dismiss", "a second dismiss is refused", "Already reviewed or not found", err(await reviewGroup(dbD, "g1", "dismiss", "admin-1", {}, NOW)))
  // A new member arriving after the review is its own group (labelled), not silently reviewed
  dbD.add("guest_feedback_proposals", { id: "g8", property_id: "p1", category: "maintenance", note: "Faucet in kitchen still drips.", source_thread_id: 9008, source_message_id: 8, message_date: "2026-12-17T10:00:00Z", status: "new", reviewed_at: null, handled: false, duplicate_of: "g1", maintenance_issue_id: null })
  const dp = await loadGuestFeedbackPanel(dbD)
  check("dismiss", "a later similar note: listed again, 'similar to an item dismissed'", "g8 dismissed", `${dp.toReview.find(g => g.key === "g1")?.ids.join(",")} ${dp.toReview.find(g => g.key === "g1")?.similar_to?.status}`)

  // Undo
  const dbU = world()
  await reviewGroup(dbU, "g1", "approve", "admin-1", {}, NOW)
  const ids = ["g1", "g5", "g6"]
  const u = await undoReview(dbU, ids)
  check("undo", "approve then undo: unedited issue deleted, group back to new", "ok 0 true", `${err(u)} ${dbU.rows("maintenance_issues").length} ${dbU.rows("guest_feedback_proposals").filter(p => ids.includes(p.id)).every(p => p.status === "new" && p.reviewed_at === null && p.maintenance_issue_id === null && p.handled === false)}`)
  await reviewGroup(dbU, "g1", "handled", "admin-1", { note: "Fixed" }, NOW)
  const ed = dbU.rows("maintenance_issues")[0]
  ed.notes = "Edited by Tim"; ed.updated_at = LATER.toISOString()          // what the updated_at trigger does on any edit
  const u2 = await undoReview(dbU, ids)
  check("undo", "edited issue: refused, issue kept, group still handled", "The maintenance issue was edited since; it was left as is and the review was not undone 1 true",
    `${err(u2)} ${dbU.rows("maintenance_issues").length} ${dbU.rows("guest_feedback_proposals").filter(p => ids.includes(p.id)).every(p => p.status === "approved" && p.handled)}`)
  // Edited between the read and the delete: the conditional delete removes nothing
  const dbR = world()
  await reviewGroup(dbR, "g2", "approve", "admin-1", {}, NOW)
  const race = dbR.rows("maintenance_issues")[0]
  const realFrom = dbR.from.bind(dbR)
  ;(dbR as any).from = (t: string) => { const q = realFrom(t); if (t === "maintenance_issues") { const del = q.delete; q.delete = () => { race.updated_at = LATER.toISOString(); return del() } } return q }
  check("undo", "edited at the same moment: nothing deleted, nothing undone", "The maintenance issue was edited since; it was left as is and the review was not undone 1 approved",
    `${err(await undoReview(dbR, ["g2"]))} ${dbR.rows("maintenance_issues").length} ${dbR.rows("guest_feedback_proposals").find(p => p.id === "g2")!.status}`)
  const dbX = world()
  check("undo", "dismissed: back to new", "ok new null", `${err(await undoReview(dbX, ["g4"]))} ${dbX.rows("guest_feedback_proposals").find(p => p.id === "g4")!.status} ${dbX.rows("guest_feedback_proposals").find(p => p.id === "g4")!.reviewed_at}`)
  check("undo", "not reviewed: refused", "Not reviewed (nothing to undo)", err(await undoReview(dbX, ["g2"])))
  const dbY = world()
  await reviewGroup(dbY, "g1", "dismiss", "admin-1", {}, NOW); await reviewGroup(dbY, "g2", "dismiss", "admin-1", {}, LATER)
  check("undo", "ids not reviewed together: refused", "These were not reviewed together", err(await undoReview(dbY, ["g1", "g2"])))
  const dbZ = world()
  dbZ.rows("guest_feedback_proposals").find(p => p.id === "g2")!.status = "approved"
  dbZ.rows("guest_feedback_proposals").find(p => p.id === "g2")!.reviewed_at = "2026-12-16T20:00:00Z"
  check("undo", "approved before Undo existed (no linked issue): refused, unchanged", "No linked maintenance issue (approved before Undo existed, or the issue was deleted); nothing changed approved",
    `${err(await undoReview(dbZ, ["g2"]))} ${dbZ.rows("guest_feedback_proposals").find(p => p.id === "g2")!.status}`)
  check("undo", "unknown id refused", "Not found", err(await undoReview(dbZ, ["nope"])))

  check("review", "everywhere: reviewed rows have reviewed_at, new rows none; handled only when approved (the table's checks)", true,
    [db, dbF, dbH, dbD, dbU, dbR, dbX, dbY, dbZ].every(x => x.rows("guest_feedback_proposals").every(p => (p.status === "new") === (p.reviewed_at == null) && (!p.handled || p.status === "approved"))))

  // Switch and limits
  const s = world()
  check("switch", "on, then off", "true true false", `${"ok" in await setScanEnabled(s, true, NOW)} ${s.rows("guest_feedback_scan_state")[0].enabled} ${("ok" in await setScanEnabled(s, false, NOW)) && s.rows("guest_feedback_scan_state")[0].enabled}`)
  check("limits", "save 240 days and 1000 calls", "ok 240 1000", `${err(await setScanLimits(s, { lookbackDays: 240, dailyCap: 1000 }, NOW))} ${s.rows("guest_feedback_scan_state")[0].lookback_days} ${s.rows("guest_feedback_scan_state")[0].ai_daily_cap}`)
  // refused: 0 days, 366 days, 1.5 days, cap 1001, cap -1
  const refusals = await Promise.all([[0, 50], [366, 50], [1.5, 50], [30, 1001], [30, -1]].map(([lb, cap]) => setScanLimits(s, { lookbackDays: lb, dailyCap: cap }, NOW)))
  check("limits", "(each of those returned an error)", "5", refusals.filter(r => "error" in r).length)
  check("limits", "(and changed nothing)", "240 1000", `${s.rows("guest_feedback_scan_state")[0].lookback_days} ${s.rows("guest_feedback_scan_state")[0].ai_daily_cap}`)
  check("limits", "before the migration: a clear error", true, "error" in await setScanLimits(new FakeSupabase(), { lookbackDays: 30, dailyCap: 50 }, NOW))

  const all = JSON.stringify([db, dbH, dbU].map(x => x.rows("maintenance_issues")))
  check("privacy", "issues hold the note, ids and dates only (no key, token)", false, all.includes(AIKEY) || all.includes(TOKEN))
}

function actions() {
  const src = readFileSync(join(ROOT, "app/actions/guest-feedback.ts"), "utf8")
  const all = [...src.matchAll(/export async function (\w+)/g)].map(m => m[1])
  const guarded = src.split("export async function ").slice(1)
    .filter(b => /^\w+\([^)]*\)[^\n]*\{\s*try \{\s*(?:const user = )?await requireAdmin\(\)/.test(b)).map(b => b.match(/^\w+/)![0])
  check("actions", "every action checks for an admin first", all.join(","), guarded.join(","))
  check("actions", "6 actions: switch, limits, scan now, review, undo", "setGuestFeedbackScanEnabled,setGuestFeedbackLimits,scanGuestFeedbackNow,reviewGuestFeedback,undoGuestFeedback", all.join(","))
  const page = readFileSync(join(ROOT, "app/(dashboard)/settings/page.tsx"), "utf8")
  check("actions", "the settings page passes the panel (booleans for secrets), not app_settings values", true, /guestFeedback=\{await loadGuestFeedbackPanel\(admin\)\}/.test(page) && !/anthropic_api_key\s*:/.test(page))
}

async function ui() {
  const dir = join(tmpdir(), `fcch-jsdom-${JSDOM_VERSION}`)
  if (!existsSync(join(dir, "node_modules/jsdom/package.json"))) { mkdirSync(dir, { recursive: true }); execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" jsdom@${JSDOM_VERSION}`, { stdio: "inherit" }) }
  const { JSDOM } = createRequire(join(dir, "node_modules", "_.js"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true })
  const g: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(g)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  const calls: string[] = []
  let reviewReply: { ok?: boolean; error?: string } = { ok: true }
  let undoReply: { ok?: boolean; error?: string } = { ok: true }
  const req = createRequire(join(ROOT, "package.json"))
  const mock = (file: string, exports: Record<string, unknown>) => { const p = req.resolve(join(ROOT, file)); req.cache[p] = { id: p, filename: p, loaded: true, exports } as any }
  mock("app/actions/settings.ts", { saveSettings: async (e: Record<string, string>) => { calls.push(`save ${Object.keys(e).join(",")}`); return { ok: true } } })
  mock("app/actions/guest-feedback.ts", {
    setGuestFeedbackScanEnabled: async (on: boolean) => { calls.push(`switch ${on}`); return { ok: true } },
    setGuestFeedbackLimits: async (lb: number, cap: number) => { calls.push(`limits ${lb} ${cap}`); return { ok: true } },
    scanGuestFeedbackNow: async () => { calls.push("scan"); return { ok: true, message: "3 conversations checked" } },
    reviewGuestFeedback: async (key: string, action: string, note?: string) => { calls.push(`${action} ${key}${note !== undefined ? ` "${note}"` : ""}`); return reviewReply },
    undoGuestFeedback: async (ids: string[]) => { calls.push(`undo ${ids.join(",")}`); return undoReply },
  })
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { GuestFeedbackCard, GuestFeedbackTab } = await import("../components/settings/guest-feedback")
  const panel = await loadGuestFeedbackPanel(world())
  const $ = (s: string, el: ParentNode = document) => el.querySelector(s) as HTMLElement | null
  const $$ = (s: string, el: ParentNode = document) => [...el.querySelectorAll(s)] as HTMLElement[]
  const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
  const click = (el: Element | null) => React.act(async () => { (el as HTMLElement).click() })
  const setVal = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!
  const type = (el: HTMLInputElement, v: string) => React.act(async () => { setVal.call(el, v); el.dispatchEvent(new dom.window.Event("input", { bubbles: true })) })
  const errors: string[] = []
  const realError = console.error; console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")) }
  const host = document.createElement("div"); document.body.appendChild(host)
  const root = createRoot(host)

  // The card
  await React.act(async () => { root.render(React.createElement(GuestFeedbackCard, { panel })) })
  const input = $("[data-testid=anthropic-key-input]") as HTMLInputElement
  check("ui", "key box: password, empty, says a key is saved", "password '' true", `${input.type} '${input.value}' ${/Saved\. Paste a new key/.test(input.placeholder)}`)
  check("ui", "the key and token are nowhere in the page", false, document.body.innerHTML.includes(AIKEY) || document.body.innerHTML.includes(TOKEN))
  check("ui", "switch shows OFF; Scan now disabled while off", "false true", `${$("[data-testid=guest-feedback-switch]")!.getAttribute("aria-checked")} ${($("[data-testid=guest-feedback-scan-now]") as HTMLButtonElement).disabled}`)
  check("ui", "look-back and limit fields show the saved values", "240 50", `${($("[data-testid=guest-feedback-lookback]") as HTMLInputElement).value} ${($("[data-testid=guest-feedback-cap]") as HTMLInputElement).value}`)
  check("ui", "threads waiting line", "Threads waiting: 37 (picked up by the next runs)", text($("[data-testid=guest-feedback-waiting]")))
  await type($("[data-testid=guest-feedback-lookback]") as HTMLInputElement, "30")
  await type($("[data-testid=guest-feedback-cap]") as HTMLInputElement, "50")
  await click($("[data-testid=guest-feedback-limits-save]"))
  check("ui", "Save limits sends both numbers", "limits 30 50", calls.join(","))
  calls.length = 0
  await type(input, "  sk-ant-NEW  ")
  await click($("[data-testid=anthropic-key-save]"))
  check("ui", "save a key: saveSettings(anthropic_api_key), box cleared", "save anthropic_api_key ''", `${calls.join(",")} '${input.value}'`)
  const p0 = { ...panel, lastRun: { ...panel.lastRun!, threadsWaiting: 0 } }
  await React.act(async () => { root.render(React.createElement(GuestFeedbackCard, { panel: p0, key: "b" } as any)) })
  check("ui", "no threads waiting: says caught up", "Threads waiting: none (all caught up)", text($("[data-testid=guest-feedback-waiting]")))

  // The list
  calls.length = 0
  await React.act(async () => { root.render(React.createElement(GuestFeedbackTab, { panel })) })
  const item = (key: string) => $$("[data-testid=guest-feedback-item]").find(el => el.getAttribute("data-key") === key && $("[data-testid=guest-feedback-approve]", el))!
  check("ui", "3 groups to review", "To review (3)", text($("[data-testid=guest-feedback-open-title]")))
  check("ui", "grouped row: earliest note, 'mentioned 3 times, latest Dec 10, 2026'", "Kitchen faucet drips.|mentioned 3 times, latest Dec 10, 2026",
    `${text($("[data-testid=guest-feedback-note]", item("g1")))}|${text($("[data-testid=guest-feedback-when]", item("g1")))}`)
  check("ui", "a single row: 'message <date>'", "message Dec 16, 2026", text($("[data-testid=guest-feedback-when]", item("g2"))))
  check("ui", "similar to an earlier dismissed item: labelled", "Similar to an item dismissed on Dec 2, 2026", text($("[data-testid=guest-feedback-similar]", item("g4"))))
  check("ui", "reviewed list: 'Dismissed <date>' with Undo", "Dismissed Dec 2, 2026 1", `${text($("[data-testid=guest-feedback-reviewed] [data-testid=guest-feedback-reviewed-label]"))} ${$$("[data-testid=guest-feedback-reviewed] [data-testid=guest-feedback-undo]").length}`)

  // Already handled with a note on the grouped row
  await click($("[data-testid=guest-feedback-handled]", item("g1")))
  const noteBox = $("[data-testid=guest-feedback-handled-note]", item("g1")) as HTMLInputElement
  check("ui", "Already handled opens a note box limited to 200 characters", "200", noteBox?.maxLength)
  await type(noteBox, "Cartridge replaced")
  await click($("[data-testid=guest-feedback-handled-confirm]", item("g1")))
  check("ui", "handled: called with the group key and the note", 'handled g1 "Cartridge replaced"', calls.join(","))
  check("ui", "the group moves to reviewed as 'Handled <date>'", true, $$("[data-testid=guest-feedback-reviewed] [data-testid=guest-feedback-reviewed-label]").some(el => /^Handled [A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(text(el))))
  check("ui", "to review now 2", "To review (2)", text($("[data-testid=guest-feedback-open-title]")))
  // Approve, Dismiss
  calls.length = 0
  await click($("[data-testid=guest-feedback-approve]", item("g2")))
  await click($("[data-testid=guest-feedback-dismiss]", item("g4")))
  check("ui", "Approve and Dismiss call the action with the group key", "approve g2,dismiss g4", calls.join(","))
  check("ui", "labels: Approved ...: issue created", true, $$("[data-testid=guest-feedback-reviewed-label]").some(el => /^Approved .+: issue created$/.test(text(el))))
  // Undo: the handled group comes back; a refused undo shows the reason and stays
  calls.length = 0
  const handledRow = $$("[data-testid=guest-feedback-reviewed] [data-testid=guest-feedback-item]").find(el => /^Handled/.test(text($("[data-testid=guest-feedback-reviewed-label]", el))))!
  undoReply = { error: "The maintenance issue was edited since; it was left as is and the review was not undone" }
  await click($("[data-testid=guest-feedback-undo]", handledRow))
  check("ui", "Undo refused: reason shown, row stays reviewed", "undo g1,g5,g6 true true", `${calls.join(",")} ${/edited since/.test(text(handledRow))} ${/^Handled/.test(text($("[data-testid=guest-feedback-reviewed-label]", handledRow)))}`)
  undoReply = { ok: true }; calls.length = 0
  await click($("[data-testid=guest-feedback-undo]", handledRow))
  check("ui", "Undo works: the group is back to review with its buttons", "undo g1,g5,g6 true", `${calls.join(",")} ${!!item("g1")}`)
  // A refused review shows the reason and keeps the row
  reviewReply = { error: "The property is hidden; unhide it first" }; calls.length = 0
  await click($("[data-testid=guest-feedback-approve]", item("g1")))
  check("ui", "a refused Approve: reason shown, row stays", "true true", `${/property is hidden/.test(text(item("g1")))} ${!!item("g1")}`)

  await React.act(async () => root.unmount())
  console.error = realError
  check("ui", "no React errors", "", errors.join(" | ").slice(0, 300))
}

async function main() {
  similar()
  await review()
  actions()
  await ui()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? "" : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-guest-feedback-review: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e instanceof Error ? e.stack : e); process.exit(1) })
