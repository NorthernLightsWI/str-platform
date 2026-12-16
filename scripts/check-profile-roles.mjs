#!/usr/bin/env node
// Run: node scripts/check-profile-roles.mjs
//
// Applies every migration to throwaway in-memory Postgres databases (PGlite) with Supabase-style
// roles and grants, then checks who can change profiles.role and read secret app_settings.
// Never connects to Supabase. PGlite is installed into the OS temp folder on first use, so the
// project's dependencies are not changed.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { fileURLToPath, pathToFileURL } from "url"

const PGLITE = "0.3.14"
const ROOT   = join(fileURLToPath(import.meta.url), "../..")
const MIGS   = join(ROOT, "supabase/migrations")
const GUARD  = "20261129000003_profiles_role_guard.sql"
const AUDIT  = readFileSync(join(ROOT, "docs/profile-audit.sql"), "utf8")

async function loadPglite() {
  const dir   = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const entry = join(dir, "node_modules/@electric-sql/pglite/dist/index.js")
  if (!existsSync(entry)) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" })
  }
  return (await import(pathToFileURL(entry).href)).PGlite
}
const PGlite = await loadPglite()

const ADMIN = "00000000-0000-0000-0000-000000000001"
const CLEAN = "00000000-0000-0000-0000-000000000002"
const OTHER = "00000000-0000-0000-0000-000000000003"
const MAINT = "00000000-0000-0000-0000-000000000004"
const SECRETS = ["seam_api_key", "pricelabs_api_key", "resend_api_key", "ownerrez_api_token", "ownerrez_oauth_token", "anthropic_api_key", "seam_webhook_secret", "sync_secret"]

async function database({ withGuard }) {
  const db = new PGlite()
  // What Supabase provides before any project migration runs.
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA storage;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email varchar, raw_user_meta_data jsonb,
      created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;`)
  for (const f of readdirSync(MIGS).filter(f => f.endsWith(".sql")).sort()) {
    if (f === GUARD && !withGuard) continue
    // These need pg_cron and pg_net (not in PGlite); see check-thermostat-scheduler.ts, check-ownerrez-sync-schedule.ts, check-guest-feedback-scan.ts
    if (f.includes("thermostat_scheduler") || f.includes("ownerrez_sync_schedule") || f.includes("guest_feedback_schedule")) continue
    const sql = readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, "")
    try { await db.exec(sql) } catch (e) { throw new Error(`${f}: ${e.message}`) }
  }
  // The real sign-up trigger creates the profiles: first user admin, the rest cleaners.
  for (const [id, email] of [[ADMIN, "admin@x"], [CLEAN, "cleaner@x"], [OTHER, "other@x"], [MAINT, "maint@x"]]) {
    await db.query("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [id, email])
  }
  await db.query("UPDATE profiles SET role = 'maintenance' WHERE id = $1", [MAINT])
  for (const k of SECRETS) {
    await db.query(`INSERT INTO app_settings (key, value) VALUES ($1, '"s3cret"') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k])
  }
  return db
}

/** Run one statement as an API caller, the way PostgREST does. Errors become "rejected". */
async function as(db, role, uid, sql, params = []) {
  await db.exec("RESET ROLE")
  await db.query("SELECT set_config('request.jwt.claims', $1, false)", [uid ? JSON.stringify({ sub: uid, role }) : ""])
  if (role !== "postgres") await db.exec(`SET ROLE ${role}`)
  try {
    return { rows: (await db.query(sql, params)).rows }
  } catch (e) {
    return { rejected: true, code: e.code, message: e.message }
  } finally {
    await db.exec("RESET ROLE")
    await db.query("SELECT set_config('request.jwt.claims', '', false)")
  }
}

