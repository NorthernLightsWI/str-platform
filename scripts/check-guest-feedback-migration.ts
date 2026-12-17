// Run: npx tsx scripts/check-guest-feedback-migration.ts
//
// Dry run of supabase/migrations/20261216000001_guest_feedback.sql on a throwaway in-memory Postgres (PGlite), after
// every earlier migration (except the pg_cron ones). Never connects to Supabase. Checks:
//   - the three tables, the single state row with the kill switch OFF, the AI daily cap
//   - only one state row can exist
//   - proposals: one per message, category / status values, note 1-200 characters, a note with an email or phone
//     number is refused, reviewed_at set exactly when reviewed
//   - admin-only: anon, a cleaner and maintenance can neither read nor write; an admin can read and review
//   - no visible_* view for these tables; the overlap guard allows one running guest_feedback run
//   - safe to apply twice (rows and the kill switch kept)
// Then 20261217000001_guest_feedback_backfill.sql: lookback_days (default 30, 1-365), duplicate_of, the issue link
// (cleared when the issue is deleted), handled only on approved proposals, the updated_at behaviour Undo relies on,
// safe to apply twice.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"

const PGLITE = "0.3.14"
const ROOT = join(__dirname, "..")
const MIGS = join(ROOT, "supabase/migrations")
const NEW = "20261216000001_guest_feedback.sql"
const BACKFILL = "20261217000001_guest_feedback_backfill.sql"
const ADMIN = "00000000-0000-0000-0000-000000000001", CLEAN = "00000000-0000-0000-0000-000000000002", MAINT = "00000000-0000-0000-0000-000000000004"

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
const check = (name: string, expected: unknown, actual: unknown) => lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })

