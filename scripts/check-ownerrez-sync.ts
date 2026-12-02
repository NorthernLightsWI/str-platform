// Run: npx tsx scripts/check-ownerrez-sync.ts
//
// OwnerRez booking sync and history backfill: record types, statuses, money extraction, paging by
// next_page_url, the 429 stop, the incremental window, and idempotency, then the real migration in a
// throwaway in-memory Postgres (PGlite). Never contacts OwnerRez or Supabase: fetch is replaced by fixtures.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import {
  fetchAllPages, fetchBookings, nextPageUrl, OwnerRezRateLimitError, retryAfterSeconds,
  type OwnerRezBooking, type OwnerRezCharge, type OwnerRezCredentials,
} from "../lib/integrations/ownerrez"
import {
  BOOKING_FIELDS, bookingsSince, chargeKind, chargeTotals, FULL_HISTORY_SINCE, keptRevenue, mapBooking, mapBookings,
  planChanges, sameValue, type BookingRow,
} from "../lib/sync/ownerrez-bookings"

const PGLITE = "0.3.14"
const MIGS   = join(__dirname, "../supabase/migrations")
const NEW    = "20261202000001_bookings_history_money.sql"
const CREDS: OwnerRezCredentials = { email: "test@example.com", apiToken: "pt_test" }
const P1 = "00000000-0000-0000-0000-000000000001"
const MAP = new Map([["101", P1]])

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── Fixtures ────────────────────────────────────────────────────────────────
const charge = (type: string, amount: number, category?: string, description = ""): OwnerRezCharge => ({ type, amount, category, description })
const AIRBNB_CHARGES = [
  charge("rent", 469.8, "rent", "Rent"),
  charge("surcharge_other", 200, undefined, "Cleaning fee"),
  charge("surcharge_other", -236, undefined, "Resolution adjustment for resolution 179"),
]
const DIRECT_CHARGES = [
  charge("rent", 1600, "rent", "29 nights"),
  charge("surcharge", -160, "rent", "Over 7 Days (Not Website) - Weekly"),
  charge("surcharge", 150, "cleaning", "FCCH Cleaning Fee"),
  charge("surcharge", 75, "pet", "FCCH Pet Fee"),
  charge("surcharge", 25, "guest", "Additional Guest Fee"),
  charge("surcharge_other", 120, undefined, "Damage, missing items, or unexpected cleaning"),
  charge("surcharge", 100, "cancellation_fee", "Cancellation Fee"),
  charge("tax", 88, "tax", "General Sales and Use tax (Wisconsin)"),
  charge("tax_other", 12.5, undefined, "City room tax"),
]
let nextId = 1000
function booking(over: Partial<OwnerRezBooking> = {}): OwnerRezBooking {
  return {
    id: nextId++, property_id: 101, arrival: "2024-06-01", departure: "2024-06-05", type: "booking", status: "active",
    total_amount: 2010.5, total_host_fees: 54, total_paid: 2010.5, total_refunded: 0, listing_site: "Vrbo",
    adults: 2, children: 1, guest: { first_name: "Pat", last_name: "Lee", email: "p@example.com", phone: "555" },
    charges: DIRECT_CHARGES, ...over,
  }
}
const row = (b: OwnerRezBooking) => { const r = mapBooking(b, MAP.get(String(b.property_id))); return "row" in r ? r.row : null }
const skip = (b: OwnerRezBooking) => { const r = mapBooking(b, MAP.get(String(b.property_id))); return "skip" in r ? r.skip : "kept" }

