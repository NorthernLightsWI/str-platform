// Run: npx tsx scripts/check-guest-feedback-review.tsx
//
// Offline check of the guest feedback review (stage 3). No network; the database is a fake.
//   1. lib/guest-feedback/review.ts: the panel (hidden properties left out, the AI key only as "saved or not"),
//      Approve (new -> approved with reviewed_at, exactly one open maintenance_issues row, never twice, refused for a
//      hidden property, rolled back if the issue cannot be created), Dismiss (new -> dismissed with reviewed_at),
//      the kill switch
//   2. app/actions/guest-feedback.ts: every action checks for an admin first
//   3. the Settings components in a browser-like DOM (jsdom): the key box is empty and write-only, the switch shows
//      OFF, Scan now is disabled while off, the list shows notes and Approve / Dismiss call the actions

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { FakeSupabase } from "./lib/fake-supabase"
import { loadGuestFeedbackPanel, approveProposal, dismissProposal, setScanEnabled } from "../lib/guest-feedback/review"

const ROOT = join(__dirname, "..")
const JSDOM_VERSION = "25.0.1"
const AIKEY = "sk-ant-TESTKEY-must-not-leak"
const TOKEN = "oauth_TOKEN_must_not_leak"
const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
const check = (area: string, name: string, expected: unknown, actual: unknown) =>
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })

const NOW = new Date("2026-12-16T18:00:00Z")
function world() {
  const db = new FakeSupabase()
  db.add("properties", { id: "p1", external_name: "Oneida Upper", internal_name: "1509 Oneida (Upper)", is_hidden: false })
  db.add("properties", { id: "p2", external_name: "Jefferson", internal_name: null, is_hidden: false })
  db.add("properties", { id: "p3", external_name: "Hidden place", internal_name: null, is_hidden: true })
  db.add("app_settings", { key: "anthropic_api_key", value: JSON.stringify(AIKEY) })
  db.add("app_settings", { key: "ownerrez_oauth_token", value: TOKEN })
  db.add("guest_feedback_scan_state", { id: true, enabled: false, ai_calls_today: 7, ai_calls_date: "2026-12-16", ai_daily_cap: 50, last_run_at: "2026-12-16T17:50:00Z", last_success_at: "2026-12-16T17:50:00Z" })
  db.add("sync_log", { sync_type: "guest_feedback", status: "success", started_at: "2026-12-16T17:50:00Z", records_synced: 2, records_failed: 0, error_message: null, created_at: "2026-12-16T17:50:00Z" })
  db.add("sync_log", { sync_type: "full", status: "error", started_at: "2026-12-16T17:55:00Z", records_synced: 0, records_failed: 0, error_message: "other sync", created_at: "2026-12-16T17:55:00Z" })
  const prop = (id: string, property_id: string, category: string, note: string, message_date: string, status = "new", reviewed_at: string | null = null) =>
    db.add("guest_feedback_proposals", { id, property_id, category, note, source_thread_id: 9001, source_message_id: Number(id.replace(/\D/g, "")), message_date, status, reviewed_at, created_at: message_date })
  prop("g1", "p1", "maintenance", "Kitchen faucet drips.", "2026-12-12T10:00:00Z")
  prop("g2", "p2", "upgrade", "Add a coffee grinder in the kitchen.", "2026-12-16T08:00:00Z")
  prop("g3", "p3", "maintenance", "Hot tub cover torn.", "2026-12-15T08:00:00Z")
  prop("g4", "p1", "other", "Guests liked the welcome basket.", "2026-12-01T08:00:00Z", "dismissed", "2026-12-02T08:00:00Z")
  return db
}

