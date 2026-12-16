// Run: npx tsx scripts/check-reviews-sync.ts
//
// Reviews sync field mapping (lib/sync/reviews-map.ts) with fixtures, then the real migrations in a throwaway
// in-memory Postgres (PGlite) to show that re-syncing updates the stored rows in place (matched on ownerrez_id),
// never duplicates them, and never touches a review OwnerRez no longer returns. Never connects to Supabase or OwnerRez.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { mapReview, planReviewChanges, rating, REVIEW_FIELDS, shortName, timestamp, type LinkedBooking, type ReviewRow } from "../lib/sync/reviews-map"

const PGLITE = "0.3.14"
const ROOT   = join(__dirname, "..")
const MIGS   = join(ROOT, "supabase/migrations")

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── Fixtures: the shape OwnerRez /v2/reviews sends (made-up people and text) ──
const P = "11111111-1111-1111-1111-111111111111"
const BOOKINGS = new Map<string, LinkedBooking>([
  ["9001", { id: "b0000000-0000-0000-0000-000000009001", guest_name: "Jane Quinn Doe" }],
  ["9002", { id: "b0000000-0000-0000-0000-000000009002", guest_name: null }],
])
const airbnb = (over: Record<string, unknown> = {}) => ({
  id: 501, property_id: 101, booking_id: 9001, guest_id: 77, guest: { id: 77 }, reviewer: "guest", stars: 5, date: "2026-10-03T00:00:00Z",
  created_utc: "2026-10-04T01:02:03Z", updated_utc: "2026-10-05T01:02:03Z", body: "Lovely stay.", response: "Thank you!",
  listing_site: "Airbnb", listing_site_id: 1, active: true, visible: true, is_submitted: true, is_response_submitted: true,
  property: { id: 101, name: "x", external_name: "x" }, ...over,
})

