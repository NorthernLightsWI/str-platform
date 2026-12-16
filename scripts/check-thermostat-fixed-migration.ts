// Run: npx tsx scripts/check-thermostat-fixed-migration.ts [rows.json]
//
// Dry run of supabase/migrations/20261215000001_thermostat_fixed_mode.sql on a throwaway in-memory
// Postgres (PGlite). Never connects to Supabase. thermostat_settings and its view are created as
// in 20261111000001_thermostats.sql. With rows.json (an array of thermostat_settings rows plus
// "name"), those rows are loaded first and the migration's report shows what it would do to them.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"

const PGLITE = "0.4.0"
const ROOT   = join(__dirname, "..")
const MIG    = readFileSync(join(ROOT, "supabase/migrations/20261215000001_thermostat_fixed_mode.sql"), "utf8")

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

async function load(): Promise<any> {
  const dir  = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const dist = join(dir, "node_modules/@electric-sql/pglite/dist")
  if (!existsSync(join(dist, "index.js"))) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" })
  }
  return (await import(pathToFileURL(join(dist, "index.js")).href)).PGlite
}

const BASE = `
  CREATE TABLE properties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), internal_name text, external_name text, is_hidden boolean NOT NULL DEFAULT false);
  CREATE TABLE thermostat_settings (
    id                      UUID    PRIMARY KEY DEFAULT gen_random_uuid(),
    property_id             UUID    NOT NULL REFERENCES properties(id) ON DELETE CASCADE UNIQUE,
    enabled                 BOOLEAN NOT NULL DEFAULT false,
    dry_run                 BOOLEAN NOT NULL DEFAULT true,
    occupied_heat           INTEGER NOT NULL DEFAULT 68,
    occupied_cool           INTEGER NOT NULL DEFAULT 74,
    vacant_heat             INTEGER NOT NULL DEFAULT 58,
    vacant_cool             INTEGER NOT NULL DEFAULT 82,
    freeze_floor            INTEGER NOT NULL DEFAULT 55,
    warmup_minutes          INTEGER NOT NULL DEFAULT 180,
    checkout_buffer_minutes INTEGER NOT NULL DEFAULT 0,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE OR REPLACE VIEW visible_thermostat_settings WITH (security_invoker = true) AS
    SELECT ts.* FROM thermostat_settings ts JOIN properties p ON p.id = ts.property_id WHERE NOT p.is_hidden;`

type Fixture = { name: string; enabled: boolean; dry_run: boolean; occupied_heat?: number; vacant_heat?: number; is_hidden?: boolean }

async function main() {
  const PGlite = await load()
  const db = new PGlite()
  await db.exec(BASE)

  const fixtures: Fixture[] = process.argv[2]
    ? JSON.parse(readFileSync(process.argv[2], "utf8"))
    : [
        { name: "Live A", enabled: true, dry_run: false },
        { name: "Dry B",  enabled: true, dry_run: true, occupied_heat: 70 },
        { name: "Off C",  enabled: false, dry_run: true },
        { name: "Hidden", enabled: true, dry_run: false, is_hidden: true },
      ]
  for (const f of fixtures) {
    const { rows: [p] } = await db.query("INSERT INTO properties (internal_name, is_hidden) VALUES ($1, $2) RETURNING id", [f.name, !!f.is_hidden])
    await db.query("INSERT INTO thermostat_settings (property_id, enabled, dry_run, occupied_heat, vacant_heat) VALUES ($1,$2,$3,$4,$5)",
      [p.id, f.enabled, f.dry_run, f.occupied_heat ?? 68, f.vacant_heat ?? 58])
  }
  const OLD = "property_id, enabled, dry_run, occupied_heat, occupied_cool, vacant_heat, vacant_cool, freeze_floor, warmup_minutes, checkout_buffer_minutes, updated_at"
  const before = JSON.stringify((await db.query(`SELECT ${OLD} FROM thermostat_settings ORDER BY property_id`)).rows)

  await db.exec(MIG)

  const cols = (await db.query(`SELECT column_name, column_default, is_nullable FROM information_schema.columns
    WHERE table_name = 'thermostat_settings' AND column_name IN ('control_mode','fixed_heat_f','fixed_hvac_mode') ORDER BY column_name`)).rows
  check("adds 3 columns, NOT NULL with defaults", "control_mode 'automatic'::text NO, fixed_heat_f 68 NO, fixed_hvac_mode 'heat'::text NO",
    cols.map((c: any) => `${c.column_name} ${c.column_default} ${c.is_nullable}`).join(", "))
  check("every existing row is automatic, 68, heat", `${fixtures.length} automatic/68/heat`,
    (await db.query("SELECT count(*)::int n, string_agg(DISTINCT control_mode || '/' || fixed_heat_f || '/' || fixed_hvac_mode, ',') v FROM thermostat_settings")).rows.map((r: any) => `${r.n} ${r.v}`)[0])
  check("no existing column or row changed", before, JSON.stringify((await db.query(`SELECT ${OLD} FROM thermostat_settings ORDER BY property_id`)).rows))
  check("view shows the new columns (visible rows only)", `${fixtures.filter(f => !f.is_hidden).length} rows with control_mode`,
    `${(await db.query("SELECT control_mode FROM visible_thermostat_settings")).rows.filter((r: any) => r.control_mode).length} rows with control_mode`)

  const refuse = async (sql: string) => db.query(sql).then(() => "accepted", () => "refused")
  check("control_mode 'manual' refused", "refused", await refuse("UPDATE thermostat_settings SET control_mode = 'manual'"))
  check("fixed_heat_f 90 refused", "refused", await refuse("UPDATE thermostat_settings SET fixed_heat_f = 90"))
  check("fixed_hvac_mode 'cool' refused", "refused", await refuse("UPDATE thermostat_settings SET fixed_hvac_mode = 'cool'"))
  check("fixed 68 heat accepted", "accepted", await refuse("UPDATE thermostat_settings SET control_mode = 'fixed' WHERE false"))

  await db.exec(MIG)
  check("safe to run again", 3, (await db.query(`SELECT count(*)::int n FROM information_schema.columns
    WHERE table_name = 'thermostat_settings' AND column_name IN ('control_mode','fixed_heat_f','fixed_hvac_mode')`)).rows[0].n)
  check("constraints not duplicated", 3, (await db.query("SELECT count(*)::int n FROM pg_constraint WHERE conname LIKE 'thermostat_settings_%_check'")).rows[0].n)

  console.log("What the migration would do (rows after it, as its NOTICE report prints them):")
  for (const r of (await db.query(`SELECT coalesce(p.internal_name, p.external_name) AS name, ts.enabled, ts.dry_run, ts.control_mode, ts.fixed_heat_f, ts.fixed_hvac_mode
      FROM thermostat_settings ts JOIN properties p ON p.id = ts.property_id ORDER BY 1`)).rows) {
    console.log(`  ${r.name}: enabled=${r.enabled} dry_run=${r.dry_run} -> mode=${r.control_mode}, fixed ${r.fixed_heat_f}°F ${r.fixed_hvac_mode} (unchanged otherwise)`)
  }
  console.log("")
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${l.name}${l.ok ? "" : `\n      expected: ${l.e}\n      actual:   ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\n${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