// ── Record types and statuses ───────────────────────────────────────────────
function typesAndStatuses() {
  check("type booking is kept as a guest booking", "booking false", `${row(booking())?.booking_type} ${row(booking())?.is_block}`)
  const owner = row(booking({ type: "owner", total_amount: 0, charges: [] }))
  check("type owner is kept, flagged owner, not a block", "owner false confirmed", `${owner?.booking_type} ${owner?.is_block} ${owner?.status}`)
  check("block, quote_hold, linked_availability are skipped", "block quote_hold linked_availability",
    ["block", "quote_hold", "linked_availability"].map(t => skip(booking({ type: t }))).join(" "))
  check("missing or unknown type is skipped, never guessed", "unknown_type unknown_type unknown_type",
    [undefined, null, "something_new"].map(t => skip(booking({ type: t as any }))).join(" "))
  check("the deprecated is_block field is ignored", "kept block",
    [skip({ ...booking(), is_block: true } as any), skip({ ...booking({ type: "block" }), is_block: false } as any)].join(" "))
  check("status: active, canceled, pending (any case)", "confirmed cancelled pending confirmed",
    ["active", "canceled", "pending", "ACTIVE"].map(s => row(booking({ status: s }))?.status).join(" "))
  check("unknown status is skipped, not turned into confirmed", "unknown_status", skip(booking({ status: "inquiry" })))
  check("a listing we do not have is skipped", "unknown_listing", skip(booking({ property_id: 999 })))
  check("guest name, guests, site", "Pat Lee 3 Vrbo", `${row(booking())?.guest_name} ${row(booking())?.num_guests} ${row(booking())?.listing_site}`)
  check("no guest -> nulls", "null null 2", `${row(booking({ guest: null }))?.guest_name} ${row(booking({ guest: null }))?.guest_email} ${row(booking({ guest: null, children: null }))?.num_guests}`)
}

// ── Money ───────────────────────────────────────────────────────────────────
function moneyFields() {
  const r = row(booking())!
  check("total_amount kept as is (gross, tax included)", 2010.5, r.total_amount)
  check("host_fees = total_host_fees", 54, r.host_fees)
  check("tax = tax + tax_other lines", 100.5, r.tax_total)
  check("cleaning = category cleaning", 150, r.cleaning_fee)
  check("other = pet + guest + damage + cancellation fee", 320, r.other_fees)
  check("rent-category discount counts as rent, not other", "1440", chargeTotals(DIRECT_CHARGES)?.rent)
  check("all kinds add back up to the total", 2010.5, Object.values(chargeTotals(DIRECT_CHARGES)!).reduce((a, b) => a + b, 0))
  check("Airbnb's uncategorised 'Cleaning fee' line is cleaning", "cleaning", chargeKind(charge("surcharge_other", 200, undefined, "Cleaning fee")))
  check("'unexpected cleaning' damage line is not cleaning", "other", chargeKind(charge("surcharge_other", 50, undefined, "Damage, missing items, or unexpected cleaning")))
  check("daily/final cleaning categories are cleaning", "cleaning cleaning", [chargeKind(charge("surcharge", 1, "daily_cleaning")), chargeKind(charge("surcharge", 1, "final_cleaning"))].join(" "))
  check("tax beats category", "tax", chargeKind(charge("tax", 5, "cleaning")))
  check("no line items -> money splits empty, totals still kept", "null null null 2010.5",
    (() => { const x = row(booking({ charges: undefined }))!; return `${x.tax_total} ${x.cleaning_fee} ${x.other_fees} ${x.total_amount}` })())
  check("empty line items -> zeros", "0 0 0", (() => { const x = row(booking({ charges: [] }))!; return `${x.tax_total} ${x.cleaning_fee} ${x.other_fees}` })())
  check("raw line items stored unchanged", JSON.stringify(DIRECT_CHARGES), JSON.stringify(row(booking())!.charges))
  check("float noise rounded to cents", 0.3, chargeTotals([charge("tax", 0.1), charge("tax", 0.2)])?.tax)

  const cancelled = row(booking({ status: "canceled", total_amount: 433.8, total_paid: 669.8, total_refunded: 236, charges: AIRBNB_CHARGES }))!
  check("cancelled with refund: kept = paid - refunded", 433.8, cancelled.kept_revenue)
  check("cancelled: paid and refunded stored", "669.8 236", `${cancelled.total_paid} ${cancelled.total_refunded}`)
  check("cancelled: Airbnb cleaning and resolution split", "200 -236", `${cancelled.cleaning_fee} ${cancelled.other_fees}`)
  check("cancelled, refunded more than paid -> 0, never negative", 0, keptRevenue("cancelled", 100, 150))
  check("cancelled, full refund -> 0", 0, keptRevenue("cancelled", 300, 300))
  check("cancelled, nothing paid recorded -> null", "null", keptRevenue("cancelled", null, 0))
  check("cancelled, no refund field -> all paid kept", 120, keptRevenue("cancelled", 120, undefined))
  check("active and pending bookings have no kept revenue", "null null", `${row(booking())!.kept_revenue} ${row(booking({ status: "pending" }))!.kept_revenue}`)
}