async function review() {
  const db = world()
  const panel = await loadGuestFeedbackPanel(db)
  check("panel", "available, switch OFF, key and token saved", "true false true true", `${panel.available} ${panel.enabled} ${panel.aiKeySet} ${panel.oauthTokenSet}`)
  check("panel", "AI calls today / cap; last run of the guest feedback scan only", "7 50 success 2", `${panel.aiCallsToday} ${panel.aiDailyCap} ${panel.lastRun?.status} ${panel.lastRun?.proposals}`)
  check("panel", "to review: newest message first, hidden property left out; then reviewed", "g2 g1 g4", panel.proposals.map(p => p.id).join(" "))
  check("panel", "property names", "Jefferson|1509 Oneida (Upper)", panel.proposals.slice(0, 2).map(p => p.property_name).join("|"))
  check("panel", "the key and the token are not in what goes to the browser", false, JSON.stringify(panel).includes(AIKEY) || JSON.stringify(panel).includes(TOKEN))
  const before = await loadGuestFeedbackPanel(new FakeSupabase())
  check("panel", "before the migration: not available, no crash", "false 0", `${before.available} ${before.proposals.length}`)
  db.rows("guest_feedback_scan_state")[0].ai_calls_date = "2026-12-15"
  check("panel", "yesterday's AI count shows as 0 today", 0, (await loadGuestFeedbackPanel(db)).aiCallsToday)

  // Approve
  const r = await approveProposal(db, "g1", "admin-1", NOW)
  const issues = db.rows("maintenance_issues")
  const g1 = db.rows("guest_feedback_proposals").find(p => p.id === "g1")!
  check("approve", "ok, one issue", "true 1", `${"ok" in r} ${issues.length}`)
  check("approve", "proposal approved with reviewed_at", `approved ${NOW.toISOString()}`, `${g1.status} ${g1.reviewed_at}`)
  const i = issues[0]
  check("approve", "issue: property, title = the note, open, medium, category, reporter", "p1|Kitchen faucet drips.|open|medium|Guest feedback|Guest feedback scan|admin-1",
    [i.property_id, i.title, i.status, i.priority, i.category, i.reporter_name, i.reported_by].join("|"))
  check("approve", "issue description: date and OwnerRez thread id only", "From a guest message on 2026-12-12 (OwnerRez thread 9001). Note written by the AI scan and approved by an admin.", i.description)
  check("approve", "returns the issue id", i.id, "ok" in r ? r.issueId : "")
  const again = await approveProposal(db, "g1", "admin-1", NOW)
  check("approve", "a second approve: refused, still one issue", "Already reviewed 1", `${"error" in again ? again.error : "ok"} ${db.rows("maintenance_issues").length}`)
  const up = await approveProposal(db, "g2", "admin-1", NOW)
  check("approve", "an upgrade idea: low priority, its own category", "true low Guest feedback: upgrade idea", `${"ok" in up} ${db.rows("maintenance_issues")[1]?.priority} ${db.rows("maintenance_issues")[1]?.category}`)
  const hid = await approveProposal(db, "g3", "admin-1", NOW)
  check("approve", "hidden property: refused, nothing created, still new", "The property is hidden; unhide it first 2 new", `${"error" in hid ? hid.error : "ok"} ${db.rows("maintenance_issues").length} ${db.rows("guest_feedback_proposals").find(p => p.id === "g3")!.status}`)
  check("approve", "unknown id refused", "Proposal not found", (r => ("error" in r ? r.error : "ok"))(await approveProposal(db, "nope", "admin-1", NOW)))
  // The issue cannot be created: the proposal goes back to new
  const db2 = world()
  db2.beforeInsert = t => (t === "maintenance_issues" ? { code: "23514", message: "check violation" } : null)
  const failed = await approveProposal(db2, "g1", "admin-1", NOW)
  const g1b = db2.rows("guest_feedback_proposals").find(p => p.id === "g1")!
  check("approve", "issue insert fails: error, proposal back to new with no reviewed_at", "Could not create the maintenance issue new null", `${"error" in failed ? failed.error : "ok"} ${g1b.status} ${g1b.reviewed_at}`)

  // Dismiss
  const db3 = world()
  const d = await dismissProposal(db3, "g2", NOW)
  const g2 = db3.rows("guest_feedback_proposals").find(p => p.id === "g2")!
  check("dismiss", "dismissed with reviewed_at, no issue", `true dismissed ${NOW.toISOString()} 0`, `${"ok" in d} ${g2.status} ${g2.reviewed_at} ${db3.rows("maintenance_issues").length}`)
  check("dismiss", "a second dismiss is refused", "Already reviewed or not found", (r => ("error" in r ? r.error : "ok"))(await dismissProposal(db3, "g2", NOW)))
  await approveProposal(db3, "g1", "admin-1", NOW)
  check("dismiss", "an approved proposal cannot be dismissed", "Already reviewed or not found approved", `${(r => ("error" in r ? r.error : "ok"))(await dismissProposal(db3, "g1", NOW))} ${db3.rows("guest_feedback_proposals").find(p => p.id === "g1")!.status}`)
  check("review", "every reviewed proposal has reviewed_at; every new one has none (the table's check)", true,
    [db, db2, db3].every(x => x.rows("guest_feedback_proposals").every(p => (p.status === "new") === (p.reviewed_at == null))))

  // Kill switch
  const s = world()
  const on = await setScanEnabled(s, true, NOW)
  check("switch", "on, then off", "true true false", `${"ok" in on} ${s.rows("guest_feedback_scan_state")[0].enabled} ${("ok" in await setScanEnabled(s, false, NOW)) && s.rows("guest_feedback_scan_state")[0].enabled}`)
  check("switch", "before the migration: a clear error", true, "error" in await setScanEnabled(new FakeSupabase(), true, NOW))

  // Nothing personal reaches the issue
  const all = JSON.stringify(db.rows("maintenance_issues"))
  check("privacy", "issues hold the note, ids and dates only (no key, token)", false, all.includes(AIKEY) || all.includes(TOKEN))
}

