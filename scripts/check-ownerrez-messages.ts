// Run: npx tsx scripts/check-ownerrez-messages.ts            (live, read-only)
//      npx tsx scripts/check-ownerrez-messages.ts --self-test (offline, fake data, no network)
//
// Read-only test that the OwnerRez OAuth token (read-only app) can read guest threads and messages.
//   1. GET /v2/threads              -> number of threads returned and their date range
//   2. GET /v2/messages?threadId=X  -> number of messages in ONE thread (the first one returned)
//   3. whether /v2/threads accepts limit=100 (count and the echoed limit only)
//   4. the distinct from_role values across the messages of every thread on the first page (values only; anything
//      that does not look like a role word is shown as "[unexpected value, not shown]"), with a count per value
//   (1 and 2 also print the field names of both responses (names and value types only) and whether new messages can be told apart
//      from old ones by a timestamp or an increasing id)
//
// Safety:
//   - The token is read from app_settings.ownerrez_oauth_token (admin-only, set in Settings > Integrations > OwnerRez)
//     with the service key from .env.local. It is never printed or logged; errors are scrubbed of it.
//   - GET only, to https://api.ownerrez.com only. First pages only (no paging): 3 requests plus one per thread on the
//     first page (about 20), a quarter second apart; stops at a rate limit.
//   - Prints no names, emails, phone numbers, message text, thread or message ids. Only counts, dates, field names
//     and from_role values.
//   - Stores nothing: no database writes, no files.

import { readFileSync } from "fs"
import { join } from "path"

const ORIGIN = "https://api.ownerrez.com"
const SETTING = "ownerrez_oauth_token"
const DATE_FIELD = /(date|utc|time|_at$|^at$|created|updated|sent|received)/i
const ID_FIELD = /^id$/i

export type Fetcher = (url: string, init: { method: "GET"; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>

// ── Shape only: field names and value types, never values ──────────────────
type Shape = Map<string, Set<string>>
function typeOf(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  if (typeof v === "string") return !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}/.test(v) ? "date-string" : "string"
  return typeof v
}
export function collectShape(items: unknown[], shape: Shape = new Map(), prefix = "", depth = 0): Shape {
  for (const it of items) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue
    for (const [k, v] of Object.entries(it as Record<string, unknown>)) {
      const name = prefix + k
      if (!shape.has(name)) shape.set(name, new Set())
      shape.get(name)!.add(typeOf(v))
      if (depth < 2 && v && typeof v === "object") {
        const inner = Array.isArray(v) ? v : [v]
        collectShape(inner, shape, `${name}${Array.isArray(v) ? "[]" : ""}.`, depth + 1)
      }
    }
  }
  return shape
}
const showShape = (s: Shape) => [...s.entries()].map(([k, t]) => `    ${k}: ${[...t].sort().join(" | ")}`).join("\n")

// ── Dates: the range per top-level date field ───────────────────────────────
function dateRanges(items: any[]): { field: string; n: number; min: string; max: string }[] {
  const fields = new Set<string>()
  for (const it of items) for (const [k, v] of Object.entries(it ?? {})) if (DATE_FIELD.test(k) && typeOf(v) === "date-string") fields.add(k)
  return [...fields].sort().map(field => {
    const ds = items.map(it => it?.[field]).filter(v => typeof v === "string" && !Number.isNaN(Date.parse(v))).sort((a, b) => Date.parse(a) - Date.parse(b))
    return { field, n: ds.length, min: ds[0], max: ds[ds.length - 1] }
  })
}

