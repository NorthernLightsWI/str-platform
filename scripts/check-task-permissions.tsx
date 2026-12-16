// Run: npx tsx scripts/check-task-permissions.tsx
//
// Task and cleaning permissions (migration 20261209000001, lib/roles.ts, app/actions/tasks.ts, app/actions/cleaning.ts,
// the middleware and the other places that used to treat a missing profile as admin):
//   1. the database (throwaway Postgres, every migration, Supabase-style roles and grants): admin reads, creates, edits
//      and deletes every task; a cleaner or maintenance user reads only tasks assigned to them, changes only their status,
//      cannot read, edit, reassign, create or delete others; a user with no profile sees and changes nothing;
//      cleaning_records: own or admin; the cleaner dashboard's own queries still return what a cleaner needs
//   2. the real server actions (database faked in memory): no profile / unknown role denied, cleaner limited to their
//      own task and own cleaning records, admin unchanged
//   3. the source: no "?? \"admin\"" fallback left anywhere
// No network.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join, relative } from "path"
import { pathToFileURL } from "url"
import { canChangeTaskStatus, knownRole } from "../lib/roles"

const ROOT = join(__dirname, "..")
const MIGS = join(ROOT, "supabase/migrations")
const NEW  = "20261209000001_task_permissions.sql"
const PGLITE = "0.3.14"

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

const ADMIN = "00000000-0000-0000-0000-000000000001"
const C1    = "00000000-0000-0000-0000-000000000002"
const C2    = "00000000-0000-0000-0000-000000000003"
const MAINT = "00000000-0000-0000-0000-000000000004"
const NOPRO = "00000000-0000-0000-0000-000000000005"