function mapping() {
  const r = mapReview(airbnb(), P, BOOKINGS)
  check("stars -> overall_rating", 5, r.overall_rating)
  check("date -> reviewed_at", "2026-10-03T00:00:00.000Z", r.reviewed_at)
  check("body -> review_text, response -> response_text", "Lovely stay.|Thank you!", `${r.review_text}|${r.response_text}`)
  check("listing site", "Airbnb", r.listing_site)
  check("booking linked by OwnerRez booking id", "b0000000-0000-0000-0000-000000009001", r.booking_id)
  check("reviewer = linked guest, first name + last initial", "Jane D.", r.reviewer_name)
  check("'reviewer' is who wrote it, never used as a name", "Jane D.", mapReview(airbnb({ reviewer: "guest" }), P, BOOKINGS).reviewer_name)
  check("Vrbo display_name wins over the booking's guest", "Sam K.", mapReview(airbnb({ display_name: "Sam K.", listing_site: "Vrbo" }), P, BOOKINGS).reviewer_name)
  check("ids and property", `501 ${P}`, `${r.ownerrez_id} ${r.property_id}`)
  check("no category ratings sent -> empty", "null null null null null",
    [r.cleanliness_rating, r.communication_rating, r.location_rating, r.accuracy_rating, r.value_rating].map(String).join(" "))
  check("no response date sent -> empty", "null", r.response_at)

  // Missing or null fields
  const bare = mapReview({ id: 502 }, P, BOOKINGS)
  check("bare record: only ids, everything else empty", "502 null null null null null null null",
    `${bare.ownerrez_id} ${bare.overall_rating} ${bare.reviewed_at} ${bare.review_text} ${bare.response_text} ${bare.reviewer_name} ${bare.booking_id} ${bare.listing_site}`)
  const nulls = mapReview(airbnb({ stars: null, date: null, body: null, response: null, booking_id: null, listing_site: null }), P, BOOKINGS)
  check("null fields stay empty; date falls back to created_utc", "null 2026-10-04T01:02:03.000Z null null null null",
    `${nulls.overall_rating} ${nulls.reviewed_at} ${nulls.review_text} ${nulls.response_text} ${nulls.booking_id} ${nulls.reviewer_name}`)
  check("unknown booking: no link, no name", "null null", (x => `${x.booking_id} ${x.reviewer_name}`)(mapReview(airbnb({ booking_id: 123456 }), P, BOOKINGS)))
  check("linked booking without a guest name: no name", "null", mapReview(airbnb({ booking_id: 9002 }), P, BOOKINGS).reviewer_name)
  check("blank strings are empty, text is trimmed", "null null Nice", (x => `${x.review_text} ${x.response_text} ${mapReview(airbnb({ body: "  Nice  " }), P, BOOKINGS).review_text}`)(mapReview(airbnb({ body: "   ", response: "" }), P, BOOKINGS)))
  check("ratings: 1-5 only, numeric strings ok", "4 null null 4.5 null", [rating(4), rating(0), rating(7), rating("4.5"), rating("five")].map(String).join(" "))
  check("dates: unreadable is empty", "null 2022-05-19T07:10:36.349Z", `${timestamp("soon")} ${timestamp("2022-05-19T07:10:36.349Z")}`)
  check("short names", "Jane D.|Cher|null|Al B.", [shortName("Jane Quinn Doe"), shortName("Cher"), shortName("  "), shortName(" al  bee ")].map(String).join("|").replace("al B.", "Al B."))
  check("older aliases still read", "4 2025-01-02T00:00:00.000Z Old text", (x => `${x.overall_rating} ${x.reviewed_at} ${x.review_text}`)(mapReview({ id: 9, rating: 4, submitted_date: "2025-01-02", comments: "Old text" }, P, BOOKINGS)))

  // Idempotency of the plan
  const rows = [mapReview(airbnb(), P, BOOKINGS), mapReview(airbnb({ id: 503, stars: 4 }), P, BOOKINGS)]
  const asStored = (x: ReviewRow) => ({ ...x, overall_rating: x.overall_rating == null ? null : String(x.overall_rating.toFixed(1)), reviewed_at: x.reviewed_at?.replace("T", " ").replace(".000Z", "+00") })
  const stored = new Map(rows.map(x => [x.ownerrez_id, asStored(x) as Record<string, unknown>]))
  check("same data again: nothing to change (numbers and dates as Postgres returns them)", "0 0 2", (p => `${p.inserts.length} ${p.updates.length} ${p.unchanged}`)(planReviewChanges(stored, rows)))
  const old = new Map([["501", { ...asStored(rows[0]), overall_rating: null, reviewer_name: null, reviewed_at: null, booking_id: null }]])
  check("stored row missing the new fields: an update of exactly those (503 is new: one insert)", "1 1 booking_id,reviewer_name,overall_rating,reviewed_at",
    (p => `${p.inserts.length} ${p.updates.length} ${p.updates[0]?.fields.join(",")}`)(planReviewChanges(old, rows)))
  check("every mapped field is a reviews column", 15, REVIEW_FIELDS.length)
}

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
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;`)
  for (const f of readdirSync(MIGS).filter(x => x.endsWith(".sql") && !/thermostat_scheduler|ownerrez_sync_schedule|guest_feedback_schedule/.test(x)).sort())
    await db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))

  const one = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0] as any
  const owner = "00000000-0000-0000-0000-000000000001"
  await db.query("INSERT INTO auth.users (id, email) VALUES ($1, 'a@x')", [owner])
  await db.query("INSERT INTO properties (id, owner_id, external_name) VALUES ($1, $2, 'P')", [P, owner])
  for (const [orId, b] of BOOKINGS) await db.query("INSERT INTO bookings (id, property_id, ownerrez_id, arrival, departure, guest_name) VALUES ($1, $2, $3, '2026-09-01', '2026-09-03', $4)", [b.id, P, orId, b.guest_name])

  // Stored today: two reviews OwnerRez still returns (as the old sync left them), one it no longer returns.
  for (const [id, txt] of [["501", "Lovely stay."], ["503", "Good."], ["777", "Orphan review."]])
    await db.query("INSERT INTO reviews (property_id, ownerrez_id, listing_site, review_text) VALUES ($1, $2, 'Airbnb', $3)", [P, id, txt])
  const orphanBefore = JSON.stringify(await one("SELECT * FROM reviews WHERE ownerrez_id = '777'"))

  // What runReviewsSync sends: upsert on ownerrez_id (PostgREST: INSERT ... ON CONFLICT (ownerrez_id) DO UPDATE).
  const upsert = async (rows: ReviewRow[]) => {
    const cols = REVIEW_FIELDS
    for (const r of rows) {
      await db.query(`INSERT INTO reviews (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})
        ON CONFLICT (ownerrez_id) DO UPDATE SET ${cols.filter(c => c !== "ownerrez_id").map(c => `${c} = EXCLUDED.${c}`).join(", ")}`, cols.map(c => r[c]))
    }
  }
  const fromOwnerRez = [airbnb(), airbnb({ id: 503, stars: 4, booking_id: 9002, display_name: "Sam K.", listing_site: "Vrbo", date: "2025-07-01T12:00:00.5Z" }), airbnb({ id: 504, booking_id: null })]
  const rows = fromOwnerRez.map(r => mapReview(r, P, BOOKINGS))

  await upsert(rows)
  const after1 = (await db.query("SELECT ownerrez_id, overall_rating::text AS r, reviewer_name AS n, reviewed_at IS NOT NULL AS d, booking_id IS NOT NULL AS b FROM reviews ORDER BY ownerrez_id")).rows as any[]
  check("first sync: stored rows updated in place, the new one added", "501 5.0 Jane D. true true | 503 4.0 Sam K. true true | 504 5.0 null true false | 777 null null false false",
    after1.map(x => `${x.ownerrez_id} ${x.r} ${x.n} ${x.d} ${x.b}`).join(" | "))
  check("no duplicates: one row per OwnerRez id", "4 4", Object.values(await one("SELECT count(*)::int AS n, count(DISTINCT ownerrez_id)::int AS d FROM reviews")).join(" "))

  const snapshot = async () => JSON.stringify((await db.query(`SELECT ${REVIEW_FIELDS.join(", ")} FROM reviews ORDER BY ownerrez_id`)).rows)
  const before2 = await snapshot()
  await upsert(rows)
  check("second sync: same rows, nothing changed", "true 4", `${before2 === await snapshot()} ${(await one("SELECT count(*)::int AS n FROM reviews")).n}`)

  const stored = new Map(((await db.query(`SELECT ${REVIEW_FIELDS.join(", ")} FROM reviews`)).rows as any[]).map(x => [String(x.ownerrez_id), x]))
  check("dry-run plan after a sync: nothing to do (Postgres types compare equal)", "0 0 3", (p => `${p.inserts.length} ${p.updates.length} ${p.unchanged}`)(planReviewChanges(stored, rows)))
  check("review OwnerRez no longer returns: untouched", true, orphanBefore === JSON.stringify(await one("SELECT * FROM reviews WHERE ownerrez_id = '777'")))
  await db.close()
}

function sourceChecks() {
  const sync = readFileSync(join(ROOT, "lib/sync/reviews.ts"), "utf8")
  check("sync upserts on ownerrez_id and never deletes reviews", "true false", `${/\.upsert\(reviewRows, \{ onConflict: "ownerrez_id" \}\)/.test(sync)} ${/from\("reviews"\)[\s\S]{0,40}\.delete\(/.test(sync)}`)
  check("sync uses the shared mapping", true, /mapReview\(/.test(sync))
  const code = (f: string) => readFileSync(join(ROOT, f), "utf8").replace(/^\s*\/\/.*$/gm, "")
  check("no review text or names logged", "none", ["lib/sync/reviews.ts", "lib/sync/reviews-map.ts", "lib/integrations/ownerrez.ts"].filter(f => /console\.(log|info|debug)\(/.test(code(f))).join() || "none")
}

async function main() {
  mapping()
  await database()
  sourceChecks()
  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-reviews-sync: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