// ── Paging, 429, incremental window ─────────────────────────────────────────
type Call = { url: string; auth: string | null }
function stubFetch(responder: (url: URL, n: number) => { status?: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(String(input))
    calls.push({ url: url.toString(), auth: init?.headers?.Authorization ?? null })
    const r = responder(url, calls.length)
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers })
  }) as typeof fetch
  return calls
}
async function error(p: Promise<unknown>): Promise<any> { try { await p; return null } catch (e) { return e } }

async function paging() {
  const real = globalThis.fetch
  try {
    let calls = stubFetch((u, n) => n === 1
      ? { body: { items: [{ id: 1 }, { id: 2 }], next_page_url: "/v2/bookings?property_ids=101&limit=100&cursor=abc" } }
      : { body: { items: [{ id: 3 }], next_page_url: null } })
    const items = await fetchAllPages<{ id: number }>(CREDS, "/bookings", { property_ids: "101", since_utc: FULL_HISTORY_SINCE }, { delayMs: 0 })
    check("follows next_page_url until it is absent", "1,2,3 in 2 requests", `${items.map(i => i.id)} in ${calls.length} requests`)
    check("second request is the link, on api.ownerrez.com/v2", "https://api.ownerrez.com/v2/bookings?property_ids=101&limit=100&cursor=abc", calls[1]?.url)
    check("first request: limit 100, filters, no page_num", "100 2000-01-01T00:00:00.000Z null",
      (() => { const u = new URL(calls[0].url); return `${u.searchParams.get("limit")} ${u.searchParams.get("since_utc")} ${u.searchParams.get("page_num")}` })())
    check("basic auth on every request", "true", calls.every(c => c.auth?.startsWith("Basic ")))

    calls = stubFetch(() => ({ body: { items: [{ id: 1 }], next_page_url: "/v2/bookings?cursor=same" } }))
    let e = await error(fetchAllPages(CREDS, "/bookings", {}, { delayMs: 0 }))
    check("a repeating next link stops (no infinite loop)", "true 2", `${/repeated/.test(e?.message)} ${calls.length}`)

    calls = stubFetch((u, n) => ({ body: { items: [{ id: n }], next_page_url: `/v2/bookings?cursor=${n}` } }))
    e = await error(fetchAllPages(CREDS, "/bookings", {}, { delayMs: 0, maxPages: 5 }))
    check("hard page cap stops a never-ending list", "true 5", `${/stopped after 5 pages/.test(e?.message)} ${calls.length}`)

    calls = stubFetch(() => ({ body: { items: [{ id: 1 }], next_page_url: "https://evil.example.com/v2/bookings?cursor=x" } }))
    e = await error(fetchAllPages(CREDS, "/bookings", {}, { delayMs: 0 }))
    check("never sends credentials to another host", "true 1", `${/Refusing/.test(e?.message)} ${calls.length}`)

    check("relative and absolute next links resolve to OwnerRez", "https://api.ownerrez.com/v2/bookings?cursor=1 https://api.ownerrez.com/v2/bookings?cursor=2 null null",
      [nextPageUrl("/v2/bookings?cursor=1")?.toString(), nextPageUrl("https://api.ownerrez.com/v2/bookings?cursor=2")?.toString(), nextPageUrl(null), nextPageUrl("")].map(String).join(" "))

    calls = stubFetch(() => ({ body: { items: [] } }))
    check("empty first page, no link -> done", "0 1", `${(await fetchAllPages(CREDS, "/bookings", {}, { delayMs: 0 })).length} ${calls.length}`)

    calls = stubFetch(() => ({ status: 429, body: { code: "rate_limited" }, headers: { "Retry-After": "120" } }))
    e = await error(fetchAllPages(CREDS, "/bookings", {}, { delayMs: 0 }))
    check("429: stops with a rate-limit error, no retry", "true 120 1", `${e instanceof OwnerRezRateLimitError} ${e?.retryAfterSeconds} ${calls.length}`)
    check("429 message says how long to wait", "true", /wait 120 seconds/.test(e?.message))

    calls = stubFetch((u, n) => n === 1
      ? { body: { items: [{ id: 1 }], next_page_url: "/v2/bookings?cursor=2" } }
      : { status: 429, headers: {} })
    e = await error(fetchAllPages(CREDS, "/bookings", {}, { delayMs: 0 }))
    check("429 mid-paging: stops after it, default wait 300", "true 300 2", `${e instanceof OwnerRezRateLimitError} ${e?.retryAfterSeconds} ${calls.length}`)
    check("Retry-After as an HTTP date", 90, retryAfterSeconds(new Date(Date.UTC(2026, 0, 1, 0, 1, 30)).toUTCString(), Date.UTC(2026, 0, 1)))
    check("Retry-After unreadable -> 300", 300, retryAfterSeconds("soon"))

    calls = stubFetch(() => ({ status: 500, body: { error: "boom" } }))
    e = await error(fetchAllPages(CREDS, "/bookings", {}, { delayMs: 0 }))
    check("other HTTP errors throw, no retry", "true 1", `${/OwnerRez 500/.test(e?.message)} ${calls.length}`)

    calls = stubFetch(() => ({ body: { items: [] } }))
    await fetchBookings(CREDS, Array.from({ length: 30 }, (_, i) => String(i + 1)), "2026-11-30T00:00:00.000Z", { delayMs: 0 })
    const u0 = new URL(calls[0].url)
    check("bookings: 25 listings per query, since_utc passed, charges and guests included, no until_utc", "2 25 2026-11-30T00:00:00.000Z true true null",
      `${calls.length} ${u0.searchParams.get("property_ids")?.split(",").length} ${u0.searchParams.get("since_utc")} ${u0.searchParams.get("include_charges")} ${u0.searchParams.get("include_guest")} ${u0.searchParams.get("until_utc")}`)
  } finally {
    globalThis.fetch = real
  }

  check("incremental: since = last successful start minus 1 hour", "2026-12-01T03:00:00.000Z", bookingsSince("2026-12-01T04:00:00Z"))
  check("incremental: Postgres timestamp format", "2026-12-01T02:46:17.944Z", bookingsSince("2026-12-01 03:46:17.944258+00"))
  check("no previous sync or unreadable -> full history", `${FULL_HISTORY_SINCE} ${FULL_HISTORY_SINCE}`, `${bookingsSince(null)} ${bookingsSince("garbage")}`)
}