// ── 1. The database ─────────────────────────────────────────────────────────
async function database() {
  const dir   = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const entry = join(dir, "node_modules/@electric-sql/pglite/dist/index.js")
  if (!existsSync(entry)) { mkdirSync(dir, { recursive: true }); execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" }) }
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
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;`)
  const files = readdirSync(MIGS).filter(f => f.endsWith(".sql") && !/thermostat_scheduler|ownerrez_sync_schedule|guest_feedback_schedule/.test(f)).sort()
  check("db", "the new migration is in the list", true, files.includes(NEW))
  const MIG = readFileSync(join(MIGS, NEW), "utf8")
  for (const f of files) await db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  check("db", "applies twice", "ok", await db.exec(MIG).then(() => "ok", (e: Error) => e.message))

  // Users: first sign-up is admin, the rest cleaners (the real trigger); one maintenance; one without a profile.
  for (const [id, email] of [[ADMIN, "a@x"], [C1, "c1@x"], [C2, "c2@x"], [MAINT, "m@x"], [NOPRO, "n@x"]]) await db.query("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [id, email])
  await db.query("UPDATE profiles SET role = 'maintenance' WHERE id = $1", [MAINT])
  await db.query("DELETE FROM profiles WHERE id = $1", [NOPRO])
  const prop = (await db.query(`INSERT INTO properties (owner_id, external_name) VALUES ($1, 'Unit A') RETURNING id`, [ADMIN])).rows[0] as any
  const task = async (title: string, assigned: string | null) =>
    ((await db.query(`INSERT INTO tasks (property_id, title, assigned_to, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [prop.id, title, assigned, ADMIN])).rows[0] as any).id
  const T_ADMIN = await task("admin-only", null), T_C1 = await task("for c1", C1), T_C2 = await task("for c2", C2), T_M = await task("for maint", MAINT)
  const rec = async (who: string, status: string) =>
    ((await db.query(`INSERT INTO cleaning_records (property_id, assigned_to, scheduled_date, status) VALUES ($1, $2, '2026-12-08', $3) RETURNING id`, [prop.id, who, status])).rows[0] as any).id
  const R_C1 = await rec(C1, "in_progress"), R_C2 = await rec(C2, "in_progress"), R_DONE_C2 = await rec(C2, "completed")

  const as = async (uid: string | null, sql: string, params: unknown[] = []) => {
    await db.exec("RESET ROLE")
    await db.query("SELECT set_config('request.jwt.claims', $1, false)", [uid ? JSON.stringify({ sub: uid, role: "authenticated" }) : ""])
    await db.exec(`SET ROLE ${uid ? "authenticated" : "anon"}`)
    try { return { rows: (await db.query(sql, params)).rows as any[] } }
    catch (e: any) { return { rejected: true as const, code: e.code as string, rows: [] as any[] } }
    finally { await db.exec("RESET ROLE"); await db.query("SELECT set_config('request.jwt.claims', '', false)") }
  }
  const titles = async (uid: string | null) => (await as(uid, "SELECT title FROM visible_tasks ORDER BY title")).rows.map(r => r.title).join(",")
  const out = (r: { rejected?: true; code?: string; rows: any[] }) => (r.rejected ? `rejected ${r.code}` : `${r.rows.length} row(s)`)
  const titleOf = async (id: string) => ((await db.query("SELECT title, status, assigned_to FROM tasks WHERE id = $1", [id])).rows[0] as any)

  // Reading
  check("read", "admin reads every task", "admin-only,for c1,for c2,for maint", await titles(ADMIN))
  check("read", "cleaner reads only their own task", "for c1", await titles(C1))
  check("read", "maintenance reads only their own task", "for maint", await titles(MAINT))
  check("read", "no profile: nothing", "", await titles(NOPRO))
  check("read", "not signed in: nothing", "", await titles(null))
  check("read", "cleaner asking for another's task by id gets nothing", "0 row(s)", out(await as(C1, "SELECT * FROM tasks WHERE id = $1", [T_C2])))

  // Changing
  check("edit", "cleaner marks their own task completed", "1 row(s)", out(await as(C1, "UPDATE tasks SET status = 'completed', completed_at = now() WHERE id = $1 RETURNING id", [T_C1])))
  check("edit", "  status saved", "completed", (await titleOf(T_C1)).status)
  check("edit", "cleaner edits another cleaner's task: no rows", "0 row(s)", out(await as(C1, "UPDATE tasks SET status = 'completed' WHERE id = $1 RETURNING id", [T_C2])))
  check("edit", "cleaner edits the admin-only task: no rows", "0 row(s)", out(await as(C1, "UPDATE tasks SET status = 'completed' WHERE id = $1 RETURNING id", [T_ADMIN])))
  check("edit", "cleaner renames their own task: refused", "rejected 42501", out(await as(C1, "UPDATE tasks SET title = 'x' WHERE id = $1", [T_C1])))
  check("edit", "cleaner reassigns their own task to another: refused", "rejected", out(await as(C1, "UPDATE tasks SET assigned_to = $2 WHERE id = $1", [T_C1, C2])).split(" ")[0])
  check("edit", "cleaner changes the due date: refused", "rejected 42501", out(await as(C1, "UPDATE tasks SET due_date = '2030-01-01' WHERE id = $1", [T_C1])))
  check("edit", "cleaner updates every task at once: only their own", "1 row(s)", out(await as(C1, "UPDATE tasks SET status = 'in_progress' RETURNING id")))
  check("edit", "  the others are untouched", "open open open", `${(await titleOf(T_C2)).status} ${(await titleOf(T_ADMIN)).status} ${(await titleOf(T_M)).status}`)
  check("edit", "cleaner creates a task for someone else: refused", "rejected", out(await as(C1, "INSERT INTO tasks (property_id, title, assigned_to) VALUES ($1, 'new', $2)", [prop.id, C2])).split(" ")[0])
  check("edit", "cleaner creates a task for themselves: refused", "rejected", out(await as(C1, "INSERT INTO tasks (property_id, title, assigned_to) VALUES ($1, 'new', $2)", [prop.id, C1])).split(" ")[0])
  check("edit", "cleaner deletes their own task: no rows", "0 row(s)", out(await as(C1, "DELETE FROM tasks WHERE id = $1 RETURNING id", [T_C1])))
  check("edit", "maintenance edits a cleaner's task: no rows", "0 row(s)", out(await as(MAINT, "UPDATE tasks SET status = 'completed' WHERE id = $1 RETURNING id", [T_C2])))
  check("edit", "no profile edits anything: no rows", "0 row(s)", out(await as(NOPRO, "UPDATE tasks SET status = 'completed' RETURNING id")))
  check("edit", "no profile creates a task: refused", "rejected", out(await as(NOPRO, "INSERT INTO tasks (property_id, title) VALUES ($1, 'x')", [prop.id])).split(" ")[0])

  // Admin unchanged
  check("admin", "admin creates a task", "1 row(s)", out(await as(ADMIN, "INSERT INTO tasks (property_id, title) VALUES ($1, 'admin new') RETURNING id", [prop.id])))
  check("admin", "admin renames, reassigns and re-dates any task", "1 row(s)", out(await as(ADMIN, "UPDATE tasks SET title = 'renamed', assigned_to = $2, due_date = '2027-01-01' WHERE id = $1 RETURNING id", [T_C2, C1])))
  check("admin", "  saved", `renamed ${C1}`, (t => `${t.title} ${t.assigned_to}`)(await titleOf(T_C2)))
  check("admin", "  now the cleaner it was reassigned to sees it", "for c1,renamed", await titles(C1))
  check("admin", "admin deletes a task", "1 row(s)", out(await as(ADMIN, "DELETE FROM tasks WHERE id = $1 RETURNING id", [T_M])))
  check("admin", "service role (server actions) is not limited by the trigger", "1 row(s)", out(await (async () => {
    await db.exec("SET ROLE service_role"); try { return { rows: (await db.query("UPDATE tasks SET title = 'by server' WHERE id = $1 RETURNING id", [T_ADMIN])).rows as any[] } } finally { await db.exec("RESET ROLE") }
  })()))

  // Cleaning records (the cleaner dashboard)
  const recIds = async (uid: string, where = "") => (await as(uid, `SELECT id FROM visible_cleaning_records ${where}`)).rows.map(r => r.id).sort().join(",")
  check("clean", "cleaner reads only their own cleaning records", R_C1, await recIds(C1))
  check("clean", "admin reads every cleaning record", [R_C1, R_C2, R_DONE_C2].sort().join(","), await recIds(ADMIN))
  check("clean", "no profile reads none", "", await recIds(NOPRO))
  check("clean", "cleaner finishes their own clean", "1 row(s)", out(await as(C1, "UPDATE cleaning_records SET status = 'completed', completed_at = now() WHERE id = $1 RETURNING id", [R_C1])))
  check("clean", "cleaner changes another cleaner's record: no rows", "0 row(s)", out(await as(C1, "UPDATE cleaning_records SET notes = 'x' WHERE id = $1 RETURNING id", [R_C2])))
  check("clean", "cleaner hands their record to another: refused", "rejected", out(await as(C1, "UPDATE cleaning_records SET assigned_to = $2 WHERE id = $1", [R_C1, C2])).split(" ")[0])
  check("clean", "cleaner deletes a record: no rows", "0 row(s)", out(await as(C1, "DELETE FROM cleaning_records WHERE id = $1 RETURNING id", [R_C1])))
  // The dashboard's own reads, as a cleaner: listings and bookings still load
  check("dashboard", "cleaner still reads the listings", "1", (await as(C1, "SELECT id FROM visible_properties")).rows.length)
  check("dashboard", "cleaner's completed cleans query works", "1 row(s)", out(await as(C1, "SELECT id, property_id, booking_id, scheduled_date, completed_at, status FROM visible_cleaning_records WHERE status = 'completed'")))
  check("dashboard", "cleaner's bookings query works (no error)", false, !!(await as(C1, "SELECT id, property_id, arrival, departure, guest_name, status FROM visible_bookings")).rejected)
  await db.close()
}

