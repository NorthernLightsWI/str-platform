// One-time OwnerRez booking history backfill.
//
//   Dry run (default, writes nothing):  npx tsx scripts/backfill-ownerrez-history.ts
//   Write:                              npx tsx scripts/backfill-ownerrez-history.ts --apply
//
// Reads every booking OwnerRez has for our listings (all years, all types), maps it with the same code as
// the sync (lib/sync/ownerrez-bookings.ts) and compares it with what we store.
//   - The dry run reads our database only through the Supabase CLI's --read-only connection, so it cannot write.
//   - --apply upserts only new and changed rows (by ownerrez_id) with the service role from .env.local, then logs
//     one sync_log row. It never deletes anything, and a second run finds nothing to do.
// The OwnerRez credentials are read from app_settings, held in memory only, and never printed.
// Requires migration 20261202000001_bookings_history_money.sql for --apply.
//
// Options: --project-ref=<ref> (default: supabase/.temp/project-ref)

import { execSync } from "child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { fetchBookings, type OwnerRezBooking, type OwnerRezCredentials } from "../lib/integrations/ownerrez"
import { BOOKING_FIELDS, FULL_HISTORY_SINCE, mapBooking, mapBookings, planChanges, type BookingRow } from "../lib/sync/ownerrez-bookings"

const ROOT          = join(__dirname, "..")
const MIGRATION     = "20261202000001_bookings_history_money.sql"
const NEW_COLUMNS   = ["booking_type", "host_fees", "tax_total", "other_fees", "total_paid", "total_refunded", "kept_revenue", "charges"]
const APPLY         = process.argv.includes("--apply")

// ── Never print a secret ────────────────────────────────────────────────────
const secrets: string[] = []
const print = (s: string) => {
  for (const k of secrets) if (k) s = s.split(k).join("[REDACTED]")
  process.stdout.write(s + "\n")
}

// ── Read-only database access ───────────────────────────────────────────────
function projectRef(): string {
  const flag = process.argv.find(a => a.startsWith("--project-ref="))?.split("=")[1]
  const file = join(ROOT, "supabase/.temp/project-ref")
  const ref  = flag ?? (existsSync(file) ? readFileSync(file, "utf8").trim() : "")
  if (!/^[a-z0-9]{20}$/.test(ref)) throw new Error("No Supabase project ref: link the CLI or pass --project-ref=<ref>")
  return ref
}

