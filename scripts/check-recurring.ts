// Run: npx tsx scripts/check-recurring.ts
//
// Recurring maintenance: date logic, grouping and roles, then the real migration in a throwaway
// in-memory Postgres (PGlite): backfill, completion, undo, interval, RLS and the visible_* view.
// Never connects to Supabase. PGlite is installed into the OS temp folder on first use.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { addDays, daysBetween, isYmd, todayLocal } from "../lib/local-date"
import {
  canCompleteRecurring, canEditRecurring, doneDateProblem, dueItems, dueStatus, duplicateItems, firstDueDate, graceDaysFrom, groupRoots,
  hiddenNote, INTERVAL_CHOICES, itemsByListing, RECURRING_PRESETS, validInterval,
} from "../lib/recurring"

const PGLITE = "0.3.14"
const MIGS   = join(__dirname, "../supabase/migrations")
const NEW    = "20261201000001_recurring_maintenance_reminders.sql"
const SEQ    = "20261203000001_recurring_history_seq.sql"   // deterministic undo order

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

function dates() {
  check("11:30 PM Central is still today", "2026-01-15", todayLocal(new Date("2026-01-16T05:30:00Z")))
  check("midnight Central starts the day", "2026-01-16", todayLocal(new Date("2026-01-16T06:00:00Z")))
  check("summer time: 11:59 PM", "2026-07-01", todayLocal(new Date("2026-07-02T04:59:00Z")))
  check("summer time: midnight", "2026-07-02", todayLocal(new Date("2026-07-02T05:00:00Z")))
  check("spring DST day", "2026-03-08", todayLocal(new Date("2026-03-09T04:59:00Z")))
  check("fall DST day", "2026-11-01", todayLocal(new Date("2026-11-02T05:59:00Z")))
  check("add days over DST, month, year and leap day", "2026-03-09 2026-11-02 2027-01-01 2028-02-29", [addDays("2026-03-07", 2), addDays("2026-10-31", 2), addDays("2026-12-31", 1), addDays("2028-02-28", 1)].join(" "))
  check("days between over DST", "180 -1 0", [daysBetween("2026-01-10", "2026-07-09"), daysBetween("2026-03-09", "2026-03-08"), daysBetween("2026-11-01", "2026-11-01")].join(" "))
  check("real dates only", "true false false false false", ["2026-02-28", "2026-02-30", "2026-2-3", "", null].map(isYmd).join(" "))
  check("first due: last done + interval", "2026-07-09", firstDueDate("2026-01-10", 180, "2026-12-01"))
  check("first due: today + interval", "2027-05-30", firstDueDate(null, 180, "2026-12-01"))
  check("first due can already be past", "2025-06-30", firstDueDate("2025-01-01", 180, "2026-12-01"))
  check("done today, yesterday, tomorrow, nonsense", "ok ok rejected rejected", ["2026-12-01", "2026-11-30", "2026-12-02", "soon"].map(d => (doneDateProblem(d, "2026-12-01") ? "rejected" : "ok")).join(" "))
  check("status at each boundary (grace 14)", "ok due-soon due-soon overdue overdue overdue-late",
    ["2026-12-16", "2026-12-15", "2026-12-01", "2026-11-30", "2026-11-17", "2026-11-16"].map(d => dueStatus(d, "2026-12-01", 14)).join(" "))
  check("grace 0: late the next day", "due-soon overdue-late", ["2026-12-01", "2026-11-30"].map(d => dueStatus(d, "2026-12-01", 0)).join(" "))
  check("grace setting", "14 14 0 30 14 14 14", [undefined, null, 0, "30", -1, "x", 999].map(graceDaysFrom).join(" "))
  check("intervals", "true true false false false false", [1, 3650, 0, 3651, 1.5, NaN].map(validInterval).join(" "))
  check("presets", "Carpet cleaning 180, Couch cleaning 180, Mattress flip / rotate 180", RECURRING_PRESETS.map(p => `${p.name} ${p.intervalDays}`).join(", "))
  check("interval choices", "30,60,90,180,365", INTERVAL_CHOICES.join())
  check("who may complete", "true true true false false", ["admin", "cleaner", "maintenance", null, "owner"].map(canCompleteRecurring).join(" "))
  check("who may add, edit, delete", "true true false false false", ["admin", "cleaner", "maintenance", null, "owner"].map(canEditRecurring).join(" "))
}

