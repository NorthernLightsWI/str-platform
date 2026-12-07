// Run: npx tsx scripts/check-ownerrez-sync-schedule.ts
//
// OwnerRez sync every 30 minutes (migration 20261207000001_ownerrez_sync_schedule.sql, lib/sync/ownerrez.ts):
//   1. the migration on throwaway Postgres (PGlite, with pg_cron / pg_net / Vault stand-ins, as in
//      check-thermostat-scheduler.ts): the job, the signed request, no secret anywhere, 'skipped' allowed,
//      one running OwnerRez sync at a time, old 'running' rows closed, safe to apply twice
//   2. runOwnerRezSync on an in-memory database with OwnerRez replaced by fixtures:
//      the overlap guard (skipped run logged as skipped, nothing read or written), a crashed run not blocking,
//      a failed run and a 429 not advancing the "changed since" point, and the daily missing-bookings
//      report (report only, once a day, a failure there never fails the sync)
//   3. the route accepts the signed pg_cron call and refuses unsigned ones
// No network: no Supabase, no OwnerRez.

import { execSync } from "child_process"
import { createHmac } from "crypto"
import { existsSync, mkdirSync, readFileSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { FakeSupabase } from "./lib/fake-supabase"

const PGLITE  = "0.4.0"
const ROOT    = join(__dirname, "..")
const read    = (f: string) => readFileSync(join(ROOT, "supabase/migrations", f), "utf8").replace(/\r\n/g, "\n")
const SCHED   = read("20261129000004_thermostat_scheduler.sql")
const MIG     = read("20261207000001_ownerrez_sync_schedule.sql")
const SECRET  = "0123456789abcdef".repeat(4)

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

// ── 1. Migration ────────────────────────────────────────────────────────────
async function migration() {
  const dir  = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const dist = join(dir, "node_modules/@electric-sql/pglite/dist")
  if (!existsSync(join(dist, "index.js"))) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" })
  }
  const { PGlite }   = await import(pathToFileURL(join(dist, "index.js")).href)
  const { pgcrypto } = await import(pathToFileURL(join(dist, "contrib/pgcrypto.js")).href)
  const db = new PGlite({ extensions: { pgcrypto } })
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE ROLE supabase_admin NOLOGIN; CREATE ROLE supabase_functions_admin NOLOGIN;
    DO $f$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN CREATE ROLE postgres NOLOGIN; END IF;
      EXECUTE format('GRANT CREATE ON DATABASE %I TO postgres, supabase_admin', current_database());
    END $f$;
    CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
    GRANT USAGE ON SCHEMA extensions TO PUBLIC;
    CREATE SCHEMA vault;
    CREATE TABLE vault.secrets (name text, secret text);
    CREATE VIEW vault.decrypted_secrets AS SELECT name, secret AS decrypted_secret FROM vault.secrets;
    GRANT USAGE ON SCHEMA vault TO postgres; GRANT SELECT ON vault.decrypted_secrets TO postgres;
    CREATE SCHEMA cron;
    CREATE TABLE cron.job (jobid bigserial, schedule text, command text, active boolean DEFAULT true, jobname text UNIQUE);
    CREATE FUNCTION cron.schedule(n text, s text, c text) RETURNS bigint LANGUAGE sql SECURITY DEFINER AS
      $f$ INSERT INTO cron.job (jobname, schedule, command) VALUES (n, s, c)
          ON CONFLICT (jobname) DO UPDATE SET schedule = s, command = c RETURNING jobid $f$;
    GRANT USAGE ON SCHEMA cron TO postgres; GRANT ALL ON ALL TABLES IN SCHEMA cron TO postgres;
    SET ROLE supabase_admin;
    CREATE SCHEMA net;
    CREATE UNLOGGED TABLE net.http_request_queue (id bigserial, method text, url text, headers jsonb, body bytea, timeout_milliseconds int);
    CREATE UNLOGGED TABLE net._http_response (id bigint, status_code int, content text, created timestamptz DEFAULT now());
    CREATE FUNCTION net.http_post(url text, body jsonb DEFAULT '{}', params jsonb DEFAULT '{}', headers jsonb DEFAULT '{}', timeout_milliseconds int DEFAULT 2000)
      RETURNS bigint LANGUAGE sql AS
      $f$ INSERT INTO net.http_request_queue (method, url, headers, body, timeout_milliseconds)
          VALUES ('POST', url, headers, convert_to(body::text, 'UTF8'), timeout_milliseconds) RETURNING id $f$;
    GRANT USAGE ON SCHEMA net TO PUBLIC; GRANT ALL ON ALL TABLES IN SCHEMA net TO PUBLIC; GRANT ALL ON ALL SEQUENCES IN SCHEMA net TO PUBLIC;
    RESET ROLE;

    -- sync_log exactly as in the initial schema
    CREATE TABLE public.sync_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), property_id UUID, sync_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'success', 'error')),
      records_synced INTEGER, records_failed INTEGER, error_message TEXT, started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ,
      metadata JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    ALTER TABLE public.sync_log OWNER TO postgres; GRANT ALL ON SCHEMA public TO postgres;   -- as on Supabase
    INSERT INTO public.sync_log (sync_type, status, started_at) VALUES ('full', 'running', now() - interval '3 days'), ('full', 'success', now() - interval '1 day');
  `)
  await db.query("INSERT INTO vault.secrets VALUES ('thermostat_cron_secret', $1)", [SECRET])
  const apply = async (sql: string) => {
    await db.exec("SET ROLE postgres")
    try { await db.exec(sql.replace(/CREATE EXTENSION[^;]*;/gi, "")) } finally { await db.exec("RESET ROLE") }
  }
  await apply(SCHED)
  await apply(MIG)

  const jobs = (await db.query("SELECT jobname, schedule, command FROM cron.job ORDER BY jobname")).rows
  const job  = jobs.find((j: any) => j.jobname === "ownerrez-sync")
  check("migration", "job ownerrez-sync at :12 and :42", "12,42 * * * *", job?.schedule)
  check("migration", "job calls the signed helper", "SELECT thermostat_private.call_endpoint('/api/sync/ownerrez')", job?.command)
  check("migration", "thermostat jobs untouched", 4, jobs.filter((j: any) => j.jobname.startsWith("thermostat-")).length)

  await db.exec("SET ROLE postgres"); await db.exec("SELECT thermostat_private.call_endpoint('/api/sync/ownerrez')"); await db.exec("RESET ROLE")
  const req = (await db.query("SELECT url, headers, timeout_milliseconds FROM net.http_request_queue ORDER BY id DESC LIMIT 1")).rows[0]
  const ts  = req?.headers?.["x-thermostat-timestamp"]
  check("migration", "request: POST to the sync route", "https://fcch-str.vercel.app/api/sync/ownerrez", req?.url)
  check("migration", "request: valid signature of <timestamp>./api/sync/ownerrez", createHmac("sha256", SECRET).update(`${ts}./api/sync/ownerrez`).digest("hex"), req?.headers?.["x-thermostat-signature"])
  check("migration", "no secret in jobs or queue", false, JSON.stringify(jobs).includes(SECRET) || JSON.stringify((await db.query("SELECT * FROM net.http_request_queue")).rows).includes(SECRET))
  const other = await db.exec("SET ROLE postgres").then(() => db.exec("SELECT thermostat_private.call_endpoint('/api/sync/reviews')")).then(() => "allowed", (e: Error) => /path not allowed/.test(e.message) ? "refused" : e.message).finally(() => db.exec("RESET ROLE"))
  check("migration", "other paths still refused", "refused", other)

  const st = (await db.query("SELECT status, error_message FROM sync_log WHERE sync_type = 'full' ORDER BY started_at")).rows
  check("migration", "an old 'running' row is closed", "error abandoned: never finished", `${st[0].status} ${st[0].error_message}`)
  await db.exec("INSERT INTO sync_log (sync_type, status) VALUES ('full', 'skipped')")
  check("migration", "'skipped' is allowed", 1, (await db.query("SELECT 1 FROM sync_log WHERE status = 'skipped'")).rows.length)
  const bad = await db.exec("INSERT INTO sync_log (sync_type, status) VALUES ('full', 'bogus')").then(() => "accepted", () => "refused")
  check("migration", "unknown status still refused", "refused", bad)
  await db.exec("INSERT INTO sync_log (sync_type, status, started_at) VALUES ('full', 'running', now())")
  const second = await db.exec("INSERT INTO sync_log (sync_type, status, started_at) VALUES ('full', 'running', now())").then(() => "accepted", (e: any) => e.code ?? e.message)
  check("migration", "a second running OwnerRez sync is refused (unique violation)", "23505", second)
  const others = await db.exec("INSERT INTO sync_log (sync_type, status) VALUES ('reviews', 'running'), ('reviews', 'running')").then(() => "accepted", () => "refused")
  check("migration", "other sync types are not limited", "accepted", others)
  await db.exec("UPDATE sync_log SET status = 'success' WHERE sync_type = 'full' AND status = 'running'")
  await db.exec("UPDATE cron.job SET schedule = '0 * * * *' WHERE jobname = 'ownerrez-sync'")
  const again = await apply(MIG).then(() => "ok", (e: Error) => e.message)
  check("migration", "applies twice; an edited job is left alone", "ok 0 * * * * 5", `${again} ${(await db.query("SELECT schedule FROM cron.job WHERE jobname = 'ownerrez-sync'")).rows[0]?.schedule} ${(await db.query("SELECT 1 FROM cron.job")).rows.length}`)
  await db.close()
}

// ── 2. The sync run ─────────────────────────────────────────────────────────
type Resp = { status?: number; body?: unknown; headers?: Record<string, string> }
let fake = new FakeSupabase()
let calls: string[] = []
let responder: (url: URL) => Resp = () => ({ body: { items: [] } })

// The in-memory database, plus what Postgres does for sync_log: the one-running index and insert().select().single().
function client() {
  return {
    from(name: string) {
      const q = fake.from(name)
      if (name !== "sync_log") return q
      const insert = q.insert
      q.insert = (payload: any) => {
        const rows = Array.isArray(payload) ? payload : [payload]
        const clash = rows.some(r => r.sync_type === "full" && r.status === "running") && fake.rows("sync_log").some(r => r.sync_type === "full" && r.status === "running")
        const result: Promise<any> = clash
          ? Promise.resolve({ data: null, error: { code: "23505", message: 'duplicate key value violates unique constraint "sync_log_one_running_ownerrez"' } })
          : Promise.resolve(insert(rows.map(r => ({ created_at: new Date().toISOString(), ...r }))))   // the column default
        const one = { then: (ok: any, bad: any) => result.then(r => ({ data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error })).then(ok, bad) }
        return { select: () => ({ single: () => one }), then: (ok: any, bad: any) => result.then(ok, bad) }
      }
      return q
    },
  }
}

function seed() {
  fake = new FakeSupabase(); calls = []
  for (const [key, value] of [["ownerrez_email", "test@example.com"], ["ownerrez_api_token", "pt_test"], ["ownerrez_owner_id", "owner-1"]]) fake.add("app_settings", { key, value })
}

const OR_PROPS   = { items: [{ id: 101, name: "Unit", external_name: "Unit", active: true, is_snoozed: false, address: {} }] }
const orBooking  = (id: number, arrival: string, departure: string, status = "active") =>
  ({ id, property_id: 101, arrival, departure, type: "booking", status, total_amount: 100, guest: { first_name: "G", last_name: "H" } })

function stubFetch() {
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input))
    calls.push(`${url.pathname}${url.searchParams.has("since_utc") ? " since=" + url.searchParams.get("since_utc") : ""}${url.searchParams.has("from") ? " window" : ""}`)
    const r = url.pathname.endsWith("/properties") ? { body: OR_PROPS } : responder(url)
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers })
  }) as typeof fetch
}

const logRows = (type = "full") => fake.rows("sync_log").filter(r => r.sync_type === type)
const sinceOf = () => [...calls].reverse().find(c => c.includes("since="))?.split("since=")[1] ?? "none"

async function syncRuns() {
  const req = createRequire(join(ROOT, "package.json"))
  const admin = req.resolve(join(ROOT, "lib/supabase/admin.ts"))
  req.cache[admin] = { id: admin, filename: admin, loaded: true, exports: { createAdminClient: () => client() } } as any
  stubFetch()
  const { runOwnerRezSync } = await import("../lib/sync/ownerrez")
  const { FULL_HISTORY_SINCE, MISSING_CHECK_TYPE } = await import("../lib/sync/ownerrez-bookings")
  const { OwnerRezRateLimitError } = await import("../lib/integrations/ownerrez")
  const run = () => runOwnerRezSync().then(r => r, (e: unknown) => e)
  const quiet = console.error, warn = console.warn
  const logged: string[] = []
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")) }
  console.warn  = (...a: unknown[]) => { logged.push(a.map(String).join(" ")) }

  // a) First run: full history, success; the window check runs and finds nothing missing
  seed()
  responder = url => url.searchParams.has("from")
    ? { body: { items: [orBooking(1, "2027-01-10", "2027-01-12")] } }
    : { body: { items: [orBooking(1, "2027-01-10", "2027-01-12")] } }
  let r: any = await run()
  check("sync", "first run: reads full history", FULL_HISTORY_SINCE, sinceOf())
  check("sync", "first run: success", "success", logRows()[0]?.status)
  check("missing", "first run: daily check ran, nothing missing", "success 0", `${logRows(MISSING_CHECK_TYPE)[0]?.status} ${r?.missingCheck?.missing}`)
  const firstStart = logRows()[0]?.started_at

  // b) Second run: changed since the first start minus an hour; the daily check does not repeat
  r = await run()
  check("sync", "next run: since = last success start minus 1 hour", new Date(Date.parse(firstStart) - 3_600_000).toISOString(), sinceOf())
  check("missing", "check runs at most once a day", 1, logRows(MISSING_CHECK_TYPE).length)

  // c) A run in progress: this one is skipped, logged as skipped, reads and writes nothing
  const running = fake.add("sync_log", { sync_type: "full", status: "running", started_at: new Date(Date.now() - 60_000).toISOString() })
  const before = calls.length, bookingsBefore = fake.rows("bookings").length
  r = await run()
  check("lock", "overlapping run returns skipped", true, r?.skipped)
  check("lock", "skipped run logged as 'skipped', not 'error'", "skipped another sync was running", `${logRows().at(-1)?.status} ${logRows().at(-1)?.metadata?.reason}`)
  check("lock", "skipped run calls OwnerRez 0 times and writes no bookings", "0 0", `${calls.length - before} ${fake.rows("bookings").length - bookingsBefore}`)
  check("lock", "the running run is left alone", "running", running.status)
  check("lock", "no error logged for a skip", 0, logRows().filter(x => x.status === "error").length)

  // d) A crashed run (running for 11 minutes) does not block: it is closed and the sync goes ahead
  running.started_at = new Date(Date.now() - 11 * 60_000).toISOString()
  r = await run()
  check("lock", "a run stuck over 10 minutes is closed as abandoned", "error abandoned: no finish within 10 minutes", `${running.status} ${running.error_message}`)
  check("lock", "and the new run succeeds", "success", logRows().at(-1)?.status)
  const lastOkStart = logRows().filter(x => x.status === "success").at(-1)?.started_at

  // e) A failed run (OwnerRez 500 on bookings) does not advance the "changed since" point
  responder = () => ({ status: 500, body: { message: "boom" } })
  r = await run()
  check("cursor", "failed run logged as error", "error", logRows().at(-1)?.status)
  responder = () => ({ body: { items: [] } })
  r = await run()
  check("cursor", "after a failure the next run re-reads from the last success", new Date(Date.parse(lastOkStart) - 3_600_000).toISOString(), sinceOf())

  // f) A 429 stops cleanly: one request, a rate-limit error, error row, cursor not advanced
  const okStart = logRows().filter(x => x.status === "success").at(-1)?.started_at
  let n429 = 0
  responder = () => { n429++; return { status: 429, body: { code: "rate_limited" }, headers: { "Retry-After": "300" } } }
  r = await run()
  check("cursor", "429: stops with a rate-limit error after one request", "true 1", `${r instanceof OwnerRezRateLimitError} ${n429}`)
  check("cursor", "429: logged as error, running slot released", "error 0", `${logRows().at(-1)?.status} ${logRows().filter(x => x.status === "running").length}`)
  responder = () => ({ body: { items: [] } })
  await run()
  check("cursor", "after a 429 the next run re-reads from the last success", new Date(Date.parse(okStart) - 3_600_000).toISOString(), sinceOf())

  // g) Missing bookings: one of ours is gone from OwnerRez (deleted there); report only, nothing changed
  seed()
  fake.add("properties", { id: "p1", ownerrez_id: "101" })
  const pastDay = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10)
  responder = url => url.searchParams.has("from")
    ? { body: { items: [orBooking(1, pastDay(5), pastDay(8)), orBooking(3, pastDay(20), pastDay(22), "canceled")] } }
    : { body: { items: [] } }
  fake.add("bookings", { id: "b1", ownerrez_id: "1", property_id: "p1", arrival: pastDay(5), departure: pastDay(8), status: "confirmed", is_block: false })
  fake.add("bookings", { id: "b2", ownerrez_id: "2", property_id: "p1", arrival: pastDay(10), departure: pastDay(12), status: "confirmed", is_block: false })   // deleted in OwnerRez
  fake.add("bookings", { id: "b3", ownerrez_id: "3", property_id: "p1", arrival: pastDay(20), departure: pastDay(22), status: "cancelled", is_block: false })
  fake.add("bookings", { id: "b4", ownerrez_id: "4", property_id: "p1", arrival: pastDay(-20), departure: pastDay(-15), status: "confirmed", is_block: false }) // past
  const snapshot = JSON.stringify(fake.rows("bookings"))
  r = await run()
  const chk = logRows(MISSING_CHECK_TYPE)[0]
  check("missing", "reports the booking OwnerRez no longer has", "b2/2", (chk?.metadata?.missing ?? []).map((m: any) => `${m.booking_id}/${m.ownerrez_id}`).join(","))
  check("missing", "cancelled and past bookings are not reported", 1, chk?.records_failed)
  check("missing", "report only: no booking changed or deleted", true, JSON.stringify(fake.rows("bookings")) === snapshot)
  check("missing", "the window is read with from/to", true, calls.some(c => c.includes("window")))
  check("missing", "logged as a warning", true, logged.some(l => l.includes("no longer in OwnerRez")))

  // h) The check failing never fails the sync
  seed()
  responder = url => url.searchParams.has("from") ? { status: 500, body: {} } : { body: { items: [] } }
  r = await run()
  check("missing", "check fails: sync still success", "success", logRows()[0]?.status)
  check("missing", "check fails: its own error row", "error", logRows(MISSING_CHECK_TYPE)[0]?.status)

  console.error = quiet; console.warn = warn
}

// ── 3. The route ────────────────────────────────────────────────────────────
async function route() {
  process.env.THERMOSTAT_CRON_SECRET = SECRET
  process.env.SYNC_SECRET = "manual-" + SECRET
  const req = createRequire(join(ROOT, "package.json"))
  const sync = req.resolve(join(ROOT, "lib/sync/ownerrez.ts"))
  let ran = 0
  req.cache[sync] = { id: sync, filename: sync, loaded: true, exports: { runOwnerRezSync: async () => { ran++; return { propertiesSynced: 0, bookingsSynced: 0 } } } } as any
  for (const k of Object.keys(req.cache)) if (k.includes(join("app", "api", "sync", "ownerrez"))) delete req.cache[k]
  const { POST } = await import("../app/api/sync/ownerrez/route")
  const url = "https://fcch-str.vercel.app/api/sync/ownerrez"
  const ts  = String(Math.floor(Date.now() / 1000))
  const sig = createHmac("sha256", SECRET).update(`${ts}./api/sync/ownerrez`).digest("hex")
  const signed = await POST(new Request(url, { method: "POST", headers: { "x-thermostat-timestamp": ts, "x-thermostat-signature": sig } }))
  check("route", "signed pg_cron call runs the sync", "200 1", `${signed.status} ${ran}`)
  const forged = await POST(new Request(url, { method: "POST", headers: { "x-thermostat-timestamp": ts, "x-thermostat-signature": "0".repeat(64) } }))
  check("route", "bad signature refused", "401 1", `${forged.status} ${ran}`)
  const old = String(Math.floor(Date.now() / 1000) - 600)
  const stale = await POST(new Request(url, { method: "POST", headers: { "x-thermostat-timestamp": old, "x-thermostat-signature": createHmac("sha256", SECRET).update(`${old}./api/sync/ownerrez`).digest("hex") } }))
  check("route", "a 10-minute-old signature refused", "401 1", `${stale.status} ${ran}`)
  const manual = await POST(new Request(url, { method: "POST", headers: { authorization: `Bearer manual-${SECRET}` } }))
  check("route", "manual SYNC_SECRET call still works", "200 2", `${manual.status} ${ran}`)
  check("config", "daily Vercel cron kept as a backup", true, readFileSync(join(ROOT, "vercel.json"), "utf8").includes('"/api/sync/ownerrez"'))
}

async function main() {
  await migration()
  await syncRuns()
  await route()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-ownerrez-sync-schedule: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
