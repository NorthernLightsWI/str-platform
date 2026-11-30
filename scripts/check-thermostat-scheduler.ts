// Run: npx tsx scripts/check-thermostat-scheduler.ts
//
// Applies the scheduler migration to throwaway in-memory Postgres databases (PGlite). pgcrypto is
// the real extension; pg_cron, pg_net and Vault do not exist there, so they are small stand-ins
// with the same tables, functions and default grants. Never connects to Supabase or the app.
// PGlite is installed into the OS temp folder on first use.

import { execSync } from "child_process"
import { createHmac } from "crypto"
import { existsSync, mkdirSync, readFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { authorizeCaller } from "../lib/thermostat/endpoint-auth"

const PGLITE = "0.4.0"
const ROOT   = join(__dirname, "..")
const MIG    = readFileSync(join(ROOT, "supabase/migrations/20261129000004_thermostat_scheduler.sql"), "utf8").replace(/\r\n/g, "\n")
const STATUS = readFileSync(join(ROOT, "docs/thermostat-scheduler-status.sql"), "utf8")
const SECRET = "0123456789abcdef".repeat(4)
const PATHS  = ["reconcile", "alerts-evaluate", "poll", "cleanup"].map(p => `/api/thermostats/${p}`)

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

async function load(): Promise<{ PGlite: any; pgcrypto: any }> {
  const dir  = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const dist = join(dir, "node_modules/@electric-sql/pglite/dist")
  if (!existsSync(join(dist, "index.js"))) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" })
  }
  const { PGlite }   = await import(pathToFileURL(join(dist, "index.js")).href)
  const { pgcrypto } = await import(pathToFileURL(join(dist, "contrib/pgcrypto.js")).href)
  return { PGlite, pgcrypto }
}