function readOnly(ref: string, sql: string): any[] {
  const dir = mkdtempSync(join(tmpdir(), "backfill-q-"))
  try {
    writeFileSync(join(dir, "q.sql"), sql)
    // ref is checked to be [a-z0-9]{20} and the file path is ours, so the quoted command is safe.
    const text = execSync(`npx --yes supabase@3.4.0 db query --read-only --remote=${ref} --file "${join(dir, "q.sql")}"`,
      { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 }).toString()
    return JSON.parse(text.slice(text.indexOf("{"))).rows ?? []
  } catch {
    throw new Error("Read-only database query failed (is the Supabase CLI logged in and linked?)")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── Report helpers ──────────────────────────────────────────────────────────
const year = (d: string) => String(d).slice(0, 4)
const bump = (m: Record<string, number>, k: string, n = 1) => { m[k] = (m[k] ?? 0) + n }
const fmt  = (m: Record<string, number>) => Object.entries(m).sort().map(([k, n]) => `${k} ${n}`).join(", ") || "-"

async function main() {
  const ref = projectRef()
  print(`OwnerRez history backfill: ${APPLY ? "APPLY (writes new and changed bookings)" : "DRY RUN (writes nothing)"}`)

  // Credentials, in memory only
  const settings = readOnly(ref, "SELECT key, btrim(to_jsonb(value) #>> '{}') AS v FROM public.app_settings WHERE key IN ('ownerrez_email', 'ownerrez_api_token')")
  const setting  = (k: string) => {
    let v = String(settings.find(r => r.key === k)?.v ?? "")
    try { const j = JSON.parse(v); if (typeof j === "string") v = j } catch { /* plain text */ }
    return v.trim()
  }
  const creds: OwnerRezCredentials = { email: setting("ownerrez_email"), apiToken: setting("ownerrez_api_token") }
  if (!creds.email || !creds.apiToken) throw new Error("ownerrez_email / ownerrez_api_token are not set in app_settings")
  secrets.push(creds.apiToken, creds.email, Buffer.from(`${creds.email}:${creds.apiToken}`).toString("base64"))

  // Our listings (hidden and inactive included) and existing bookings
  const props = readOnly(ref, "SELECT id::text AS id, ownerrez_id, coalesce(internal_name, external_name) AS name, is_active, is_hidden FROM public.properties WHERE ownerrez_id IS NOT NULL ORDER BY 3")
  const propertyIdMap = new Map<string, string>(props.map(p => [String(p.ownerrez_id), p.id]))
  const nameById      = new Map<string, string>(props.map(p => [p.id, `${p.name}${p.is_hidden ? " [hidden]" : ""}${p.is_active ? "" : " [inactive]"}`]))

  const cols       = new Set(readOnly(ref, "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'bookings'").map(r => r.column_name))
  const missing    = NEW_COLUMNS.filter(c => !cols.has(c))
  const selectable = BOOKING_FIELDS.filter(f => cols.has(f))
  if (missing.length) print(`Note: migration ${MIGRATION} is not applied yet (missing: ${missing.join(", ")}); those fields count as empty today.`)
  if (APPLY && missing.length) throw new Error(`Apply migration ${MIGRATION} before running with --apply`)

  // Native JSON types; numerics may come back as strings, which the comparison treats as equal values.
  const existingRows = readOnly(ref, `SELECT ${selectable.join(", ")} FROM public.bookings WHERE ownerrez_id IS NOT NULL`)
  const existing     = new Map<string, Record<string, unknown>>(existingRows.map(r => [String(r.ownerrez_id), r]))
  print(`Our database: ${props.length} listings, ${existing.size} bookings from OwnerRez`)

  // Everything OwnerRez has for those listings
  const started = new Date().toISOString()
  const fetched: OwnerRezBooking[] = await fetchBookings(creds, [...propertyIdMap.keys()], FULL_HISTORY_SINCE)
  const { rows, skipped } = mapBookings(fetched, propertyIdMap)
  const plan = planChanges(existing, rows)
  print(`OwnerRez: ${fetched.length} records -> ${rows.length} to keep, skipped: ${fmt(skipped as Record<string, number>)}`)

  // Per listing, per arrival year
  type Cell = { api: Record<string, number>; insert: number; update: number; same: number }
  const table = new Map<string, Map<string, Cell>>()
  const cell  = (listing: string, y: string) => {
    if (!table.has(listing)) table.set(listing, new Map())
    const m = table.get(listing)!
    if (!m.has(y)) m.set(y, { api: {}, insert: 0, update: 0, same: 0 })
    return m.get(y)!
  }
  for (const b of fetched) {
    const uuid = propertyIdMap.get(String(b.property_id))
    const r    = mapBooking(b, uuid)
    const kind = "row" in r ? `${r.row.booking_type === "owner" ? "owner " : ""}${r.row.status}` : r.skip
    bump(cell(uuid ? nameById.get(uuid)! : `OwnerRez listing ${b.property_id} (not ours)`, year(b.arrival)).api, kind)
  }
  const inserted = new Set(plan.inserts.map(r => r.ownerrez_id))
  const updated  = new Map(plan.updates.map(u => [u.row.ownerrez_id, u.fields]))
  for (const row of rows) {
    const c = cell(nameById.get(row.property_id)!, year(row.arrival))
    if (inserted.has(row.ownerrez_id)) c.insert++
    else if (updated.has(row.ownerrez_id)) c.update++
    else c.same++
  }
  for (const [listing, years] of [...table.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    print(`\n${listing}`)
    for (const [y, c] of [...years.entries()].sort()) {
      print(`  ${y}  OwnerRez: ${fmt(c.api).padEnd(58)} | would insert ${c.insert}, update ${c.update}, unchanged ${c.same}`)
    }
  }

  const fieldCounts: Record<string, number> = {}
  for (const u of plan.updates) for (const f of u.fields) bump(fieldCounts, f)
  const ours = new Set(rows.map(r => r.ownerrez_id))
  print(`\nTotal: insert ${plan.inserts.length}, update ${plan.updates.length}, unchanged ${plan.unchanged}`)
  print(`Fields that would change on updated rows: ${fmt(fieldCounts)}`)
  print(`Stored bookings OwnerRez did not return (kept, never deleted): ${[...existing.keys()].filter(id => !ours.has(id)).length}`)

  if (!APPLY) { print("\nDry run: nothing was written. Run with --apply to write."); return }

  // ── Writes (only with --apply) ──
  try { process.loadEnvFile(join(ROOT, ".env.local")) } catch { /* use the environment as is */ }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed for --apply")
  if (!url.includes(`${ref}.supabase.co`)) throw new Error("The Supabase URL in the environment is not the project that was read")
  secrets.push(key)
  const { createClient } = await import("@supabase/supabase-js")
  const db = createClient(url, key, { auth: { persistSession: false } })

  const writes: BookingRow[] = [...plan.inserts, ...plan.updates.map(u => u.row)]
  for (let i = 0; i < writes.length; i += 200) {
    const { error } = await db.from("bookings").upsert(writes.slice(i, i + 200), { onConflict: "ownerrez_id" })
    if (error) throw new Error(`Write failed after ${i} rows: ${error.message}`)
  }
  await db.from("sync_log").insert({
    sync_type: "ownerrez_backfill", status: "success", started_at: started, completed_at: new Date().toISOString(),
    records_synced: writes.length, records_failed: 0,
    metadata: { inserted: plan.inserts.length, updated: plan.updates.length, unchanged: plan.unchanged, skipped },
  })
  print(`\nWrote ${writes.length} bookings (${plan.inserts.length} new, ${plan.updates.length} updated). Nothing was deleted.`)
}

main().catch(e => { print(`FAILED: ${(e as Error).message}`); process.exit(1) })