const outcome = r => (r.rejected ? `rejected ${r.code}` : `${r.rows.length} row(s)`)
const roleOf  = async (db, id) => (await as(db, "postgres", null, "SELECT role FROM profiles WHERE id = $1", [id])).rows[0]?.role
const secretsSeen = async (db, role, uid) =>
  Number((await as(db, role, uid, "SELECT count(*) AS n FROM app_settings WHERE key = ANY($1)", [SECRETS])).rows[0].n)

const lines = []
function check(name, expected, actual) {
  const e = String(expected), a = String(actual)
  lines.push({ name, e, a, ok: e === a })
}

// ── Control: without the guard the hole must still reproduce, or this check proves nothing ──
{
  const db = await database({ withGuard: false })
  check("control (no guard): cleaner reads secrets", 0, await secretsSeen(db, "authenticated", CLEAN))
  await as(db, "authenticated", CLEAN, "UPDATE profiles SET role = 'admin' WHERE id = $1", [CLEAN])
  check("control (no guard): cleaner made themselves admin", "admin", await roleOf(db, CLEAN))
  check("control (no guard): then reads every secret", SECRETS.length, await secretsSeen(db, "authenticated", CLEAN))
}

// ── With the guard ──────────────────────────────────────────────────────────
const db = await database({ withGuard: true })
const DENIED = "rejected 42501"
const setRole = (who, uid, target, role) =>
  as(db, who, uid, "UPDATE profiles SET role = $2 WHERE id = $1 RETURNING role", [target, role])

// Reproduction
check("cleaner sets own role to admin", DENIED, outcome(await setRole("authenticated", CLEAN, CLEAN, "admin")))
check("  role is unchanged", "cleaner", await roleOf(db, CLEAN))
check("  then reads secret rows", 0, await secretsSeen(db, "authenticated", CLEAN))

// Other ways in
check("cleaner sets own role to maintenance", DENIED, outcome(await setRole("authenticated", CLEAN, CLEAN, "maintenance")))
check("maintenance sets own role to admin", DENIED, outcome(await setRole("authenticated", MAINT, MAINT, "admin")))
check("cleaner sets role and name together", DENIED, outcome(await as(db, "authenticated", CLEAN,
  "UPDATE profiles SET full_name = 'x', role = 'admin' WHERE id = $1", [CLEAN])))
check("cleaner upserts own row as admin", "rejected", outcome(await as(db, "authenticated", CLEAN,
  "INSERT INTO profiles (id, email, role) VALUES ($1, 'cleaner@x', 'admin') ON CONFLICT (id) DO UPDATE SET role = 'admin'", [CLEAN])).split(" ")[0])
check("cleaner updates every row at once", DENIED, outcome(await as(db, "authenticated", CLEAN, "UPDATE profiles SET role = 'admin'")))
check("cleaner changes another user's role", "0 row(s)", outcome(await setRole("authenticated", CLEAN, OTHER, "admin")))
check("cleaner demotes the admin", "0 row(s)", outcome(await setRole("authenticated", CLEAN, ADMIN, "cleaner")))
check("cleaner takes over the admin's id", "rejected", outcome(await as(db, "authenticated", CLEAN,
  "UPDATE profiles SET id = $2 WHERE id = $1", [CLEAN, ADMIN])).split(" ")[0])
check("cleaner deletes own profile", "0 row(s)", outcome(await as(db, "authenticated", CLEAN,
  "DELETE FROM profiles WHERE id = $1 RETURNING id", [CLEAN])))
check("not signed in, sets a role", "0 row(s)", outcome(await setRole("anon", null, CLEAN, "admin")))
check("after all attempts: admins in the table", 1, (await as(db, "postgres", null, "SELECT 1 FROM profiles WHERE role = 'admin'")).rows.length)
check("after all attempts: cleaner reads secret rows", 0, await secretsSeen(db, "authenticated", CLEAN))