// ── 2. The server actions ───────────────────────────────────────────────────
// A tiny in-memory stand-in for the Supabase client: enough for these actions (select / insert / update / delete, eq).
type Row = Record<string, any>
function fakeDb(tables: Record<string, Row[]>) {
  const writes: string[] = []
  const from = (t: string) => {
    const eqs: [string, unknown][] = []
    let op: "select" | "insert" | "update" | "delete" = "select", payload: any = null, mode: "many" | "one" | "maybe" = "many"
    const run = () => {
      const rows = (tables[t.replace(/^visible_/, "")] ??= [])   // no hidden properties here, so a view = its table
      const hit = rows.filter(r => eqs.every(([c, v]) => r[c] === v))
      if (op === "insert") { const r = { id: `${t}-${rows.length + 1}`, ...payload }; rows.push(r); writes.push(`insert ${t}`); return [r] }
      if (op === "update") { hit.forEach(r => Object.assign(r, payload)); if (hit.length) writes.push(`update ${t} ${hit.map(r => r.id).join()}`); return hit }
      if (op === "delete") { for (const r of hit) rows.splice(rows.indexOf(r), 1); if (hit.length) writes.push(`delete ${t}`); return hit }
      return hit
    }
    const q: any = {
      select: () => q, insert: (p: any) => { op = "insert"; payload = p; return q }, update: (p: any) => { op = "update"; payload = p; return q },
      delete: () => { op = "delete"; return q }, eq: (c: string, v: unknown) => { eqs.push([c, v]); return q },
      single: () => { mode = "one"; return q }, maybeSingle: () => { mode = "maybe"; return q },
      then: (res: any) => { const r = run(); return res({ data: mode === "many" ? r : r[0] ?? null, error: mode === "one" && !r[0] ? { message: "no row" } : null }) },
    }
    return q
  }
  return { from, writes }
}