// ── Batches and idempotency ─────────────────────────────────────────────────
function idempotency() {
  const a = booking({ id: 1 }), b = booking({ id: 2, status: "canceled", charges: AIRBNB_CHARGES, total_paid: 669.8, total_refunded: 236 })
  const mixed = [a, b, booking({ id: 3, type: "block" }), booking({ id: 4, type: "linked_availability" }), booking({ id: 5, type: "owner" }), booking({ id: 6, property_id: 999 })]
  const batch = mapBookings(mixed, MAP)
  check("batch: kept rows and skip counts", "1,2,5 block 1, linked_availability 1, unknown_listing 1",
    `${batch.rows.map(r => r.ownerrez_id)} ${Object.entries(batch.skipped).sort().map(([k, n]) => `${k} ${n}`).join(", ")}`)
  const dup = mapBookings([booking({ id: 7, total_amount: 1 }), booking({ id: 7, total_amount: 2 })], MAP)
  check("same booking twice in one fetch -> one row, later copy wins", "1 2", `${dup.rows.length} ${dup.rows[0].total_amount}`)

  // Upsert into an in-memory store, as Postgres would return it (numerics as strings, jsonb keys re-ordered)
  const store = new Map<string, Record<string, unknown>>()
  const asStored = (r: BookingRow): Record<string, unknown> => {
    const o: Record<string, unknown> = {}
    for (const f of BOOKING_FIELDS) {
      const v = r[f]
      o[f] = typeof v === "number" ? v.toFixed(2) : f === "charges" && v ? JSON.parse(JSON.stringify(v, Object.keys((v as any[])[0] ?? {}).reverse())) : v
    }
    return o
  }
  const upsert = (rows: BookingRow[]) => { for (const r of rows) store.set(r.ownerrez_id, { ...(store.get(r.ownerrez_id) ?? {}), ...asStored(r) }) }

  // One row exists already, the way the old sync stored it (no new money fields)
  store.set("1", { ownerrez_id: "1", property_id: P1, arrival: "2024-06-01", departure: "2024-06-05", status: "confirmed", is_block: false, total_amount: "2010.50", listing_site: "Vrbo", num_guests: 3, guest_name: "Pat Lee", guest_email: "p@example.com", guest_phone: "555" })
  const first = planChanges(store, batch.rows)
  check("first run: inserts new, updates the old-style row", "2 1 0", `${first.inserts.length} ${first.updates.length} ${first.unchanged}`)
  check("old-style row: only the new fields change", "booking_type,host_fees,tax_total,cleaning_fee,other_fees,total_paid,total_refunded,charges", first.updates[0]?.fields.join(","))
  upsert([...first.inserts, ...first.updates.map(u => u.row)])
  const second = planChanges(store, mapBookings(mixed, MAP).rows)
  check("second run: nothing to insert or update", "0 0 3", `${second.inserts.length} ${second.updates.length} ${second.unchanged}`)
  check("never deletes: a stored booking OwnerRez no longer returns stays", "true", (() => { store.set("old", { ownerrez_id: "old" }); upsert(planChanges(store, batch.rows).inserts); return store.has("old") })())
  const changed = planChanges(store, mapBookings([booking({ id: 1, total_amount: 2100 })], MAP).rows)
  check("a real change in OwnerRez is picked up", "total_amount", changed.updates[0]?.fields.join(","))
  check("value comparison: 379.80 = 379.8, null = undefined, 1 != 2", "true true false", [sameValue("379.80", 379.8), sameValue(null, undefined), sameValue(1, 2)].join(" "))
  check("value comparison: jsonb key order ignored", "true", sameValue([{ b: 1, a: "x" }], [{ a: "x", b: 1 }]))
  check("value comparison: DATE as Date object = YYYY-MM-DD", "true false", `${sameValue(new Date("2024-06-01T00:00:00Z"), "2024-06-01")} ${sameValue(new Date("2024-06-02T00:00:00Z"), "2024-06-01")}`)
}