function actions() {
  const src = readFileSync(join(ROOT, "app/actions/guest-feedback.ts"), "utf8")
  const fns = src.split("export async function ").slice(1)
    .filter(b => /^\w+\([^)]*\)[^\n]*\{\s*try \{\s*(?:const user = )?await requireAdmin\(\)/.test(b)).map(b => b.match(/^\w+/)![0])
  const all = [...src.matchAll(/export async function (\w+)/g)].map(m => m[1])
  check("actions", "every action checks for an admin first", all.join(","), fns.join(","))
  check("actions", "4 actions: switch, scan now, approve, dismiss", 4, all.length)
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
  const req = createRequire(join(ROOT, "package.json"))
  const mock = (file: string, exports: Record<string, unknown>) => { const p = req.resolve(join(ROOT, file)); req.cache[p] = { id: p, filename: p, loaded: true, exports } as any }
  mock("app/actions/settings.ts", { saveSettings: async (e: Record<string, string>) => { calls.push(`save ${Object.keys(e).join(",")}`); return { ok: true } } })
  mock("app/actions/guest-feedback.ts", {
    setGuestFeedbackScanEnabled: async (on: boolean) => { calls.push(`switch ${on}`); return { ok: true } },
    scanGuestFeedbackNow: async () => { calls.push("scan"); return { ok: true, message: "3 conversations checked" } },
    approveGuestFeedback: async (id: string) => { calls.push(`approve ${id}`); return { ok: true } },
    dismissGuestFeedback: async (id: string) => { calls.push(`dismiss ${id}`); return { ok: true } },
  })
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { GuestFeedbackCard, GuestFeedbackTab } = await import("../components/settings/guest-feedback")
  const panel = await loadGuestFeedbackPanel(world())
  const $ = (s: string) => document.querySelector(s) as HTMLElement | null
  const $$ = (s: string) => [...document.querySelectorAll(s)] as HTMLElement[]
  const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim()
  const click = (el: Element | null) => React.act(async () => { (el as HTMLElement).click() })
  const errors: string[] = []
  const realError = console.error; console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")) }
  const host = document.createElement("div"); document.body.appendChild(host)
  const root = createRoot(host)

  await React.act(async () => { root.render(React.createElement(GuestFeedbackCard, { panel })) })
  const input = $("[data-testid=anthropic-key-input]") as HTMLInputElement
  check("ui", "key box: password, empty, says a key is saved", "password '' true", `${input.type} '${input.value}' ${/Saved\. Paste a new key/.test(input.placeholder)}`)
  check("ui", "the key and token are nowhere in the page", false, document.body.innerHTML.includes(AIKEY) || document.body.innerHTML.includes(TOKEN))
  check("ui", "switch shows OFF; Scan now disabled while off", "false true true", `${$("[data-testid=guest-feedback-switch]")!.getAttribute("aria-checked")} ${/Scan is OFF/.test(text($("[data-testid=guest-feedback-switch]")))} ${($("[data-testid=guest-feedback-scan-now]") as HTMLButtonElement).disabled}`)
  check("ui", "status: AI calls 7 of 50, last run success", true, /AI calls today: 7 of 50/.test(text($("[data-testid=guest-feedback-status]"))) && /success, 2 proposals/.test(text($("[data-testid=guest-feedback-status]"))))
  await click($("[data-testid=anthropic-key-save]"))
  check("ui", "save with an empty box: nothing sent", "", calls.join(","))
  const setVal = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!
  await React.act(async () => { setVal.call(input, "  sk-ant-NEW  "); input.dispatchEvent(new dom.window.Event("input", { bubbles: true })) })
  await click($("[data-testid=anthropic-key-save]"))
  check("ui", "save a key: saveSettings(anthropic_api_key), box cleared", "save anthropic_api_key ''", `${calls.join(",")} '${input.value}'`)
  calls.length = 0
  await click($("[data-testid=guest-feedback-switch]"))
  check("ui", "the switch turns it on and Scan now becomes active", "switch true true false", `${calls.join(",")} ${$("[data-testid=guest-feedback-switch]")!.getAttribute("aria-checked")} ${($("[data-testid=guest-feedback-scan-now]") as HTMLButtonElement).disabled}`)
  await click($("[data-testid=guest-feedback-scan-now]"))
  check("ui", "Scan now runs and shows the counts", true, calls.includes("scan") && /3 conversations checked/.test(text(host)))

  calls.length = 0
  await React.act(async () => { root.render(React.createElement(GuestFeedbackTab, { panel })) })
  check("ui", "list: 2 to review with property, category and note", "To review (2)|Jefferson Upgrade idea|Kitchen faucet drips.", [text($("[data-testid=guest-feedback-tab] p")), (/Jefferson\s*Upgrade idea/.test(text($$("[data-testid=guest-feedback-item]")[0])) ? "Jefferson Upgrade idea" : text($$("[data-testid=guest-feedback-item]")[0])), $$("[data-testid=guest-feedback-item]")[1].querySelector("p.text-sm")?.textContent].join("|"))
  check("ui", "recently reviewed shows the dismissed one without buttons", "true 2", `${/Recently reviewed/.test(text(host)) && /Dismissed/.test(text(host))} ${$$("[data-testid=guest-feedback-approve]").length}`)
  await click($$("[data-testid=guest-feedback-approve]")[1])
  await click($$("[data-testid=guest-feedback-dismiss]")[0])
  check("ui", "Approve and Dismiss call the actions with the proposal id", "approve g1,dismiss g2", calls.join(","))
  check("ui", "after both: nothing left to review", "To review (0) 0", `${text($("[data-testid=guest-feedback-tab] p"))} ${$$("[data-testid=guest-feedback-approve]").length}`)
  await React.act(async () => root.unmount())
  console.error = realError
  check("ui", "no React errors", "", errors.join(" | ").slice(0, 300))
}

async function main() {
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