function groups() {
  const P = [
    { id: "w", name: "Weekly",  parent_property_id: null, is_active: true },
    { id: "m", name: "Monthly", parent_property_id: "w",  is_active: true },
    { id: "s", name: "Single",  parent_property_id: null, is_active: true },
    { id: "x", name: "Off",     parent_property_id: null, is_active: false },
    { id: "o", name: "Old",     parent_property_id: null, is_active: false },
    { id: "n", name: "New",     parent_property_id: "o",  is_active: true },
    { id: "c", name: "Child of a hidden parent", parent_property_id: "hidden", is_active: true },
  ]
  const item = (id: string, property_id: string, next_due_date: string, item_name = "Carpet cleaning") => ({ id, property_id, next_due_date, item_name })
  const roots = groupRoots(P)
  check("group tasks belong to the parent", "w w s", ["w", "m", "s"].map(i => roots.get(i)).join(" "))
  check("parent hidden: the listing itself", "c", roots.get("c"))
  const items = [item("1", "w", "2026-12-05"), item("2", "m", "2026-11-01"), item("3", "s", "2026-12-30"), item("4", "x", "2026-11-01"), item("5", "o", "2026-12-01"), item("6", "zzz", "2026-12-01")]
  const by = itemsByListing(items, P)
  check("both listings of a group show the same tasks", "1,2 1,2 3", ["w", "m", "s"].map(i => by.get(i)!.map(x => x.id).join()).join(" "))
  check("active child shows the inactive parent's task", "5", by.get("n")!.map(x => x.id).join())
  const { due, notShown } = dueItems(items, P, "2026-12-01", 14)
  check("due list: sorted, once per task, named after the parent", "2 Weekly overdue-late -30, 5 Old due-soon 0, 1 Weekly due-soon 4", due.map(d => `${d.id} ${d.unit} ${d.status} ${d.daysLeft}`).join(", "))
  check("inactive listing is counted, not dropped", 1, notShown)
  check("notes", "null | 1 recurring task is not shown: 1 on an inactive listing. | 3 recurring tasks are not shown: 2 on inactive listings, 1 on a hidden listing.", [hiddenNote(0, 0), hiddenNote(1, 0), hiddenNote(2, 1)].join(" | ").replace(/^ \|/, "null |"))
  check("duplicates across a group are found", "1+2", duplicateItems(items, P).map(l => l.map(i => i.id).join("+")).join(" "))
  check("same name, other case and spaces", "1+2", duplicateItems([item("1", "w", "x", "Couch cleaning"), item("2", "m", "x", " couch CLEANING ")], P).map(l => l.map(i => i.id).join("+")).join(" "))
  check("two on one listing, or on two units, are not duplicates", 0, duplicateItems([item("1", "w", "x"), item("2", "w", "x"), item("3", "s", "x")].slice(1), P).length + duplicateItems([item("1", "w", "x"), item("2", "w", "x")], P).length)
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
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid, bucket_id text, name text, owner uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;`)
  const apply = async (f: string) => db.exec(readFileSync(join(MIGS, f), "utf8").replace(/CREATE EXTENSION[^;]*;/gi, ""))
  for (const f of readdirSync(MIGS).filter(x => x.endsWith(".sql") && x < NEW && !x.includes("thermostat_scheduler")).sort()) await apply(f)

  const U = { admin: "00000000-0000-0000-0000-000000000001", cleaner: "00000000-0000-0000-0000-000000000002", maint: "00000000-0000-0000-0000-000000000003" }
  for (const id of Object.values(U)) await db.query("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [id, `${id}@x`])
  await db.query("UPDATE profiles SET role = 'maintenance' WHERE id = $1", [U.maint])
  const prop = async (name: string, hidden = false) => (await db.query(
    "INSERT INTO properties (owner_id, external_name, is_hidden) VALUES ($1, $2, $3) RETURNING id", [U.admin, name, hidden])).rows[0].id as string
  const P = await prop("P"), H = await prop("H", true)
  const one = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0] as any
  const add = async (property: string, name: string, days: number, last: string | null, next: string | null, size: string | null = null) =>
    (await one("INSERT INTO recurring_maintenance (property_id, item_name, interval_days, last_completed_date, next_due_date, filter_size) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [property, name, days, last, next, size])).id as string
  const row = async (id: string) => {
    const r = await one("SELECT last_completed_date::text AS l, last_completed_by AS b, next_due_date::text AS n, interval_days AS i, filter_size AS f FROM recurring_maintenance WHERE id = $1", [id])
    return r ? `${r.l ?? "-"}/${r.b ?? "-"}/${r.n}/${r.i}/${r.f ?? "-"}` : "gone"
  }
  const fails = async (sql: string, args: unknown[] = []) => { try { await db.query(sql, args); return "ok" } catch (e) { return (e as Error).message } }

  // ── Rows from before the migration ──
  const never = await add(P, "Never done", 365, null, null), done = await add(P, "Done, no due date", 90, "2026-01-31", null)
  const kept  = await add(P, "Furnace Filter", 30, "2026-11-21", "2026-12-21", "16x25x1"), hid = await add(H, "Hidden", 30, null, null)
  await apply(NEW)
  const today = todayLocal()
  check("backfill: never done = today + interval", `-/-/${addDays(today, 365)}/365/-`, await row(never))
  check("backfill: last done + interval", "2026-01-31/-/2026-05-01/90/-", await row(done))
  check("backfill: hidden listings too", `-/-/${addDays(today, 30)}/30/-`, await row(hid))
  check("backfill: existing due dates untouched", "2026-11-21/-/2026-12-21/30/16x25x1", await row(kept))
  check("nothing without a due date", 0, (await one("SELECT count(*)::int AS c FROM recurring_maintenance WHERE next_due_date IS NULL")).c)
  check("setting added", "14", JSON.stringify((await one("SELECT value FROM app_settings WHERE key = 'recurring_overdue_grace_days'")).value))

  // ── History recorded before the seq migration: numbered in recording (created_at) order ──
  const legacy = await add(P, "Legacy", 30, null, null)
  for (const [on, at] of [["2026-03-03", "2026-03-01T00:00:00Z"], ["2026-01-01", "2026-01-01T00:00:00Z"], ["2026-02-02", "2026-02-01T00:00:00Z"]]) {
    await db.query("INSERT INTO recurring_maintenance_history (recurring_id, property_id, item_name, completed_on, interval_days, previous_next_due_date, created_at) VALUES ($1, $2, 'Legacy', $3, 30, '2026-01-01', $4)", [legacy, P, on, at])
  }
  await apply(SEQ)
  const legacySeq = async () => (await db.query("SELECT completed_on::text AS d FROM recurring_maintenance_history WHERE recurring_id = $1 ORDER BY seq", [legacy])).rows.map((r: any) => r.d).join()
  check("seq: existing history numbered by created_at", "2026-01-01,2026-02-02,2026-03-03", await legacySeq())
  await db.query("SELECT complete_recurring_item($1, '2025-12-01', 'Ann')", [legacy])
  check("seq: a new completion comes after them, even with an older date", "2026-01-01,2026-02-02,2026-03-03,2025-12-01", await legacySeq())
  check("seq: unique and not null", "4 4", Object.values(await one("SELECT count(seq)::int AS n, count(DISTINCT seq)::int AS d FROM recurring_maintenance_history WHERE recurring_id = $1", [legacy])).join(" "))
  check("seq: the visible view shows it", 4, (await one("SELECT count(seq)::int AS c FROM visible_recurring_maintenance_history WHERE recurring_id = $1", [legacy])).c)

  // The code deployed today inserts without a due date; it must keep working.
  check("insert without a due date gets one", `-/-/${addDays(today, 60)}/60/-`, await row(await add(P, "Old code", 60, null, null)))
  check("insert with last done gets last + interval", "2026-06-01/-/2026-07-01/30/-", await row(await add(P, "Old code 2", 30, "2026-06-01", null)))
  await db.query("UPDATE recurring_maintenance SET next_due_date = NULL WHERE id = $1", [done])
  check("a due date cannot be removed", "2026-01-31/-/2026-05-01/90/-", await row(done))

  // ── Completion and undo ──
  const complete = (id: string, on: string, by = "Ann", size: string | null = null) => db.query("SELECT complete_recurring_item($1, $2, $3, 'note', $4)", [id, on, by, size])
  const history  = async (id: string) => (await db.query("SELECT id, completed_on::text AS d, completed_by AS b FROM recurring_maintenance_history WHERE recurring_id = $1 ORDER BY seq DESC", [id])).rows as any[]
  const undo     = async (id: string) => db.query("SELECT undo_recurring_completion($1, $2)", [id, (await history(id))[0].id])

  const A = await add(P, "Carpet cleaning", 180, null, "2026-09-01")
  await complete(A, "2026-08-01")
  check("past completion date", "2026-08-01/Ann/2027-01-28/180/-", await row(A))
  check("one history row", "2026-08-01 Ann", (await history(A)).map(h => `${h.d} ${h.b}`).join())
  await complete(A, "2026-10-01", "Bob")
  check("second completion", "2026-10-01/Bob/2027-03-30/180/-", await row(A))
  await undo(A)
  check("undo restores the previous dates", "2026-08-01/Ann/2027-01-28/180/-", await row(A))
  await undo(A)
  check("undo again restores the original", "-/-/2026-09-01/180/-", await row(A))
  check("history is empty again", 0, (await history(A)).length)
  check("nothing left to undo", true, (await fails("SELECT undo_recurring_completion($1, gen_random_uuid())", [A])).includes("most recent"))

  await complete(A, "2026-10-01"); await complete(A, "2026-07-01", "Bob")
  // Same timestamp on purpose (a coarse clock does this by chance): the recording order must still decide.
  await db.query("UPDATE recurring_maintenance_history SET created_at = '2026-10-01T12:00:00Z' WHERE recurring_id = $1", [A])
  check("older completion is recorded but does not move the dates back", "2026-10-01/Ann/2027-03-30/180/-, 2", `${await row(A)}, ${(await history(A)).length}`)
  const older = (await history(A))[1].id
  check("only the most recent can be undone", true, (await fails("SELECT undo_recurring_completion($1, $2)", [A, older])).includes("most recent"))
  await undo(A)
  check("undoing the older one changes no dates", "2026-10-01/Ann/2027-03-30/180/-, 1", `${await row(A)}, ${(await history(A)).length}`)
  await complete(A, "2026-10-01", "Cy")
  check("same day again", "2026-10-01/Cy/2027-03-30/180/-", await row(A))

  check("today is accepted", "ok", await fails("SELECT complete_recurring_item($1, $2, 'Ann')", [done, today]))
  check("tomorrow is refused", true, (await fails("SELECT complete_recurring_item($1, $2, 'Ann')", [done, addDays(today, 1)])).includes("future"))
  check("refused completion leaves no history", 1, (await history(done)).length)
  check("no date is refused", true, (await fails("SELECT complete_recurring_item($1, NULL, 'Ann')", [done])).includes("future"))
  check("unknown item", true, (await fails("SELECT complete_recurring_item(gen_random_uuid(), '2026-01-01', 'Ann')")).includes("not found"))

  await complete(kept, "2026-11-25", "Ann", "20x25x1")
  check("filter: size and 30 days", "2026-11-25/Ann/2026-12-25/30/20x25x1", await row(kept))
  await undo(kept)
  check("filter: undo restores the size too", "2026-11-21/-/2026-12-21/30/16x25x1", await row(kept))

  // ── Interval ──
  const I = await add(P, "Couch cleaning", 180, "2026-06-01", "2026-11-28")
  await db.query("SELECT set_recurring_interval($1, 90)", [I])
  check("shorter interval moves the due date", "2026-06-01/-/2026-08-30/90/-", await row(I))
  await complete(I, "2026-09-01"); await db.query("SELECT set_recurring_interval($1, 30)", [I]); await undo(I)
  check("undo after an interval change uses the new interval", "2026-06-01/-/2026-07-01/30/-", await row(I))
  for (const d of [0, 3651]) check(`interval ${d} refused`, true, (await fails("SELECT set_recurring_interval($1, $2)", [I, d])).includes("between 1 and 3650"))

  // ── Delete keeps history; view and RLS ──
  await complete(I, "2026-09-01"); await db.query("DELETE FROM recurring_maintenance WHERE id = $1", [I])
  check("history survives a deleted item", "Couch cleaning 2026-09-01", (await db.query("SELECT item_name || ' ' || completed_on AS t FROM recurring_maintenance_history WHERE recurring_id IS NULL")).rows.map((r: any) => r.t).join())
  await complete(hid, "2026-11-01")
  check("visible view leaves out hidden listings", 0, (await one("SELECT count(*)::int AS c FROM visible_recurring_maintenance_history WHERE property_id = $1", [H])).c)
  const as = async (uid: string | null, sql: string) => {
    await db.exec("BEGIN")
    try {
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [uid ? JSON.stringify({ sub: uid }) : ""])
      await db.exec(`SET LOCAL ROLE ${uid ? "authenticated" : "anon"}`)
      const r = await db.query(sql)
      return `${r.rows.length || r.affectedRows || 0}`
    } catch (e) { return /permission denied|row-level security/.test((e as Error).message) ? "denied" : (e as Error).message }
    finally { await db.exec("ROLLBACK") }
  }
  const insert = `INSERT INTO recurring_maintenance_history (property_id, item_name, completed_on, interval_days, previous_next_due_date) VALUES ('${P}', 'x', '2026-01-01', 30, '2026-01-01')`
  check("history read: signed in / anonymous", "true 0", `${Number(await as(U.maint, "SELECT id FROM recurring_maintenance_history")) > 0} ${await as(null, "SELECT id FROM recurring_maintenance_history")}`)
  check("history write: admin, cleaner, maintenance, anonymous", "1 1 denied denied", [await as(U.admin, insert), await as(U.cleaner, insert), await as(U.maint, insert), await as(null, insert)].join(" "))
  for (const [n, sql] of [["complete", `SELECT complete_recurring_item('${A}', '2026-01-01', 'x')`], ["undo", `SELECT undo_recurring_completion('${A}', gen_random_uuid())`], ["interval", `SELECT set_recurring_interval('${A}', 5)`]]) {
    check(`${n}: not callable from the API by users`, "denied denied denied", [await as(U.admin, sql), await as(U.cleaner, sql), await as(null, sql)].join(" "))
  }
  await db.exec("SET ROLE service_role")
  check("complete: callable by the server", "ok", await fails("SELECT complete_recurring_item($1, '2026-10-05', 'Server')", [A]))
  await db.exec("RESET ROLE")
  check("no maintenance_issues or alerts rows are created", "0 0", `${(await one("SELECT count(*)::int AS c FROM maintenance_issues")).c} ${(await one("SELECT count(*)::int AS c FROM alerts")).c}`)
  await db.close()
}

async function main() {
  dates()
  groups()
  await database()
  const w = Math.max(...lines.map(l => l.name.length))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"} | ${l.name.padEnd(w)} | expected ${l.e} | got ${l.a}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-recurring: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