// ── New vs old: is there a timestamp, and do ids increase with it? ──────────
function newVsOld(items: any[]): string[] {
  const out: string[] = []
  const dateFields = dateRanges(items).map(d => d.field)
  out.push(dateFields.length ? `timestamp fields: ${dateFields.join(", ")}` : "no timestamp field found")
  const idKey = items.length ? Object.keys(items[0] ?? {}).find(k => ID_FIELD.test(k)) : undefined
  if (!idKey) { out.push("no id field found"); return out }
  const ids = items.map(it => it?.[idKey])
  const numeric = ids.every(v => typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v)))
  out.push(`id field "${idKey}": ${numeric ? "numeric" : "not numeric"}`)
  if (numeric && dateFields.length && items.length > 1) {
    const f = dateFields.find(d => /creat|sent|date/i.test(d)) ?? dateFields[0]
    const byTime = items.filter(it => typeof it?.[f] === "string").sort((a, b) => Date.parse(a[f]) - Date.parse(b[f]))
    let rising = true
    for (let i = 1; i < byTime.length; i++) if (Number(byTime[i][idKey]) < Number(byTime[i - 1][idKey])) rising = false
    out.push(`ids ${rising ? "increase" : "do NOT always increase"} with "${f}" (${byTime.length} items compared)`)
  }
  const order = (() => {
    const f = dateFields[0]
    if (!f || items.length < 2) return null
    const t = items.map(it => Date.parse(it?.[f])).filter(n => !Number.isNaN(n))
    const asc = t.every((x, i) => i === 0 || x >= t[i - 1]), desc = t.every((x, i) => i === 0 || x <= t[i - 1])
    return asc ? "oldest first" : desc ? "newest first" : "not sorted"
  })()
  if (order) out.push(`returned ${order} by "${dateFields[0]}"`)
  return out
}

// The list in a response: OwnerRez lists use { items: [...] }; accept a bare array too.
function itemsOf(body: any): any[] {
  if (Array.isArray(body)) return body
  if (Array.isArray(body?.items)) return body.items
  return []
}
const topShape = (body: any) => (body && typeof body === "object" && !Array.isArray(body))
  ? Object.entries(body).map(([k, v]) => `${k}: ${typeOf(v)}`).join(", ") : Array.isArray(body) ? "(a bare array)" : typeOf(body)