// ── Migration, in PGlite ────────────────────────────────────────────────────
async function database() {
  const dir   = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const entry = join(dir, "node_modules/@electric-sql/pglite/dist/index.js")
  if (!existsSync(entry)) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" })
  }
  const { PGlite } = await import(pathToFileURL(entry).href)
  const db = new PGlite()
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA storage;
    CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email varchar, raw_user_meta_data jsonb, created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;`)
  const apply = async (f: string) => db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  for (const f of readdirSync(MIGS).filter(x => x.endsWith(".sql") && x < NEW && !x.includes("thermostat_scheduler")).sort()) await apply(f)
  return { db, apply }
}

async function migration() {
  const { db, apply } = await database()
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[]
  await q(`INSERT INTO profiles (id, email, role) SELECT gen_random_uuid(), 'o@x', 'admin' WHERE NOT EXISTS (SELECT 1 FROM profiles)`).catch(() => {})
  const owner = (await q(`SELECT id FROM profiles LIMIT 1`))[0]?.id ?? null
  if (!owner) { const u = (await q(`INSERT INTO auth.users (email) VALUES ('o@x') RETURNING id`))[0].id; await q(`INSERT INTO profiles (id, email, role) VALUES ($1, 'o@x', 'admin') ON CONFLICT DO NOTHING`, [u]) }
  const ownerId = (await q(`SELECT id FROM profiles LIMIT 1`))[0].id
  await q(`INSERT INTO properties (id, owner_id, ownerrez_id, external_name, is_hidden) VALUES ($1, $2, '101', 'Shown', false), ('00000000-0000-0000-0000-000000000002', $2, '102', 'Hidden', true)`, [P1, ownerId])
  // A booking as the old sync stored it, before the migration
  await q(`INSERT INTO bookings (property_id, ownerrez_id, arrival, departure, total_amount, status) VALUES ($1, 'old-1', '2026-03-01', '2026-03-04', 379.80, 'confirmed')`, [P1])

  await apply(NEW)
  await apply(NEW).then(() => check("migration can run twice", "ok", "ok"), e => check("migration can run twice", "ok", e.message))

  const cols = await q(`SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'bookings' AND column_name = ANY($1) ORDER BY column_name`,
    [["booking_type", "host_fees", "tax_total", "cleaning_fee", "other_fees", "total_paid", "total_refunded", "kept_revenue", "charges"]])
  check("all money/type columns exist and are nullable", "9 YES", `${cols.length} ${[...new Set(cols.map(c => c.is_nullable))].join(",")}`)
  const old = (await q(`SELECT booking_type, tax_total, charges, total_amount FROM bookings WHERE ownerrez_id = 'old-1'`))[0]
  check("existing rows stay valid with empty new fields", "null null null 379.80", `${old.booking_type} ${old.tax_total} ${old.charges} ${old.total_amount}`)
  check("old-style insert (no new columns) still works", "ok",
    await q(`INSERT INTO bookings (property_id, ownerrez_id, arrival, departure, status) VALUES ($1, 'old-2', '2026-04-01', '2026-04-02', 'confirmed')`, [P1]).then(() => "ok", e => e.message))
  check("kept_revenue can never be negative", "rejected",
    await q(`UPDATE bookings SET kept_revenue = -1 WHERE ownerrez_id = 'old-1'`).then(() => "accepted", () => "rejected"))
  check("booking_type only booking or owner", "rejected accepted",
    `${await q(`UPDATE bookings SET booking_type = 'block' WHERE ownerrez_id = 'old-1'`).then(() => "accepted", () => "rejected")} ${await q(`UPDATE bookings SET booking_type = 'owner' WHERE ownerrez_id = 'old-2'`).then(() => "accepted", () => "rejected")}`)

  const viewCols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'visible_bookings'`)).map(r => r.column_name)
  check("visible_bookings shows the new columns", "true", ["booking_type", "kept_revenue", "charges", "tax_total", "other_fees"].every(c => viewCols.includes(c)))
  const viewDef = (await q(`SELECT reloptions FROM pg_class WHERE relname = 'visible_bookings'`))[0]?.reloptions
  check("visible_bookings stays security_invoker", "security_invoker=true", viewDef)

  // Upsert mapped rows twice, the way the sync and backfill do, then compare what Postgres returns
  const rows = mapBookings([
    booking({ id: 501 }),
    booking({ id: 502, status: "canceled", charges: AIRBNB_CHARGES, total_amount: 433.8, total_paid: 669.8, total_refunded: 236 }),
    booking({ id: 503, type: "owner", total_amount: 0, charges: [] }),
    booking({ id: 504, property_id: 102 }),
  ], new Map([["101", P1], ["102", "00000000-0000-0000-0000-000000000002"]])).rows
  const upsert = async () => {
    for (const r of rows) {
      const vals = BOOKING_FIELDS.map(f => (f === "charges" ? JSON.stringify(r[f]) : r[f]))
      await q(`INSERT INTO bookings (${BOOKING_FIELDS.join(",")}) VALUES (${BOOKING_FIELDS.map((_, i) => `$${i + 1}`).join(",")})
               ON CONFLICT (ownerrez_id) DO UPDATE SET ${BOOKING_FIELDS.filter(f => f !== "ownerrez_id").map(f => `${f} = EXCLUDED.${f}`).join(", ")}`, vals)
    }
  }
  await upsert(); await upsert()
  check("upsert twice -> still one row each", 4, (await q(`SELECT count(*)::int AS n FROM bookings WHERE ownerrez_id IN ('501','502','503','504')`))[0].n)
  const back = new Map((await q(`SELECT ${BOOKING_FIELDS.join(",")} FROM bookings WHERE ownerrez_id IN ('501','502','503','504')`)).map(r => [r.ownerrez_id, r]))
  const again = planChanges(back, rows)
  check("after writing, a re-run plans nothing (real Postgres types)", "0 0 4", `${again.inserts.length} ${again.updates.length} ${again.unchanged}`)
  const c = back.get("502")
  check("stored cancelled booking", "cancelled 433.80 200.00 -236.00 669.80 236.00", `${c.status} ${c.kept_revenue} ${c.cleaning_fee} ${c.other_fees} ${c.total_paid} ${c.total_refunded}`)
  check("hidden listing's booking stays out of visible_bookings", "501,502,503",
    (await q(`SELECT ownerrez_id FROM visible_bookings WHERE ownerrez_id IN ('501','502','503','504') ORDER BY 1`)).map(r => r.ownerrez_id).join(","))
}

async function main() {
  typesAndStatuses()
  moneyFields()
  await paging()
  idempotency()
  await migration()
  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-ownerrez-sync: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
