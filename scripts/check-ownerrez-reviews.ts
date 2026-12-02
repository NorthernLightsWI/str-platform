// Run: npx tsx scripts/check-ownerrez-reviews.ts
//
// OwnerRez reviews paging, with fixtures and a stubbed fetch (never calls OwnerRez):
// next_page_url is followed, a repeating link and a never-ending list stop, a 429 stops without retrying,
// an empty result is fine, and no code sends the page_num/offset paging OwnerRez rejects from 2027-01-05.

import { readdirSync, readFileSync, statSync } from "fs"
import { join } from "path"
import { fetchReviewsForProperty, OwnerRezRateLimitError, type OwnerRezCredentials, type OwnerRezReview } from "../lib/integrations/ownerrez"

const CREDS: OwnerRezCredentials = { email: "test@example.com", apiToken: "pt_test" }
const NO_DELAY = { delayMs: 0 }

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── Fixtures: the documented /v2/reviews response shape ─────────────────────
const review = (id: number, property_id = 101): Partial<OwnerRezReview> & Record<string, unknown> =>
  ({ id, property_id, stars: 5, title: `Stay ${id}`, body: "Great", reviewer: "Guest", date: "2026-10-01", active: true, is_submitted: true })
const page = (ids: number[], next: string | null) => ({ items: ids.map(i => review(i)), limit: 100, next_page_url: next })

type Call = { url: URL; auth: string | null }
function stubFetch(responder: (url: URL, n: number) => { status?: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(String(input))
    calls.push({ url, auth: init?.headers?.Authorization ?? null })
    const r = responder(url, calls.length)
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers })
  }) as typeof fetch
  return calls
}
async function error(p: Promise<unknown>): Promise<any> { try { await p; return null } catch (e) { return e } }

async function paging() {
  const real = globalThis.fetch
  try {
    // Multi-page: three pages joined by cursor links
    let calls = stubFetch((u, n) => n === 1 ? { body: page([1, 2], "/v2/reviews?property_ids=101&limit=100&cursor=p2") }
                                   : n === 2 ? { body: page([3, 4], "/v2/reviews?property_ids=101&limit=100&cursor=p3") }
                                   :           { body: page([5], null) })
    let reviews = await fetchReviewsForProperty(CREDS, "101", NO_DELAY)
    check("multi-page: every review, in order, one request per page", "1,2,3,4,5 in 3", `${reviews.map(r => r.id)} in ${calls.length}`)
    check("later requests are the next links exactly", "cursor=p2 cursor=p3", calls.slice(1).map(c => c.url.search.match(/cursor=\w+/)?.[0]).join(" "))
    const first = calls[0].url
    check("first request: /v2/reviews, property_ids, limit 100", "/v2/reviews 101 100", `${first.pathname} ${first.searchParams.get("property_ids")} ${first.searchParams.get("limit")}`)
    check("no deprecated or unknown paging parameters on any request", "none",
      calls.flatMap(c => ["page_num", "page", "offset", "property_id"].filter(p => c.url.searchParams.has(p))).join(",") || "none")
    check("basic auth on every request", true, calls.every(c => c.auth?.startsWith("Basic ")))
    check("review fields come through unchanged", "5 Stay 1 Guest 2026-10-01", (() => { const r = reviews[0] as any; return `${r.stars} ${r.title} ${r.reviewer} ${r.date}` })())

    // A short page with a next link is not the end (the old pager stopped there)
    calls = stubFetch((u, n) => n === 1 ? { body: page([1], "/v2/reviews?cursor=2") } : { body: page([2], null) })
    check("a short page with a next link still continues", "1,2 in 2", `${(await fetchReviewsForProperty(CREDS, "101", NO_DELAY)).map(r => r.id)} in ${calls.length}`)

    // Repeating next link
    calls = stubFetch(() => ({ body: page([1], "/v2/reviews?property_ids=101&cursor=same") }))
    let e = await error(fetchReviewsForProperty(CREDS, "101", NO_DELAY))
    check("repeating next link: stops with an error after 2 requests", "true 2", `${/repeated/.test(e?.message)} ${calls.length}`)

    // Never-ending list: hard page cap
    calls = stubFetch((u, n) => ({ body: page([n], `/v2/reviews?cursor=${n}`) }))
    e = await error(fetchReviewsForProperty(CREDS, "101", { delayMs: 0, maxPages: 4 }))
    check("never-ending list: stops at the page cap", "true 4", `${/stopped after 4 pages/.test(e?.message)} ${calls.length}`)

    // 429 on the first page
    calls = stubFetch(() => ({ status: 429, body: { code: "rate_limited" }, headers: { "Retry-After": "45" } }))
    e = await error(fetchReviewsForProperty(CREDS, "101", NO_DELAY))
    check("429: rate-limit error, honors Retry-After, no retry", "true 45 1", `${e instanceof OwnerRezRateLimitError} ${e?.retryAfterSeconds} ${calls.length}`)
    check("429: the message says how long to wait", true, /wait 45 seconds/.test(e?.message))

    // 429 part-way through
    calls = stubFetch((u, n) => n === 1 ? { body: page([1], "/v2/reviews?cursor=2") } : { status: 429 })
    e = await error(fetchReviewsForProperty(CREDS, "101", NO_DELAY))
    check("429 mid-paging: stops, no partial result returned, default wait 300", "true 300 2", `${e instanceof OwnerRezRateLimitError} ${e?.retryAfterSeconds} ${calls.length}`)

    // Empty result
    calls = stubFetch(() => ({ body: { items: [], limit: 100, next_page_url: null } }))
    reviews = await fetchReviewsForProperty(CREDS, "101", NO_DELAY)
    check("empty result: no reviews, one request", "0 1", `${reviews.length} ${calls.length}`)
    calls = stubFetch(() => ({ body: { items: [], limit: 100 } }))
    check("empty result without a next_page_url key", "0 1", `${(await fetchReviewsForProperty(CREDS, "101", NO_DELAY)).length} ${calls.length}`)

    // Other errors and foreign hosts
    calls = stubFetch(() => ({ status: 400, body: { code: "offset_not_supported" } }))
    e = await error(fetchReviewsForProperty(CREDS, "101", NO_DELAY))
    check("HTTP 400 throws with the code, no retry", "true 1", `${/OwnerRez 400.*offset_not_supported/.test(e?.message)} ${calls.length}`)
    calls = stubFetch(() => ({ body: page([1], "https://evil.example.com/v2/reviews?cursor=x") }))
    e = await error(fetchReviewsForProperty(CREDS, "101", NO_DELAY))
    check("a next link to another host is refused", "true 1", `${/Refusing/.test(e?.message)} ${calls.length}`)
  } finally {
    globalThis.fetch = real
  }
}

// ── No offset-style paging left anywhere in the app ─────────────────────────
function sourceScan() {
  const root  = join(__dirname, "..")
  const files: string[] = []
  const walk  = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(ts|tsx|js|mjs)$/.test(f)) files.push(p)
    }
  }
  for (const d of ["app", "lib", "supabase/functions"]) { try { walk(join(root, d)) } catch { /* folder absent */ } }
  const code = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")   // comments may mention them
  const hits = files.filter(f => /page_num|[?&]offset=|\boffset\s*:\s*String/.test(code(f)))
    .map(f => f.slice(root.length + 1).replace(/\\/g, "/"))
  check("no page_num / offset paging in app, lib or edge functions", "none", hits.join(", ") || "none")
}

async function main() {
  await paging()
  sourceScan()
  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-ownerrez-reviews: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