/** The check itself. log receives every printed line, so the self-test can inspect them. */
export type CheckResult = { threads: number; messages: number | null; limitOk?: boolean | null; roles?: string[] }
export async function runCheck(token: string, fetcher: Fetcher, log: (s: string) => void, pause: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms))): Promise<CheckResult> {
  const scrub = (s: string) => (token ? s.split(token).join("[token]") : s)
  const say = (s: string) => log(scrub(s))
  const get = async (path: string) => {
    const url = new URL(path, ORIGIN)
    if (url.origin !== ORIGIN) throw new Error(`Refusing to send the token to ${url.origin}`)
    const res = await fetcher(url.toString(), { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "str-platform-messages-check" } })
    if (!res.ok) {
      let detail = ""
      try { const b = await res.json(); detail = typeof b?.messages === "object" ? "" : String(b?.message ?? b?.error ?? "").slice(0, 200) } catch { /* no body */ }
      throw new Error(`GET ${url.pathname} returned HTTP ${res.status}${res.status === 401 ? " (token not accepted)" : res.status === 403 ? " (token lacks permission for this)" : res.status === 429 ? " (rate limited, try later)" : ""}${detail ? `: ${detail}` : ""}`)
    }
    return res.json()
  }

  say("1. GET /v2/threads (first page only)")
  const tBody = await get("/v2/threads")
  const threads = itemsOf(tBody)
  say(`   threads returned: ${threads.length}${typeof tBody?.count === "number" ? ` (response says ${tBody.count} in total)` : ""}${tBody?.next_page_url ? "; more pages exist (not fetched)" : ""}`)
  for (const d of dateRanges(threads)) say(`   ${d.field}: ${d.min.slice(0, 10)} to ${d.max.slice(0, 10)} (${d.n} threads have it)`)
  say(`   response top level: ${topShape(tBody)}`)
  say(`   thread fields:\n${showShape(collectShape(threads))}`)
  for (const l of newVsOld(threads)) say(`   threads, new vs old: ${l}`)

  if (!threads.length) { say("2. no thread to read messages from"); return { threads: 0, messages: null } }
  const id = threads[0]?.id
  if (id == null) { say("2. the first thread has no id field; messages not fetched"); return { threads: threads.length, messages: null } }
  say("2. GET /v2/messages?threadId=<the first thread> (first page only)")
  const mBody = await get(`/v2/messages?threadId=${encodeURIComponent(String(id))}`)
  const messages = itemsOf(mBody)
  say(`   messages returned: ${messages.length}${typeof mBody?.count === "number" ? ` (response says ${mBody.count} in total)` : ""}${mBody?.next_page_url ? "; more pages exist (not fetched)" : ""}`)
  say(`   response top level: ${topShape(mBody)}`)
  say(`   message fields:\n${showShape(collectShape(messages))}`)
  for (const l of newVsOld(messages)) say(`   messages, new vs old: ${l}`)
  // 3. Does /v2/threads accept limit=100 (the scan asks for it)? Counts and the echoed limit only.
  say("3. GET /v2/threads?limit=100 (first page only)")
  let limitOk: boolean | null = null
  try {
    const lBody = await get("/v2/threads?limit=100")
    const n = itemsOf(lBody).length
    limitOk = true
    say(`   accepted: ${n} threads returned (default page: ${threads.length})${typeof lBody?.limit === "number" ? `; response limit = ${lBody.limit}` : ""}${lBody?.next_page_url ? "; more pages exist" : ""}`)
  } catch (e) {
    limitOk = false
    say(`   NOT accepted: ${e instanceof Error ? e.message : String(e)}`)
  }

  // 4. The distinct from_role values across the messages of every thread on the first page. Values only, and only
  //    if they look like a role word (anything else is counted as "[unexpected value, not shown]").
  say(`4. from_role values across the messages of the ${threads.length} threads on the first page (one GET per thread with limit=100, first page of messages)`)
  const roles = new Map<string, number>()
  let read = 0, failed = 0, msgs = 0, maxPerThread = 0, cutOff = 0, withMore = 0
  const pageLimits = new Set<number>()
  for (const t of threads) {
    if (t?.id == null) continue
    try {
      const b = await get(`/v2/messages?threadId=${encodeURIComponent(String(t.id))}&limit=100`)
      read++
      const got = itemsOf(b).length
      if (typeof b?.limit === "number") pageLimits.add(b.limit)
      maxPerThread = Math.max(maxPerThread, got)
      if (typeof t?.message_count === "number" && t.message_count > got) cutOff++
      if (b?.next_page_url) withMore++
      for (const m of itemsOf(b)) {
        msgs++
        const v = m?.from_role
        const label = v === undefined ? "(missing)" : v === null ? "(null)" : typeof v === "string" && /^[A-Za-z][A-Za-z _-]{0,29}$/.test(v) ? JSON.stringify(v) : "[unexpected value, not shown]"
        roles.set(label, (roles.get(label) ?? 0) + 1)
      }
    } catch (e) {
      failed++
      if (/HTTP 429/.test(e instanceof Error ? e.message : "")) { say("   rate limited; stopping here"); break }
    }
    await pause(250)
  }
  say(`   threads read: ${read}${failed ? `, failed: ${failed}` : ""}; messages: ${msgs}`)
  say(`   paging: most messages in one thread: ${maxPerThread}; response limit: ${[...pageLimits].join(", ") || "not given"}; threads with more messages than the first page returned: ${cutOff} (by message_count), ${withMore} (by next_page_url)`)
  for (const [v, n] of [...roles.entries()].sort((a, b) => b[1] - a[1])) say(`   from_role ${v}: ${n} messages`)
  return { threads: threads.length, messages: messages.length, limitOk, roles: [...roles.keys()] }
}