// Other self-updates
for (const [col, val] of [["full_name", "New Name"], ["avatar_url", "https://x/a.png"], ["email", "new@x"]]) {
  const r = await as(db, "authenticated", CLEAN, `UPDATE profiles SET ${col} = $2 WHERE id = $1 RETURNING ${col} AS v`, [CLEAN, val])
  check(`cleaner changes own ${col}`, val, r.rows?.[0]?.v ?? outcome(r))
}
check("cleaner saves a form that resends the same role", "1 row(s)", outcome(await as(db, "authenticated", CLEAN,
  "UPDATE profiles SET full_name = 'Again', role = 'cleaner' WHERE id = $1 RETURNING id", [CLEAN])))
check("cleaner still sees only their own profile", 1, (await as(db, "authenticated", CLEAN, "SELECT id FROM profiles")).rows.length)
check("cleaner changes another user's name", "0 row(s)", outcome(await as(db, "authenticated", CLEAN,
  "UPDATE profiles SET full_name = 'x' WHERE id = $1 RETURNING id", [OTHER])))

// Allowed role changes
check("admin reads own profile by id (as the pages do)", "1 row(s)", outcome(await as(db, "authenticated", ADMIN, "SELECT role FROM profiles WHERE id = $1", [ADMIN])))
check("admin changes someone's role", "1 row(s)", outcome(await setRole("authenticated", ADMIN, OTHER, "maintenance")))
check("  role is now", "maintenance", await roleOf(db, OTHER))
check("service role changes a role (inviteCleaner)", "1 row(s)", outcome(await setRole("service_role", null, OTHER, "cleaner")))
check("  role is now", "cleaner", await roleOf(db, OTHER))
check("SQL editor (postgres, nobody signed in)", "1 row(s)", outcome(await setRole("postgres", null, OTHER, "maintenance")))
check("postgres on behalf of a cleaner (definer function)", DENIED, outcome(await setRole("postgres", CLEAN, CLEAN, "admin")))
check("admin reads secret rows", SECRETS.length, await secretsSeen(db, "authenticated", ADMIN))
check("secret-name rule covers the OwnerRez OAuth token and the Anthropic key", "true true",
  (await as(db, "postgres", null, "SELECT app_setting_is_secret('ownerrez_oauth_token') AS a, app_setting_is_secret('anthropic_api_key') AS b")).rows.map(r => `${r.a} ${r.b}`)[0])
check("admin demotes themselves", "1 row(s)", outcome(await setRole("authenticated", ADMIN, ADMIN, "cleaner")))
check("  demoted admin cannot promote themselves back", DENIED, outcome(await setRole("authenticated", ADMIN, ADMIN, "admin")))
check("  demoted admin reads secret rows", 0, await secretsSeen(db, "authenticated", ADMIN))

// Sign-up still works
await db.query("INSERT INTO auth.users (id, email) VALUES ('00000000-0000-0000-0000-000000000009', 'new@x')")
check("new sign-up gets a cleaner profile", "cleaner", await roleOf(db, "00000000-0000-0000-0000-000000000009"))

// docs/profile-audit.sql, inside a read-only transaction
const audit = async () => {
  await db.exec("BEGIN READ ONLY")
  try { return (await db.query(AUDIT)).rows } finally { await db.exec("ROLLBACK") }
}
check("audit query: healthy data", 0, (await audit()).length)
await db.exec("ALTER TABLE profiles ALTER COLUMN role DROP NOT NULL")   // simulate drift from the migrations
await db.query("UPDATE profiles SET role = NULL WHERE id = $1", [OTHER])
await db.query("DELETE FROM profiles WHERE id = $1", [MAINT])
check("audit query: finds both problems", "auth user without profile:maint@x, profile with null role:other@x",
  (await audit()).map(r => `${r.issue}:${r.email}`).join(", "))

const w = k => Math.max(...lines.map(l => l[k].length))
for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w("name"))} | expected ${l.e} | got ${l.a}`)
const failed = lines.filter(l => !l.ok).length
console.log(`\ncheck-profile-roles: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