/** owner = may revoke on net (plain Postgres); otherwise like Supabase, where supabase_admin owns it. */
async function database(lib: { PGlite: any; pgcrypto: any }, owner: boolean, secret: string | null) {
  const db = new lib.PGlite({ extensions: { pgcrypto: lib.pgcrypto } })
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
    CREATE TABLE cron.job_run_details (jobid bigint, runid bigserial, status text, return_message text, start_time timestamptz DEFAULT now());
    CREATE FUNCTION cron.schedule(n text, s text, c text) RETURNS bigint LANGUAGE sql SECURITY DEFINER AS
      $f$ INSERT INTO cron.job (jobname, schedule, command) VALUES (n, s, c)
          ON CONFLICT (jobname) DO UPDATE SET schedule = s, command = c RETURNING jobid $f$;
    CREATE FUNCTION cron.unschedule(n text) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS
      $f$ DELETE FROM cron.job WHERE jobname = n RETURNING true $f$;
    GRANT USAGE ON SCHEMA cron TO postgres; GRANT ALL ON ALL TABLES IN SCHEMA cron TO postgres;

    SET ROLE ${owner ? "postgres" : "supabase_admin"};
    CREATE SCHEMA net;
    CREATE UNLOGGED TABLE net.http_request_queue (id bigserial, method text, url text, headers jsonb, body bytea, timeout_milliseconds int);
    CREATE UNLOGGED TABLE net._http_response (id bigint, status_code int, content_type text, headers jsonb, content text, timed_out boolean, error_msg text, created timestamptz DEFAULT now());
    CREATE FUNCTION net.http_post(url text, body jsonb DEFAULT '{}', params jsonb DEFAULT '{}', headers jsonb DEFAULT '{}', timeout_milliseconds int DEFAULT 2000)
      RETURNS bigint LANGUAGE sql AS
      $f$ INSERT INTO net.http_request_queue (method, url, headers, body, timeout_milliseconds)
          VALUES ('POST', url, headers, convert_to(body::text, 'UTF8'), timeout_milliseconds) RETURNING id $f$;
    GRANT USAGE ON SCHEMA net TO PUBLIC; GRANT ALL ON ALL TABLES IN SCHEMA net TO PUBLIC; GRANT ALL ON ALL SEQUENCES IN SCHEMA net TO PUBLIC;
    RESET ROLE;`)
  if (secret !== null) await db.query("INSERT INTO vault.secrets VALUES ('thermostat_cron_secret', $1)", [secret])
  const notices: string[] = []
  const apply = async () => {
    await db.exec("SET ROLE postgres")
    try { await db.exec(MIG.replace(/CREATE EXTENSION[^;]*;/gi, ""), { onNotice: (n: any) => notices.push(`${n.severity}: ${n.message}`) }) }
    finally { await db.exec("RESET ROLE") }
  }
  return { db, apply, notices }
}

async function as(db: any, role: string, sql: string): Promise<string> {
  await db.exec(`SET ROLE ${role}`)
  try { return `ok ${(await db.query(sql)).rows.length}` }
  catch (e) { return /permission denied/.test((e as Error).message) ? "denied" : `error: ${(e as Error).message}` }
  finally { await db.exec("RESET ROLE") }
}

async function main() {
  const lib = await load()
  process.env.THERMOSTAT_CRON_SECRET = SECRET
  delete process.env.SYNC_SECRET

  for (const owner of [false, true]) {
    const who = owner ? "owner" : "like Supabase"
    const { db, apply, notices } = await database(lib, owner, `${SECRET}\n`)   // trailing newline, as pasted
    await apply()

    const jobs = (await db.query("SELECT jobname, schedule, command FROM cron.job ORDER BY jobname")).rows
    check(`${who}: jobs`, "thermostat-alerts-evaluate 3-59/10 * * * *, thermostat-cleanup 20 9 * * *, thermostat-poll 7,37 * * * *, thermostat-reconcile */15 * * * *",
      jobs.map((j: any) => `${j.jobname} ${j.schedule}`).join(", "))
    check(`${who}: no secret in any job`, false, JSON.stringify(jobs).includes(SECRET))

    await db.exec("UPDATE cron.job SET schedule = '0 0 * * *' WHERE jobname = 'thermostat-poll'")
    await apply()
    check(`${who}: applied again, existing jobs untouched`, "4, 0 0 * * *",
      `${(await db.query("SELECT 1 FROM cron.job")).rows.length}, ${(await db.query("SELECT schedule FROM cron.job WHERE jobname = 'thermostat-poll'")).rows[0].schedule}`)

    // Run every job's own command, then hand the queued request to the app's real check.
    for (const j of jobs) {
      await db.exec("SET ROLE postgres")
      await db.query(j.command)
      await db.exec("RESET ROLE")
    }
    const queued = (await db.query("SELECT * FROM net.http_request_queue ORDER BY id")).rows
    check(`${who}: each job queued one request`, PATHS.map(p => `https://fcch-str.vercel.app${p}`).sort().join(" "), queued.map((q: any) => q.url).sort().join(" "))
    check(`${who}: signature is HMAC-SHA256 of timestamp.path`, "true,true,true,true", queued.map((q: any) => q.headers["x-thermostat-signature"] ===
      createHmac("sha256", SECRET).update(`${q.headers["x-thermostat-timestamp"]}.${new URL(q.url).pathname}`).digest("hex")).join())
    check(`${who}: the app accepts every queued request`, "signature,signature,signature,signature",
      queued.map((q: any) => authorizeCaller(new Request(q.url, { method: "POST", headers: q.headers }))).join())
    check(`${who}: …and refuses them after two minutes`, ",,,",
      queued.map((q: any) => authorizeCaller(new Request(q.url, { method: "POST", headers: q.headers }), { now: Date.now() + 125_000 })).join())
    check(`${who}: the secret is nowhere in the queue`, false, JSON.stringify(queued).includes(SECRET))

    for (const role of ["anon", "authenticated", "service_role"]) {
      check(`${who}: ${role} cannot call the helper`, "denied", await as(db, role, "SELECT thermostat_private.call_endpoint('/api/thermostats/poll')"))
      check(`${who}: ${role} cannot read Vault`, "denied", await as(db, role, "SELECT * FROM vault.decrypted_secrets"))
    }
    const runner = "postgres"
    check(`${who}: other paths are refused`, true, (await as(db, runner, "SELECT thermostat_private.call_endpoint('/api/sync/ownerrez')")).includes("path not allowed"))
    check(`${who}: path with a query is refused`, true, (await as(db, runner, "SELECT thermostat_private.call_endpoint('/api/thermostats/reconcile?dry=true')")).includes("path not allowed"))

    for (const t of ["net.http_request_queue", "net._http_response"]) for (const role of ["anon", "authenticated"]) {
      // Not the owner: Postgres cannot revoke, the migration says so and goes on.
      check(`${who}: ${role} reads ${t}`, owner ? "denied" : "allowed", (await as(db, role, `SELECT * FROM ${t}`)).replace(/^ok.*/, "allowed"))
    }
    check(`${who}: warns when the revoke was not possible`, owner ? 0 : 1, new Set(notices.filter(n => /still have SELECT/.test(n))).size)
    if (owner) {
      for (const role of ["service_role", "supabase_functions_admin"]) {
        check(`${who}: ${role} can still queue requests`, "ok 1", await as(db, role, "SELECT net.http_post('https://example.test')"))
      }
    }

    await db.exec("INSERT INTO cron.job_run_details (jobid, status, return_message) SELECT jobid, 'succeeded', '1 row' FROM cron.job, generate_series(1, 25)")
    await db.exec("INSERT INTO net._http_response (id, status_code, content) SELECT g, CASE WHEN g % 2 = 0 THEN 200 ELSE 401 END, 'x' FROM generate_series(1, 30) g")
    await db.exec("BEGIN READ ONLY")
    const status = (await db.query(STATUS)).rows
    await db.exec("ROLLBACK")
    const count = (s: string) => status.filter((r: any) => r.section === s).length
    check(`${who}: status query is read-only and complete`, "2 access, 4 jobs, 80 runs, 20 responses",
      `${count("0 access")} access, ${count("1 job")} jobs, ${count("2 run")} runs, ${count("3 response")} responses`)
    check(`${who}: status query shows the real access`, owner ? "revoked" : "readable", [...new Set(status.filter((r: any) => r.section === "0 access").map((r: any) => r.status))].join())

    // The commented-out rollback block.
    await db.exec("SELECT cron.schedule('other-job', '* * * * *', 'SELECT 1')")
    const rollback = MIG.slice(MIG.indexOf("-- ── Rollback")).split("\n").map(l => l.replace(/^-- ?/, "")).filter(l => /^(SELECT|DROP) /.test(l)).join("\n")
    await db.exec(`SET ROLE ${runner}`); await db.exec(rollback); await db.exec("RESET ROLE")
    check(`${who}: rollback removes only thermostat- jobs`, "other-job", (await db.query("SELECT jobname FROM cron.job")).rows.map((r: any) => r.jobname).join())
    await apply()
    check(`${who}: can be applied again after the rollback`, 5, (await db.query("SELECT 1 FROM cron.job")).rows.length)
    await db.close()
  }

  for (const [name, secret] of [["missing", null], ["too short", "abc"]] as [string, string | null][]) {
    const { db, apply } = await database(lib, false, secret)
    await apply()
    check(`Vault secret ${name}: call fails with a clear message`, true, (await as(db, "postgres", "SELECT thermostat_private.call_endpoint('/api/thermostats/poll')")).includes("missing or shorter than 32"))
    check(`Vault secret ${name}: nothing queued`, 0, (await db.query("SELECT 1 FROM net.http_request_queue")).rows.length)
    await db.close()
  }
  {
    const { db, apply } = await database(lib, false, "f".repeat(64))
    await apply()
    await as(db, "postgres", "SELECT thermostat_private.call_endpoint('/api/thermostats/poll')")
    const q = (await db.query("SELECT * FROM net.http_request_queue")).rows[0]
    check("Vault and Vercel secrets differ: the app refuses", "null", authorizeCaller(new Request(q.url, { method: "POST", headers: q.headers })))
    await db.close()
  }

  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-thermostat-scheduler: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