// ── Backfill estimate (--estimate <days>): counts only ──────────────────────
// Lists every thread page, keeps threads whose last message is within <days> and whose OwnerRez property is a
// visible property in the app, reads all their message pages, and counts guest messages in the window that would
// pass the scan's 15-character minimum after redaction. Prints counts and an AI cost range; nothing else.
export type EstimateResult = {
  pagesRead: number; threadsListed: number; threadsActive: number; threadsMapped: number; threadsHidden: number; threadsUnmapped: number
  threadsRead: number; threadsFailed: number; guestMessages: number; passing: number; passingCapped5: number; threadsOver5: number
  passingChars: number; stoppedEarly: string | null
}
export async function runEstimate(token: string, fetcher: Fetcher, props: { visible: Set<string>; hidden: Set<string> }, days: number,
  log: (s: string) => void, pause: (ms: number) => Promise<void>, now = new Date()): Promise<EstimateResult> {
  const scrub = (s: string) => (token ? s.split(token).join("[token]") : s)
  const say = (s: string) => log(scrub(s))
  const r: EstimateResult = { pagesRead: 0, threadsListed: 0, threadsActive: 0, threadsMapped: 0, threadsHidden: 0, threadsUnmapped: 0,
    threadsRead: 0, threadsFailed: 0, guestMessages: 0, passing: 0, passingCapped5: 0, threadsOver5: 0, passingChars: 0, stoppedEarly: null }
  const get = async (path: string): Promise<any> => {
    const url = new URL(path, ORIGIN)
    if (url.origin !== ORIGIN) throw new Error("Refusing to leave api.ownerrez.com")
    for (let attempt = 0; ; attempt++) {
      await pause(250)
      const res = await fetcher(url.toString(), { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "str-platform-messages-check" } })
      if (res.ok) return res.json()
      if (res.status === 429 && attempt === 0) { await pause(30_000); continue }
      throw new Error(`GET ${url.pathname} returned HTTP ${res.status}`)
    }
  }
  const cutoff = now.getTime() - days * 86_400_000
  const ms = (d: unknown) => (typeof d === "string" ? Date.parse(d) : NaN)
  const { redact } = await import("../lib/guest-feedback/redact")

  // 1. All thread pages
  const active: any[] = []
  let next: string | null = "/v2/threads?limit=100"
  try {
    while (next && r.pagesRead < 100) {
      const b = await get(next); r.pagesRead++
      for (const t of itemsOf(b)) {
        r.threadsListed++
        if (t?.id == null || !(ms(t.last_message_date_utc) >= cutoff)) continue
        r.threadsActive++
        const pid = t.property_id == null ? "" : String(t.property_id)
        if (props.visible.has(pid)) { r.threadsMapped++; active.push(t) } else if (props.hidden.has(pid)) r.threadsHidden++; else r.threadsUnmapped++
      }
      next = typeof b?.next_page_url === "string" && b.next_page_url ? b.next_page_url : null
    }
    if (next) r.stoppedEarly = "thread list longer than 100 pages"
  } catch (e) { r.stoppedEarly = `thread list: ${e instanceof Error ? e.message : String(e)}` }
  say(`   thread pages read: ${r.pagesRead}; threads listed: ${r.threadsListed}; last message in the last ${days} days: ${r.threadsActive}`)
  say(`   of those: for a visible property in the app ${r.threadsMapped}, hidden property ${r.threadsHidden}, no property in the app ${r.threadsUnmapped}`)

  // 2. Messages of the mapped threads
  for (const t of active) {
    if (r.stoppedEarly) break
    try {
      let b = await get(`/v2/messages?threadId=${encodeURIComponent(String(t.id))}&limit=100`)
      const names: string[] = []
      const g = b?.guest
      if (g && typeof g === "object") for (const [k, v] of Object.entries(g)) if (/name/i.test(k) && typeof v === "string") names.push(v)
      const all = [...itemsOf(b)]
      for (let p = 1; b?.next_page_url && p < 10; p++) { b = await get(b.next_page_url); all.push(...itemsOf(b)) }
      r.threadsRead++
      let pass = 0
      for (const m of all) {
        if (typeof m?.from_role !== "string" || !/guest/i.test(m.from_role) || m.is_draft === true || typeof m.body !== "string") continue
        if (!(ms(m.date_utc) >= cutoff)) continue
        r.guestMessages++
        const text = redact(m.body, names)
        if (text.replace(/\[(?:email|phone|name|address|link|number)\]/g, "").replace(/\s+/g, " ").trim().length < 15) continue
        pass++; r.passing++; r.passingChars += text.length
      }
      r.passingCapped5 += Math.min(pass, 5)
      if (pass > 5) r.threadsOver5++
    } catch (e) {
      r.threadsFailed++
      if (/HTTP 429/.test(e instanceof Error ? e.message : "")) r.stoppedEarly = "rate limited while reading messages"
    }
    if (r.threadsRead % 50 === 0 && r.threadsRead) say(`   ... ${r.threadsRead} of ${active.length} threads read`)
  }
  say(`   threads read: ${r.threadsRead}${r.threadsFailed ? `, failed: ${r.threadsFailed}` : ""}`)
  say(`   guest messages in the window (not drafts): ${r.guestMessages}`)
  say(`   would pass the 15-character minimum: ${r.passing} (with today's limit of 5 per thread: ${r.passingCapped5}; threads with more than 5: ${r.threadsOver5})`)
  if (r.stoppedEarly) say(`   STOPPED EARLY: ${r.stoppedEarly} (numbers above are partial)`)
  return r
}
// ── Properties in the app (OwnerRez ids only; read with the service key, GET only) ──
async function readProperties(): Promise<{ visible: Set<string>; hidden: Set<string> }> {
  const env: Record<string, string> = {}
  for (const l of readFileSync(join(__dirname, "..", ".env.local"), "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l); if (m) env[m[1]] = m[2].replace(/^"|"$/g, "")
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL, key = env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error(".env.local needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY")
  const res = await fetch(`${url}/rest/v1/properties?select=ownerrez_id,is_hidden&ownerrez_id=not.is.null`, { method: "GET", headers: { apikey: key, Authorization: `Bearer ${key}` } })
  if (!res.ok) throw new Error(`could not read properties (HTTP ${res.status})`)
  const rows = await res.json() as { ownerrez_id: unknown; is_hidden: boolean | null }[]
  const visible = new Set<string>(), hidden = new Set<string>()
  for (const p of rows) (p.is_hidden ? hidden : visible).add(String(p.ownerrez_id))
  return { visible, hidden }
}

// ── Token from the database (service key from .env.local) ───────────────────
async function readToken(): Promise<string> {
  const env: Record<string, string> = {}
  for (const l of readFileSync(join(__dirname, "..", ".env.local"), "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l); if (m) env[m[1]] = m[2].replace(/^"|"$/g, "")
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL, key = env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error(".env.local needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY")
  const res = await fetch(`${url}/rest/v1/app_settings?select=value&key=eq.${SETTING}`, { method: "GET", headers: { apikey: key, Authorization: `Bearer ${key}` } })
  if (!res.ok) throw new Error(`could not read app_settings (HTTP ${res.status})`)
  const rows = await res.json() as { value: unknown }[]
  let v: unknown = rows[0]?.value
  if (typeof v === "string") { try { const p = JSON.parse(v); if (typeof p === "string") v = p } catch { /* plain string */ } }
  const token = typeof v === "string" ? v.trim() : ""
  if (!token) throw new Error(`${SETTING} is not set. Paste it in Settings > Integrations > OwnerRez > "OAuth access token" and Save.`)
  return token
}

// ── Offline self-test: fake guest data must never reach the output ──────────
async function selfTest() {
  const TOKEN = "oauth_SECRET_should_never_print"
  const PII = ["Jane Guestperson", "jane@example.com", "+1 920 555 0100", "Hi, what is the door code?", "Late checkout please", "777001", "888001", "Jane <jane@example.com>"]
  const thread = (id: number, created: string, updated: string) => ({ id, guest: { name: "Jane Guestperson", email: "jane@example.com", phone: "+1 920 555 0100" }, subject: "Late checkout please", created_utc: created, updated_utc: updated, booking_id: 12345 })
  const msg = (id: number, sent: string, from_role: unknown) => ({ id, thread_id: 777001, body: "Hi, what is the door code?", from: "jane@example.com", sent_utc: sent, is_from_guest: true, from_role })
  const calls: { url: string; method: string; auth: string }[] = []
  let limitStatus = 200
  const fake: Fetcher = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization })
    const u = new URL(url)
    if (u.pathname === "/v2/threads" && u.searchParams.get("limit") && limitStatus !== 200) return { ok: false, status: limitStatus, json: async () => ({ message: "limit must be 50 or less" }) }
    const tid = u.searchParams.get("threadId")
    const body = u.pathname === "/v2/threads"
      ? { count: 3, limit: Number(u.searchParams.get("limit") ?? 20), items: [thread(777001, "2026-12-10T10:00:00Z", "2026-12-15T09:00:00Z"), thread(777002, "2026-11-01T10:00:00Z", "2026-11-02T10:00:00Z"), thread(777003, "2025-06-01T10:00:00Z", "2025-06-01T12:00:00Z")], next_page_url: null }
      : tid === "777001" ? { count: 2, items: [msg(888001, "2026-12-10T10:00:00Z", "guest"), msg(888002, "2026-12-15T09:00:00Z", "host")] }
      : tid === "777002" ? { count: 2, items: [msg(888003, "2026-11-01T10:00:00Z", "guest"), msg(888004, "2026-11-01T11:00:00Z", "Jane <jane@example.com>")] }
      : { count: 1, items: [{ id: 888005, body: "Late checkout please", date_utc: "2025-06-01T10:00:00Z" }] }
    return { ok: true, status: 200, json: async () => body }
  }
  const out: string[] = []
  const nap = async () => {}
  const r = await runCheck(TOKEN, fake, s => out.push(s), nap)
  const text = out.join("\n")
  const results: [string, boolean][] = [
    ["3 threads and 2 messages counted", r.threads === 3 && r.messages === 2],
    ["GET only, all to api.ownerrez.com, with a Bearer token: 3 + one per thread", calls.length === 6 && calls.every(c => c.method === "GET" && c.url.startsWith(ORIGIN + "/v2/") && c.auth === `Bearer ${TOKEN}`)],
    ["messages asked for the first thread", calls[1]?.url === `${ORIGIN}/v2/messages?threadId=777001`],
    ["date range reported", /created_utc: 2025-06-01 to 2026-12-10/.test(text)],
    ["field names reported (nested too)", /guest\.email: string/.test(text) && /body: string/.test(text) && /sent_utc: date-string/.test(text)],
    ["new vs old: ids increase with the timestamp", /messages, new vs old: ids increase with "sent_utc"/.test(text)],
    ["limit=100 accepted, echoed limit reported", r.limitOk === true && /accepted: 3 threads returned \(default page: 3\); response limit = 100/.test(text)],
    ["from_role: distinct values with counts", /from_role "guest": 2 messages/.test(text) && /from_role "host": 1 messages/.test(text) && /from_role \(missing\): 1 messages/.test(text)],
    ["an odd from_role (a name and email) is not shown", /from_role \[unexpected value, not shown\]: 1 messages/.test(text)],
    ["the token never appears", !text.includes(TOKEN)],
    ["no names, emails, phones, text or ids appear", PII.every(p => !text.includes(p))],
  ]
  // limit=100 refused: reported as not accepted, the rest still runs
  limitStatus = 400; out.length = 0
  const r2 = await runCheck(TOKEN, fake, s => out.push(s), nap)
  results.push(["limit=100 refused: reported, the check goes on", r2.limitOk === false && /NOT accepted: GET \/v2\/threads returned HTTP 400/.test(out.join("\n")) && (r2.roles?.length ?? 0) > 0])
  // An HTTP error mentioning the token is scrubbed
  const errOut: string[] = []
  const bad: Fetcher = async () => ({ ok: false, status: 401, json: async () => ({ message: `bad token ${TOKEN}` }) })
  const err = await runCheck(TOKEN, bad, s => errOut.push(s), nap).then(() => "", (e: Error) => e.message.split(TOKEN).join("[token]"))
  results.push(["401 is reported plainly, without the token", /HTTP 401 \(token not accepted\)/.test(err) && !err.includes(TOKEN)])
  const offsite = await runCheck(TOKEN, async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "x/../../@evil.example" }] }) }), () => {}, nap).then(() => "ok", (e: Error) => e.message)
  results.push(["a strange thread id stays on api.ownerrez.com", offsite === "ok" || /Refusing/.test(offsite)])
  for (const [name, ok] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`)
  const failed = results.filter(([, ok]) => !ok).length
  console.log(`\ncheck-ownerrez-messages self-test: ${results.length} checks, ${results.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

async function main() {
  if (process.argv.includes("--self-test")) return selfTest()
  let token = ""
  try {
    token = await readToken()
    const ei = process.argv.indexOf("--estimate")
    if (ei > 0) {
      const days = Number(process.argv[ei + 1] ?? 240)
      if (!Number.isInteger(days) || days < 1 || days > 400) throw new Error("--estimate needs a number of days (1-400)")
      const props = await readProperties()
      console.log(`Backfill estimate for the last ${days} days (read only; counts only). Properties with an OwnerRez id: ${props.visible.size} visible, ${props.hidden.size} hidden`)
      const e = await runEstimate(token, (url, init) => fetch(url, { ...init, cache: "no-store" } as any) as any, props, days, s => console.log(s), ms => new Promise(r => setTimeout(r, ms)))
      // Cost: claude-haiku-5-5 at $0.10 / $0.50 per million input / output tokens (prompts under 100K tokens).
      // Input per call: system prompt + JSON schema + structured-output overhead (~350 tokens assumed) + the message.
      // Output per call: the JSON answer (~40 tokens) plus low-effort thinking: 50 to 400 tokens assumed.
      const { SYSTEM_PROMPT, RESULT_SCHEMA } = await import("../lib/guest-feedback/classify")
      const fixedIn = Math.ceil((SYSTEM_PROMPT.length + JSON.stringify(RESULT_SCHEMA).length + 40) / 3.5) + 350
      const cost = (calls: number, chars: number, outPer: number) => (calls * fixedIn + chars / 3.5) * 0.10 / 1e6 + calls * outPer * 0.50 / 1e6
      const avgChars = e.passing ? e.passingChars / e.passing : 0
      for (const [label, calls] of [["every passing message", e.passing], ["with the 5-per-thread limit", e.passingCapped5]] as const) {
        console.log(`   AI calls ${label}: ${calls}; est. input ${Math.round(calls * (fixedIn + avgChars / 3.5) / 1000)}K tokens; cost about $${cost(calls, calls * avgChars, 50).toFixed(2)} to $${cost(calls, calls * avgChars, 400).toFixed(2)}`)
      }
      console.log(`   (fixed prompt about ${fixedIn} tokens per call; average redacted message ${Math.round(avgChars)} characters)`)
      console.log("\nNothing was stored. No names, text or ids were printed.")
      return
    }
    const r = await runCheck(token, (url, init) => fetch(url, { ...init, cache: "no-store" } as any) as any, s => console.log(s))
    console.log(`\nOK: the OAuth token can read threads (${r.threads}) and messages (${r.messages ?? "not fetched"}). limit=100 ${r.limitOk ? "works" : r.limitOk === false ? "does NOT work" : "not tested"}. from_role values: ${r.roles?.join(", ") || "none"}. Nothing was stored.`)
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e)
    console.log(`FAILED: ${token ? m.split(token).join("[token]") : m}`)
    process.exit(1)
  }
}

if (require.main === module) main()