async function actions() {
  const req = createRequire(join(ROOT, "package.json"))
  const stub = (file: string, exports: Record<string, unknown>) => { const r = req.resolve(file.startsWith("next") ? file : join(ROOT, file)); req.cache[r] = { id: r, filename: r, loaded: true, exports } as any }
  let me: string | null = null
  let tables: Record<string, Row[]> = {}
  let db = fakeDb(tables)
  stub("next/cache", { revalidatePath: () => {} })
  stub("lib/supabase/admin.ts", { createAdminClient: () => db })
  stub("lib/supabase/server.ts", { createClient: async () => ({ auth: { getUser: async () => ({ data: { user: me ? { id: me } : null } }) }, from: db.from }) })
  const tasks = await import("../app/actions/tasks")
  const cleaning = await import("../app/actions/cleaning")
  const reset = () => {
    tables = {
      profiles: [{ id: ADMIN, role: "admin" }, { id: C1, role: "cleaner" }, { id: C2, role: "cleaner" }, { id: MAINT, role: "maintenance" }, { id: "weird", role: "owner" }],
      tasks: [{ id: "t-admin", assigned_to: null, status: "open" }, { id: "t-c1", assigned_to: C1, status: "open" }, { id: "t-c2", assigned_to: C2, status: "open" }],
      cleaning_records: [{ id: "r-c1", assigned_to: C1, status: "in_progress" }, { id: "r-c2", assigned_to: C2, status: "in_progress" }],
    }
    db = fakeDb(tables)
  }
  const call = async (who: string | null, f: () => Promise<any>) => { reset(); me = who; const r = await f(); return { r, writes: db.writes.join("; ") } }
  const res = (x: { r: any; writes: string }) => `${x.r.error ?? "ok"} | ${x.writes || "no writes"}`

  // No profile / unknown role
  check("actions", "no profile: change a task status denied", "Forbidden | no writes", res(await call(NOPRO, () => tasks.updateTaskStatus("t-admin", "p", "completed"))))
  check("actions", "no profile: create a task denied", "Forbidden | no writes", res(await call(NOPRO, () => tasks.createTask({ property_id: "p", title: "x", priority: "low" }))))
  check("actions", "no profile: delete denied", "Forbidden | no writes", res(await call(NOPRO, () => tasks.deleteTask("t-admin", "p"))))
  check("actions", "unknown role 'owner': denied", "Forbidden | no writes", res(await call("weird", () => tasks.updateTaskStatus("t-admin", "p", "completed"))))
  check("actions", "no profile: cleaning notes denied", "Forbidden | no writes", res(await call(NOPRO, () => cleaning.saveCleaningNotes("p", null, null, "n"))))
  check("actions", "not signed in: Unauthorized", "Unauthorized | no writes", res(await call(null, () => tasks.updateTaskStatus("t-c1", "p", "completed"))))

  // Cleaner
  check("actions", "cleaner completes their own task", "ok | update tasks t-c1", res(await call(C1, () => tasks.updateTaskStatus("t-c1", "p", "completed"))))
  check("actions", "cleaner changes another cleaner's task: denied", "Forbidden | no writes", res(await call(C1, () => tasks.updateTaskStatus("t-c2", "p", "completed"))))
  check("actions", "cleaner changes the admin-only task: denied", "Forbidden | no writes", res(await call(C1, () => tasks.updateTaskStatus("t-admin", "p", "completed"))))
  check("actions", "cleaner creates a task: denied", "Forbidden | no writes", res(await call(C1, () => tasks.createTask({ property_id: "p", title: "x", priority: "low" }))))
  check("actions", "cleaner deletes their own task: denied", "Forbidden | no writes", res(await call(C1, () => tasks.deleteTask("t-c1", "p"))))
  check("actions", "maintenance changes a cleaner's task: denied", "Forbidden | no writes", res(await call(MAINT, () => tasks.updateTaskStatus("t-c1", "p", "completed"))))
  check("actions", "an unknown status is refused", "Unknown status | no writes", res(await call(C1, () => tasks.updateTaskStatus("t-c1", "p", "deleted"))))
  check("actions", "cleaner saves notes on their own in-progress clean", "ok | update cleaning_records r-c1", res(await call(C1, () => cleaning.saveCleaningNotes("p", null, "r-c1", "towels"))))
  check("actions", "cleaner saves notes on another cleaner's record: refused", "Not your cleaning record | no writes", res(await call(C1, () => cleaning.saveCleaningNotes("p", null, "r-c2", "x"))))
  check("actions", "cleaner marks their own clean done", "ok | update cleaning_records r-c1", res(await call(C1, () => cleaning.markAsCleanWithNotes("p", null, "r-c1", ""))))
  check("actions", "cleaner marks another cleaner's record done: refused", "Not your cleaning record | no writes", res(await call(C1, () => cleaning.markAsCleanWithNotes("p", null, "r-c2", ""))))
  check("actions", "cleaner starts a new clean (assigned to themselves)", `ok | insert cleaning_records`, (x => `${x.r.error ?? "ok"} | ${x.writes}`)(await call(C1, () => cleaning.saveCleaningNotes("p", "b1", null, "n"))))
  check("actions", "maintenance records a clean: denied", "Forbidden | no writes", res(await call(MAINT, () => cleaning.markAsClean("p", null))))

  // Admin unchanged
  check("actions", "admin changes any task", "ok | update tasks t-c2", res(await call(ADMIN, () => tasks.updateTaskStatus("t-c2", "p", "completed"))))
  check("actions", "admin changes the admin-only task", "ok | update tasks t-admin", res(await call(ADMIN, () => tasks.updateTaskStatus("t-admin", "p", "in_progress"))))
  check("actions", "admin creates a task", "ok | insert tasks", res(await call(ADMIN, () => tasks.createTask({ property_id: "p", title: "x", priority: "low" }))))
  check("actions", "admin deletes a task", "ok | delete tasks", res(await call(ADMIN, () => tasks.deleteTask("t-c1", "p"))))
  check("actions", "admin finishes any cleaner's record", "ok | update cleaning_records r-c2", res(await call(ADMIN, () => cleaning.markAsCleanWithNotes("p", null, "r-c2", ""))))
  check("actions", "admin Mark as Clean (property overview)", "ok | insert cleaning_records", res(await call(ADMIN, () => cleaning.markAsClean("p", null))))

  // The pure rules
  check("rules", "knownRole: missing / unknown = null", "null null null admin", `${knownRole(undefined)} ${knownRole(null)} ${knownRole("owner")} ${knownRole("admin")}`)
  check("rules", "a task with no assignee is admin-only", "false true", `${canChangeTaskStatus("cleaner", C1, { assigned_to: null }).ok} ${canChangeTaskStatus("admin", ADMIN, { assigned_to: null }).ok}`)
}

// ── 3. No admin fallback left in the source ─────────────────────────────────
function source() {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f)
      if (statSync(p).isDirectory()) { if (f !== "node_modules" && !f.startsWith(".")) walk(p); continue }   // skips .next, .git, .claude (old worktrees)
      if (!/\.(ts|tsx|mjs)$/.test(f)) continue
      readFileSync(p, "utf8").split("\n").forEach((l, i) => { if (/\?\?\s*["']admin["']/.test(l)) hits.push(`${relative(ROOT, p)}:${i + 1}`) })
    }
  }
  walk(ROOT)   // everything but node_modules, .next and .git; the check scripts themselves are left out below
  check("source", "no '?? \"admin\"' fallback in app, components, lib or the root", "", [...new Set(hits)].filter(h => !h.startsWith("scripts")).join(", "))
}

async function main() {
  await database()
  await actions()
  source()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-task-permissions: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