async function main() {
  const dir = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const entry = join(dir, "node_modules/@electric-sql/pglite/dist/index.js")
  if (!existsSync(entry)) { mkdirSync(dir, { recursive: true }); execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" }) }
  const { PGlite } = await import(pathToFileURL(entry).href)
  const db = new PGlite()
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA storage;
    CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email varchar, raw_user_meta_data jsonb, created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;`)
  const files = readdirSync(MIGS).filter(f => f.endsWith(".sql") && !/thermostat_scheduler|ownerrez_sync_schedule|guest_feedback_schedule/.test(f)).sort()
  check("the migration is in the folder", true, files.includes(NEW))
  for (const f of files.filter(f => f < NEW)) await db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  for (const [id, email] of [[ADMIN, "admin@x"], [CLEAN, "cleaner@x"], [MAINT, "maint@x"]]) await db.query("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [id, email])
  await db.query("UPDATE profiles SET role = 'maintenance' WHERE id = $1", [MAINT])
  check("users: admin, cleaner, maintenance", "admin cleaner maintenance", (await db.query("SELECT string_agg(role::text, ' ' ORDER BY id) r FROM profiles")).rows[0].r)
  const prop = (await db.query("INSERT INTO properties (owner_id, external_name) VALUES ($1, 'Test') RETURNING id", [ADMIN])).rows[0].id

  const MIG = readFileSync(join(MIGS, NEW), "utf8")
  await db.exec(MIG)
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as any[]
  const fails = (sql: string, p: unknown[] = []) => db.query(sql, p).then(() => "ok", (e: Error) => (/check|unique|duplicate|violates/i.test(e.message) ? "refused" : e.message))

  check("tables created", "guest_feedback_proposals guest_feedback_scan_state guest_feedback_thread_state",
    (await q("SELECT string_agg(table_name, ' ' ORDER BY table_name) t FROM information_schema.tables WHERE table_name LIKE 'guest_feedback%' AND table_type = 'BASE TABLE'"))[0].t)
  check("one state row, kill switch OFF, cap 50, no AI calls", "1 false 50 0", (r => `${r.length} ${r[0].enabled} ${r[0].ai_daily_cap} ${r[0].ai_calls_today}`)(await q("SELECT * FROM guest_feedback_scan_state")))
  check("a second state row is refused", "refused", await fails("INSERT INTO guest_feedback_scan_state (id) VALUES (false)"))
  check("AI cap above 1000 refused", "refused", await fails("UPDATE guest_feedback_scan_state SET ai_daily_cap = 5000"))
  check("no visible_* view for guest feedback", 0, (await q("SELECT count(*)::int n FROM information_schema.views WHERE table_name LIKE '%guest_feedback%'"))[0].n)

  const ins = (msg: number, note: string, extra = "") => fails(`INSERT INTO guest_feedback_proposals (property_id, category, note, source_thread_id, source_message_id, message_date${extra ? ", " + extra.split("=")[0] : ""}) VALUES ($1, 'maintenance', $2, 1, $3, now()${extra ? ", " + extra.split("=")[1] : ""})`, [prop, note, msg])
  check("a proposal is stored", "ok", await ins(101, "Bathroom faucet drips"))
  check("the same message twice is refused", "refused", await ins(101, "Bathroom faucet drips again"))
  check("an empty note is refused", "refused", await ins(102, "   "))
  check("a 201-character note is refused; 200 is fine", "refused ok", `${await ins(103, "x".repeat(201))} ${await ins(104, "x".repeat(200))}`)
  check("a note with an email is refused", "refused", await ins(105, "Guest jane.doe@example.com says the TV is broken"))
  check("a note with a phone number is refused", "refused", await ins(106, "Call 920-555-0100 about the furnace"))
  check("a note with (920) 555 0100 is refused", "refused", await ins(107, "Call (920) 555 0100"))
  check("ordinary numbers are fine (unit 2, 68 degrees, 3 towels)", "ok", await ins(108, "Unit 2 thermostat stuck at 68 degrees; needs 3 more towels"))
  check("an unknown category is refused", "refused", await fails("INSERT INTO guest_feedback_proposals (property_id, category, note, source_thread_id, source_message_id, message_date) VALUES ($1, 'complaint', 'x', 1, 109, now())", [prop]))
  check("approved without reviewed_at is refused", "refused", await fails("UPDATE guest_feedback_proposals SET status = 'approved' WHERE source_message_id = 101"))
  check("new defaults: status new, reviewed_at empty", "new null", (r => `${r.status} ${r.reviewed_at}`)((await q("SELECT status, reviewed_at FROM guest_feedback_proposals WHERE source_message_id = 101"))[0]))

  // Access, the way PostgREST runs requests
  const as = async (role: string, uid: string | null, sql: string) => {
    await db.query("SELECT set_config('request.jwt.claims', $1, false)", [uid ? JSON.stringify({ sub: uid, role }) : ""])
    await db.exec(`SET ROLE ${role}`)
    try { const r = await db.query(sql); return `${/^\s*select/i.test(sql) ? r.rows.length : (r as any).affectedRows}` } catch { return "denied" } finally { await db.exec("RESET ROLE") }
  }
  const tables = ["guest_feedback_scan_state", "guest_feedback_thread_state", "guest_feedback_proposals"]
  for (const [who, role, uid] of [["anon", "anon", null], ["cleaner", "authenticated", CLEAN], ["maintenance", "authenticated", MAINT]] as const) {
    const reads: string[] = []; for (const t of tables) reads.push(await as(role, uid, `SELECT * FROM ${t}`))
    check(`${who}: reads nothing`, true, reads.every(r => r === "denied" || r === "0"))
    const writes = [
      await as(role, uid, "UPDATE guest_feedback_scan_state SET enabled = true"),
      await as(role, uid, "INSERT INTO guest_feedback_thread_state (thread_id) VALUES (9)"),
      await as(role, uid, `INSERT INTO guest_feedback_proposals (property_id, category, note, source_thread_id, source_message_id, message_date) VALUES ('${prop}', 'other', 'x', 1, 999, now())`),
      await as(role, uid, "UPDATE guest_feedback_proposals SET status = 'dismissed', reviewed_at = now()"),
      await as(role, uid, "DELETE FROM guest_feedback_proposals"),
    ]
    check(`${who}: writes nothing`, true, writes.every(r => r === "denied" || r === "0"))
  }
  check("kill switch still OFF after those attempts", false, (await q("SELECT enabled FROM guest_feedback_scan_state"))[0].enabled)
  check("admin reads state, threads, proposals", "1 0 3", await (async () => { const r: string[] = []; for (const t of tables) r.push(await as("authenticated", ADMIN, `SELECT * FROM ${t}`)); return r.join(" ") })())
  check("admin approves a proposal", "1", await as("authenticated", ADMIN, "UPDATE guest_feedback_proposals SET status = 'approved', reviewed_at = now() WHERE source_message_id = 101"))
  check("admin turns the kill switch on", "1", await as("authenticated", ADMIN, "UPDATE guest_feedback_scan_state SET enabled = true"))
  check("admin cannot insert proposals or thread state (the scan does, as service role)", "denied denied",
    `${await as("authenticated", ADMIN, `INSERT INTO guest_feedback_proposals (property_id, category, note, source_thread_id, source_message_id, message_date) VALUES ('${prop}', 'other', 'x', 1, 998, now())`)} ${await as("authenticated", ADMIN, "INSERT INTO guest_feedback_thread_state (thread_id) VALUES (8)")}`)
  check("service role writes thread state", "1", await as("service_role", null, "INSERT INTO guest_feedback_thread_state (thread_id, last_message_id, last_message_date_utc) VALUES (1, 101, now())"))

  // Overlap guard
  check("one running guest_feedback run; a second is refused", "ok refused",
    `${await fails("INSERT INTO sync_log (sync_type, status, started_at) VALUES ('guest_feedback', 'running', now())")} ${await fails("INSERT INTO sync_log (sync_type, status, started_at) VALUES ('guest_feedback', 'running', now())")}`)
  check("the OwnerRez sync guard is separate", "ok", await fails("INSERT INTO sync_log (sync_type, status, started_at) VALUES ('full', 'running', now())"))

  // Twice
  const again = await db.exec(MIG).then(() => "ok", (e: Error) => e.message)
  check("applies twice; rows, approval and kill switch kept", "ok 3 approved true 1",
    `${again} ${(await q("SELECT count(*)::int n FROM guest_feedback_proposals"))[0].n} ${(await q("SELECT status FROM guest_feedback_proposals WHERE source_message_id = 101"))[0].status} ${(await q("SELECT enabled FROM guest_feedback_scan_state"))[0].enabled} ${(await q("SELECT count(*)::int n FROM guest_feedback_scan_state"))[0].n}`)

  // ── 20261217000001_guest_feedback_backfill.sql (look-back, grouping, issue link, handled) ──
  check("the backfill migration is in the folder", true, files.includes(BACKFILL))
  const enabledBefore = (await q("SELECT enabled FROM guest_feedback_scan_state"))[0].enabled
  const BF = readFileSync(join(MIGS, BACKFILL), "utf8")
  check("backfill migration applies", "ok", await db.exec(BF).then(() => "ok", (e: Error) => e.message))
  check("lookback_days defaults to 30; cap and kill switch unchanged", `30 50 ${enabledBefore}`, (r => `${r.lookback_days} ${r.ai_daily_cap} ${r.enabled}`)((await q("SELECT * FROM guest_feedback_scan_state"))[0]))
  check("lookback_days: 0 and 366 refused, 1 / 240 / 365 fine", "refused refused ok ok ok",
    [await fails("UPDATE guest_feedback_scan_state SET lookback_days = 0"), await fails("UPDATE guest_feedback_scan_state SET lookback_days = 366"),
     await fails("UPDATE guest_feedback_scan_state SET lookback_days = 1"), await fails("UPDATE guest_feedback_scan_state SET lookback_days = 240"), await fails("UPDATE guest_feedback_scan_state SET lookback_days = 365")].join(" "))
  check("existing proposals: not handled, no group, no issue", "false null null", (r => `${r.handled} ${r.duplicate_of} ${r.maintenance_issue_id}`)((await q("SELECT * FROM guest_feedback_proposals WHERE source_message_id = 108"))[0]))
  const rootId = (await q("SELECT id FROM guest_feedback_proposals WHERE source_message_id = 108"))[0].id
  await db.query("INSERT INTO guest_feedback_proposals (property_id, category, note, source_thread_id, source_message_id, message_date, duplicate_of) VALUES ($1, 'other', 'Unit 2 thermostat stuck', 1, 110, now(), $2)", [prop, rootId])
  check("duplicate_of must be a real proposal", "refused", await fails("INSERT INTO guest_feedback_proposals (property_id, category, note, source_thread_id, source_message_id, message_date, duplicate_of) VALUES ($1, 'other', 'x', 1, 111, now(), gen_random_uuid())", [prop]))
  check("handled on a new or dismissed proposal is refused; on approved fine", "refused refused ok",
    [await fails("UPDATE guest_feedback_proposals SET handled = true WHERE source_message_id = 110"),
     await fails("UPDATE guest_feedback_proposals SET status = 'dismissed', reviewed_at = now(), handled = true WHERE source_message_id = 110"),
     await fails("UPDATE guest_feedback_proposals SET status = 'approved', reviewed_at = now(), handled = true WHERE source_message_id = 110")].join(" "))
  const issue = (await q("INSERT INTO maintenance_issues (property_id, title, status, resolved_at) VALUES ($1, 'Unit 2 thermostat stuck', 'resolved', now()) RETURNING id, created_at, updated_at", [prop]))[0]
  check("a new issue has updated_at = created_at (Undo's 'not edited' test)", true, +new Date(issue.created_at) === +new Date(issue.updated_at))
  await db.query("UPDATE guest_feedback_proposals SET maintenance_issue_id = $1 WHERE source_message_id = 110", [issue.id])
  check("maintenance_issue_id must be a real issue", "refused", await fails("UPDATE guest_feedback_proposals SET maintenance_issue_id = gen_random_uuid() WHERE source_message_id = 110"))
  await db.exec("SELECT pg_sleep(0.01)")
  await db.query("UPDATE maintenance_issues SET notes = 'edited' WHERE id = $1", [issue.id])
  const edited = (await q("SELECT created_at, updated_at FROM maintenance_issues WHERE id = $1", [issue.id]))[0]
  check("an edit moves updated_at (the trigger), so Undo sees it", true, +new Date(edited.updated_at) > +new Date(edited.created_at))
  await db.query("DELETE FROM maintenance_issues WHERE id = $1", [issue.id])
  check("deleting the issue clears the link, the proposal stays", "1 null", (r => `${r.length} ${r[0]?.maintenance_issue_id}`)(await q("SELECT * FROM guest_feedback_proposals WHERE source_message_id = 110")))
  await db.query("DELETE FROM guest_feedback_proposals WHERE id = $1", [rootId])
  check("deleting a group root clears duplicate_of on its members", "null", (await q("SELECT duplicate_of FROM guest_feedback_proposals WHERE source_message_id = 110"))[0].duplicate_of)
  await db.exec("UPDATE guest_feedback_scan_state SET lookback_days = 240")
  check("backfill migration applies twice; look-back kept, constraint not duplicated", "ok 240 1",
    `${await db.exec(BF).then(() => "ok", (e: Error) => e.message)} ${(await q("SELECT lookback_days FROM guest_feedback_scan_state"))[0].lookback_days} ${(await q("SELECT count(*)::int n FROM pg_constraint WHERE conname = 'guest_feedback_proposals_handled_is_approved'"))[0].n}`)
  await db.close()

  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${l.name}${l.ok ? "" : `: expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-guest-feedback-migration: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
