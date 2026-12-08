// Flag one booking as a long-term tenant (booking_overrides.is_long_term = true) so the Compare page leaves it out.
// Needs migration 20261208000001_booking_overrides.sql applied first.
//
//   Look only (read-only, changes nothing):  npx tsx scripts/flag-long-term-tenant.ts
//   Write the flag:                          npx tsx scripts/flag-long-term-tenant.ts --apply
//
// Default target: the Morrison lease, OwnerRez booking 13183514 — 309 Morrison (Unit 1) - Monthly,
// Apr 1 to Oct 31 2025, $8,000, no booking source, no tax. The script refuses to write if the booking it finds
// does not match all of that. Another booking: --ownerrez-id <id> (prints it; no expected-values check).

import { execSync } from "child_process"
import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

const ROOT    = join(__dirname, "..")
const PROJECT = "mdgqwahwtdckzxijlggq"

export const MORRISON_LEASE = {
  ownerrez_id : "13183514",
  listing     : "309 Morrison (Unit 1) - Monthly",
  arrival     : "2025-04-01",
  departure   : "2025-10-31",
  total_amount: 8000,
}
export const NOTE = "Long-term tenant (lease), not a short-term stay: left out of Compare by default"

export type Found = { id: string; ownerrez_id: string; listing: string; arrival: string; departure: string; total_amount: number; tax_total: number | null; listing_site: string | null; status: string }

/** Why this booking must not be flagged as the Morrison lease, or null when everything matches. */
export function mismatch(b: Found | undefined, want = MORRISON_LEASE): string | null {
  if (!b) return `no booking with OwnerRez id ${want.ownerrez_id}`
  const diffs: string[] = []
  if (b.listing !== want.listing)                           diffs.push(`listing ${b.listing}`)
  if (b.arrival !== want.arrival || b.departure !== want.departure) diffs.push(`dates ${b.arrival} to ${b.departure}`)
  if (Number(b.total_amount) !== want.total_amount)          diffs.push(`amount ${b.total_amount}`)
  if (b.listing_site)                                       diffs.push(`source ${b.listing_site}`)
  if (Number(b.tax_total ?? 0) !== 0)                       diffs.push(`tax ${b.tax_total}`)
  if (b.status !== "confirmed")                             diffs.push(`status ${b.status}`)
  return diffs.length ? `does not match the expected lease: ${diffs.join(", ")}` : null
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`

/** The one write: insert the flag, or turn it on if a row exists. Touches booking_overrides only. */
export function flagSql(bookingId: string, note = NOTE): string {
  if (!/^[0-9a-f-]{36}$/.test(bookingId)) throw new Error("not a booking id")
  return `INSERT INTO booking_overrides (booking_id, is_long_term, note, set_at)
VALUES (${lit(bookingId)}, true, ${lit(note)}, now())
ON CONFLICT (booking_id) DO UPDATE SET is_long_term = true, note = EXCLUDED.note, set_at = now()
RETURNING booking_id, is_long_term, set_at;`
}

function query(sql: string, readOnly: boolean): any[] {
  const dir = mkdtempSync(join(tmpdir(), "flag-"))
  try {
    writeFileSync(join(dir, "q.sql"), sql)
    // The write is confirmed by running the script with --apply; the CLI needs --yes to accept it non-interactively.
    let out: string
    try {
      out = execSync(`npx --yes supabase@3.4.0 db query ${readOnly ? "--read-only" : "--yes"} --remote=${PROJECT} --file "${join(dir, "q.sql")}"`,
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }).toString()
    } catch (e: any) {
      const text = String(e?.stdout ?? "") || String(e?.stderr ?? "")
      throw new Error(`database ${readOnly ? "read" : "write"} failed: ${text.slice(text.indexOf("{")).slice(0, 600) || e?.message}`)
    }
    const parsed = JSON.parse(out.slice(out.indexOf("{")))
    if (!parsed.rows) throw new Error(`database ${readOnly ? "read" : "write"} failed: ${JSON.stringify(parsed.error ?? parsed).slice(0, 600)}`)
    return parsed.rows
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function main() {
  const args  = process.argv.slice(2)
  const apply = args.includes("--apply")
  const i     = args.indexOf("--ownerrez-id")
  const orId  = i >= 0 ? args[i + 1] : MORRISON_LEASE.ownerrez_id
  if (!/^\d+$/.test(orId ?? "")) throw new Error("--ownerrez-id needs a number")

  const rows = query(`SELECT b.id::text, b.ownerrez_id, coalesce(p.internal_name, p.external_name) AS listing, b.arrival::text, b.departure::text,
    b.total_amount::float8 AS total_amount, b.tax_total::float8 AS tax_total, b.listing_site, b.status
    FROM bookings b JOIN properties p ON p.id = b.property_id WHERE b.ownerrez_id = ${lit(orId)}`, true) as Found[]
  const b = rows[0]
  if (b) {
    console.log(`Booking id : ${b.id}`)
    console.log(`OwnerRez id: ${b.ownerrez_id}`)
    console.log(`Listing    : ${b.listing}`)
    console.log(`Dates      : ${b.arrival} to ${b.departure} (${Math.round((Date.parse(b.departure) - Date.parse(b.arrival)) / 86_400_000)} nights)`)
    console.log(`Amount     : $${b.total_amount}  tax ${b.tax_total ?? "none"}  source ${b.listing_site ?? "none"}  status ${b.status}`)
  }
  const problem = orId === MORRISON_LEASE.ownerrez_id ? mismatch(b) : (b ? null : `no booking with OwnerRez id ${orId}`)
  if (problem) { console.log(`\nNot flagged: ${problem}`); process.exit(1) }

  if (!apply) { console.log(`\nLooked only. To flag it run:  npx tsx scripts/flag-long-term-tenant.ts --apply${orId !== MORRISON_LEASE.ownerrez_id ? ` --ownerrez-id ${orId}` : ""}`); return }
  const done = query(flagSql(b!.id), false)
  console.log(`\nFlagged as long-term tenant: ${JSON.stringify(done[0])}`)
}

if (require.main === module) main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
