// Run: npx tsx scripts/check-checkin-times.tsx
//
// Check-in 3:00 PM / check-out 10:00 AM (migration 20261205000001, lib/stay-times.ts):
//   - time helpers (parse, 3:00 PM display, which time wins)
//   - the thermostat planner (warm-up start, schedule end, checkout buffer) and a forced dry-run reconcile
//     on a fake database, with and without a per-property row
//   - the alert engine's stays use the same times
//   - stays across the March and November clock changes
//   - Property Info saves never change the times, and a new row gets the app defaults
//   - the migration on a throwaway Postgres (PGlite): every row, the column defaults, the two settings,
//     nothing else, and a second run changes nothing
//   - the Property Info "Check-in & Check-out" card in a browser-like DOM (jsdom)
// No network: no Supabase, no Seam, no weather. PGlite and jsdom are installed into the OS temp folder.

import { execSync } from "child_process"
import { existsSync, mkdirSync, readFileSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import {
  DEFAULT_CHECKIN_TIME, DEFAULT_CHECKOUT_TIME, defaultStayTimes, formatTime12, normalizeTime, propertyInfoPayload,
  stayTimesFor, stayTimesUpdate, toTimeInput,
} from "../lib/stay-times"
import { planWindows } from "../lib/thermostat/schedule-plan"
import { localToUtc } from "../lib/thermostat/time"
import { reconcileAll } from "../lib/thermostat/reconcile"
import { loadContexts } from "../lib/alerts/engine"
import { SimulatedThermostatProvider } from "../lib/thermostat/simulated"
import { FakeSupabase } from "./lib/fake-supabase"

const ROOT = join(__dirname, "..")
const PGLITE = "0.3.14"
const JSDOM_VERSION = "25.0.1"
const TZ = "America/Chicago"

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}
const utc = (t: number | string) => new Date(t).toISOString().slice(0, 16) + "Z"

// ── 1. Helpers ──────────────────────────────────────────────────────────────
function helpers() {
  check("helpers", "constants", "15:00:00 10:00:00", `${DEFAULT_CHECKIN_TIME} ${DEFAULT_CHECKOUT_TIME}`)
  for (const [input, out] of [["15:00", "15:00:00"], ["15:00:00", "15:00:00"], ["3:00 PM", "15:00:00"], ["3 pm", "15:00:00"], ["10:00 AM", "10:00:00"],
    ["12:00 AM", "00:00:00"], ["12:30 PM", "12:30:00"], ["9:5", null], ["25:00", null], ["13:00 PM", null], ["", null], [null, null]] as [unknown, string | null][]) {
    check("helpers", `normalize ${JSON.stringify(input)}`, out, normalizeTime(input))
  }
  check("helpers", "display 15:00:00", "3:00 PM", formatTime12("15:00:00"))
  check("helpers", "display 10:00:00", "10:00 AM", formatTime12("10:00:00"))
  check("helpers", "display 00:30", "12:30 AM", formatTime12("00:30"))
  check("helpers", "time input value", "15:00", toTimeInput("15:00:00"))
  check("helpers", "app defaults from settings", "15:00:00/10:00:00", Object.values(defaultStayTimes({ default_checkin_time: "15:00:00", default_checkout_time: "10:00:00" })).join("/"))
  check("helpers", "app defaults missing -> constants", "15:00:00/10:00:00", Object.values(defaultStayTimes({})).join("/"))
  check("helpers", "app defaults unreadable -> constants", "15:00:00/10:00:00", Object.values(defaultStayTimes({ default_checkin_time: 7, default_checkout_time: "noon" })).join("/"))
  const d = { checkIn: "15:00:00", checkOut: "10:00:00" }
  const own = stayTimesFor({ check_in_time: "14:00:00", check_out_time: "09:30:00" }, d)
  check("helpers", "own row wins", "14:00:00/09:30:00 own,own", `${own.checkIn}/${own.checkOut} ${own.fromDefaults.checkIn ? "default" : "own"},${own.fromDefaults.checkOut ? "default" : "own"}`)
  const none = stayTimesFor(null, d)
  check("helpers", "no row: defaults", "15:00:00/10:00:00 default,default", `${none.checkIn}/${none.checkOut} ${none.fromDefaults.checkIn ? "default" : "own"},${none.fromDefaults.checkOut ? "default" : "own"}`)
  check("helpers", "times save: valid", "15:00:00/10:00:00", (() => { const r = stayTimesUpdate("15:00", "10:00") as any; return `${r.check_in_time}/${r.check_out_time}` })())
  check("helpers", "times save: empty check-in refused", "Check-in time is not a valid time", (stayTimesUpdate("", "10:00") as any).error)
  check("helpers", "times save: bad check-out refused", "Check-out time is not a valid time", (stayTimesUpdate("15:00", "xx") as any).error)
}

// ── 2. Planner ──────────────────────────────────────────────────────────────
function planner() {
  const now = Date.parse("2026-12-05T23:00:00Z")
  const plan = (stays: [string, string][], warmup: number, buffer: number, extra: Record<string, unknown> = {}) => planWindows(
    stays.map(([arrival, departure], i) => ({ arrival, departure, booking_id: `b${i}` })),
    { checkIn: DEFAULT_CHECKIN_TIME, checkOut: DEFAULT_CHECKOUT_TIME, tz: TZ, warmupMinutes: warmup, bufferMinutes: buffer, now, ...extra },
  ).wanted.map(w => `${utc(w.start)}>${utc(w.end)}`).join(" ")
  // Dec 11 15:00 CST = 21:00Z; 240 min before = 17:00Z (11:00 AM). Dec 15 10:00 CST = 16:00Z.
  check("planner", "Dec 11-15, 240 min warm-up, no buffer", "2026-12-11T17:00Z>2026-12-15T16:00Z", plan([["2026-12-11", "2026-12-15"]], 240, 0))
  check("planner", "Dec 11-15, 180 min warm-up", "2026-12-11T18:00Z>2026-12-15T16:00Z", plan([["2026-12-11", "2026-12-15"]], 180, 0))
  check("planner", "Dec 11-15, 30 min checkout buffer", "2026-12-11T17:00Z>2026-12-15T16:30Z", plan([["2026-12-11", "2026-12-15"]], 240, 30))
  // Same-day turnover: check-out 10:00, next warm-up from 12:00 (15:00 - 180): two windows, 2 minutes apart at most.
  check("planner", "same-day turnover stays two windows", "2026-12-11T18:00Z>2026-12-15T16:00Z 2026-12-15T18:00Z>2026-12-17T16:00Z",
    plan([["2026-12-11", "2026-12-15"], ["2026-12-15", "2026-12-17"]], 180, 0))
  // Clock changes (2026: DST starts Mar 8, ends Nov 1). Check-in 15:00 local and check-out 10:00 local on both sides.
  const nowMar = Date.parse("2026-03-01T00:00:00Z"), nowNov = Date.parse("2026-10-25T00:00:00Z")
  check("dst", "across Mar 8 (CST in, CDT out)", "2026-03-06T21:00Z>2026-03-10T15:00Z",
    planWindows([{ arrival: "2026-03-06", departure: "2026-03-10", booking_id: "m" }], { checkIn: "15:00:00", checkOut: "10:00:00", tz: TZ, warmupMinutes: 0, bufferMinutes: 0, now: nowMar }).wanted.map(w => `${utc(w.start)}>${utc(w.end)}`).join(""))
  check("dst", "across Nov 1 (CDT in, CST out)", "2026-10-30T20:00Z>2026-11-03T16:00Z",
    planWindows([{ arrival: "2026-10-30", departure: "2026-11-03", booking_id: "n" }], { checkIn: "15:00:00", checkOut: "10:00:00", tz: TZ, warmupMinutes: 0, bufferMinutes: 0, now: nowNov }).wanted.map(w => `${utc(w.start)}>${utc(w.end)}`).join(""))
  check("dst", "check-in on Mar 8 itself is 15:00 CDT", "2026-03-08T20:00:00.000Z", localToUtc("2026-03-08", "15:00:00", TZ))
  check("dst", "check-out on Nov 1 itself is 10:00 CST", "2026-11-01T16:00:00.000Z", localToUtc("2026-11-01", "10:00:00", TZ))
  check("dst", "warm-up across the Mar 8 change is 4 real hours", "2026-03-08T16:00Z",
    planWindows([{ arrival: "2026-03-08", departure: "2026-03-10", booking_id: "w" }], { checkIn: "15:00:00", checkOut: "10:00:00", tz: TZ, warmupMinutes: 240, bufferMinutes: 0, now: nowMar }).wanted.map(w => utc(w.start)).join(""))
}

// ── 3. Reconcile (forced dry run) and the alert engine on a fake database ────
function world(opts: { poi?: Record<string, unknown> | null; defaults?: [string, string] | null; warmup?: number; buffer?: number }) {
  const db = new FakeSupabase()
  db.add("app_settings", { key: "thermostat_timezone", value: TZ })
  db.add("app_settings", { key: "thermostat_automation_enabled", value: false })
  for (const [key, value] of [["setback_min_gap_hours", 0], ["setback_shallow_gap_hours", 0], ["vacant_cool_cap_f", 90]] as const) db.add("app_settings", { key, value })
  if (opts.defaults) {
    db.add("app_settings", { key: "default_checkin_time", value: opts.defaults[0] })
    db.add("app_settings", { key: "default_checkout_time", value: opts.defaults[1] })
  }
  db.add("properties", { id: "p1", external_name: "843 Lawrence (Upper)", internal_name: null, parent_property_id: null, is_active: true, is_hidden: false })
  db.add("thermostats", { id: "t1", property_id: "p1", seam_device_id: "dev-t1", label: "2nd floor" })
  db.add("thermostat_settings", {
    property_id: "p1", enabled: true, dry_run: true, occupied_heat: 68, occupied_cool: 74, vacant_heat: 58, vacant_cool: 82,
    freeze_floor: 55, warmup_minutes: opts.warmup ?? 240, checkout_buffer_minutes: opts.buffer ?? 0,
  })
  if (opts.poi) db.add("property_operational_info", { property_id: "p1", ...opts.poi })
  db.add("bookings", { id: "bk1", property_id: "p1", arrival: "2026-12-11", departure: "2026-12-15", status: "confirmed", is_block: false })
  const provider = new SimulatedThermostatProvider()
  provider.setDevice("dev-t1")
  return { db, admin: db as any, provider }
}

async function reconcileAndEngine() {
  const NOW = new Date("2026-12-05T23:00:00Z")
  const run = async (o: Parameters<typeof world>[0]) => {
    const w = world(o)
    const r = await reconcileAll(true, { admin: w.admin, provider: w.provider, now: NOW, sleep: async () => {}, outdoor: async () => null })
    const a = r[0]?.actions ?? []
    return { text: a.map(x => `${x.type} ${utc(x.starts_at)}>${utc(x.ends_at)}`).join(" ") || "none", writes: (w.provider as any).writes?.length ?? 0, w }
  }
  const a = await run({ poi: { check_in_time: "15:00:00", check_out_time: "10:00:00" }, defaults: ["15:00:00", "10:00:00"] })
  check("reconcile", "row 15:00/10:00: create 11:00 AM -> 10:00 AM", "create 2026-12-11T17:00Z>2026-12-15T16:00Z", a.text)
  check("reconcile", "forced dry run: no device writes", 0, a.writes)
  // Existing behaviour (not changed here): a dry run records the plan as a "planned" row in our own table.
  check("reconcile", "forced dry run: plan recorded in our table only", "1 planned, no Seam id", a.w.db.rows("thermostat_schedules").map(r => `1 ${r.status}, ${r.seam_schedule_id ? "Seam id" : "no Seam id"}`).join(""))
  const b = await run({ poi: null, defaults: ["15:00:00", "10:00:00"] })
  check("reconcile", "no row: app defaults", "create 2026-12-11T17:00Z>2026-12-15T16:00Z", b.text)
  const c = await run({ poi: null, defaults: null })
  check("reconcile", "no row, no settings: code constants", "create 2026-12-11T17:00Z>2026-12-15T16:00Z", c.text)
  const d = await run({ poi: { check_in_time: "16:00:00", check_out_time: "11:00:00" }, defaults: ["15:00:00", "10:00:00"] })
  check("reconcile", "own row wins over defaults", "create 2026-12-11T18:00Z>2026-12-15T17:00Z", d.text)
  const e = await run({ poi: { check_in_time: "15:00:00", check_out_time: "10:00:00" }, defaults: ["15:00:00", "10:00:00"], buffer: 45 })
  check("reconcile", "checkout buffer 45 min", "create 2026-12-11T17:00Z>2026-12-15T16:45Z", e.text)

  const stays = async (o: Parameters<typeof world>[0]) => {
    const w = world(o)
    const { contexts } = await loadContexts(w.admin, new Date("2026-12-11T12:00:00Z"), async () => null)
    return contexts[0]?.stays.map(s => `${utc(s.checkInMs)}>${utc(s.checkOutMs)}`).join(" ") || "none"
  }
  check("alerts", "engine stay from own row", "2026-12-11T21:00Z>2026-12-15T16:00Z", await stays({ poi: { check_in_time: "15:00:00", check_out_time: "10:00:00" }, defaults: ["15:00:00", "10:00:00"] }))
  check("alerts", "engine stay from app defaults", "2026-12-11T21:00Z>2026-12-15T16:00Z", await stays({ poi: null, defaults: ["15:00:00", "10:00:00"] }))
  check("alerts", "engine stay from code constants", "2026-12-11T21:00Z>2026-12-15T16:00Z", await stays({ poi: null, defaults: null }))
}

// ── 4. Save path ────────────────────────────────────────────────────────────
function savePayloads() {
  const d = { checkIn: "15:00:00", checkOut: "10:00:00" }
  const p1 = propertyInfoPayload("p1", { wifi_name: "Net", check_in_time: "08:00:00", check_out_time: "23:00:00" }, true, d)
  check("save", "existing row: times never sent", "property_id,wifi_name", Object.keys(p1).sort().join(","))
  const p2 = propertyInfoPayload("p1", { trash_day: "Monday" }, false, d)
  check("save", "new row: created with app defaults", "15:00:00/10:00:00 Monday", `${p2.check_in_time}/${p2.check_out_time} ${p2.trash_day}`)
  const p3 = propertyInfoPayload("p1", { property_id: "other", cleaner_notes: null }, true, d)
  check("save", "property_id cannot be redirected; null fields kept", "p1 null", `${p3.property_id} ${p3.cleaner_notes}`)
}

// ── 5. Migration + save on Postgres (PGlite) ────────────────────────────────
async function loadPglite(): Promise<any> {
  const dir = join(tmpdir(), `fcch-pglite-${PGLITE}`)
  const entry = join(dir, "node_modules/@electric-sql/pglite/dist/index.js")
  if (!existsSync(entry)) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" @electric-sql/pglite@${PGLITE}`, { stdio: "inherit" })
  }
  return (await import(pathToFileURL(entry).href)).PGlite
}

async function migration() {
  const PGlite = await loadPglite()
  const db = new PGlite()
  await db.exec(`
    CREATE TABLE properties (id text PRIMARY KEY, external_name text NOT NULL, internal_name text);
    CREATE TABLE app_settings (id serial, key text NOT NULL UNIQUE, value jsonb, description text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE property_operational_info (
      id serial PRIMARY KEY, property_id text NOT NULL UNIQUE REFERENCES properties(id),
      door_code text, wifi_name text, trash_day text, cleaner_notes text,
      check_in_time time NOT NULL DEFAULT '16:00', check_out_time time NOT NULL DEFAULT '11:00',
      updated_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO properties VALUES ('a','843 Lawrence (Upper)',NULL),('b','309 Morrison','309 Morrison (Unit 1) - Weekly'),('c','Already set',NULL),('d','No row',NULL);
    INSERT INTO property_operational_info (property_id, door_code, wifi_name, trash_day, cleaner_notes, check_in_time, check_out_time) VALUES
      ('a','1234','Net A','Monday','clean A','16:00','11:00'),
      ('b',NULL,'Net B',NULL,NULL,'16:00','11:00'),
      ('c','9','Net C','Friday','x','15:00','10:00');
    INSERT INTO app_settings (key, value, description) VALUES
      ('default_checkin_time', to_jsonb('16:00:00'::text), 'Default property check-in time (HH:MM:SS)'),
      ('default_checkout_time', to_jsonb('11:00:00'::text), 'Default property check-out time (HH:MM:SS)'),
      ('thermostat_timezone', to_jsonb('America/Chicago'::text), 'tz');
  `)
  const others = async () => JSON.stringify((await db.query(`SELECT property_id, door_code, wifi_name, trash_day, cleaner_notes FROM property_operational_info ORDER BY property_id`)).rows)
  const before = await others()
  const sql = readFileSync(join(ROOT, "supabase/migrations/20261205000001_checkin_times.sql"), "utf8")
  const notices: string[] = []
  const run = async () => { notices.length = 0; await db.exec(sql) }
  ;(db as any).onNotice?.((n: any) => notices.push(n.message))
  const capture = async () => {
    // PGlite reports notices per query; collect via a listener when available, otherwise skip the notice checks.
    await run()
    return [...notices]
  }
  const first = await capture()
  const times = (await db.query(`SELECT property_id, check_in_time::text AS i, check_out_time::text AS o FROM property_operational_info ORDER BY property_id`)).rows
  check("migration", "every row 15:00/10:00", "a 15:00:00/10:00:00, b 15:00:00/10:00:00, c 15:00:00/10:00:00", times.map((r: any) => `${r.property_id} ${r.i}/${r.o}`).join(", "))
  check("migration", "other columns untouched", before, await others())
  const settings = (await db.query(`SELECT key, value #>> '{}' AS v FROM app_settings ORDER BY key`)).rows
  check("migration", "settings", "default_checkin_time=15:00:00 default_checkout_time=10:00:00 thermostat_timezone=America/Chicago", settings.map((r: any) => `${r.key}=${r.v}`).join(" "))
  await db.exec(`INSERT INTO property_operational_info (property_id) VALUES ('d')`)
  const fresh = (await db.query(`SELECT check_in_time::text AS i, check_out_time::text AS o FROM property_operational_info WHERE property_id='d'`)).rows[0]
  check("migration", "column defaults for a new row", "15:00:00/10:00:00", `${fresh.i}/${fresh.o}`)
  if (first.length) {
    check("migration", "notices name the changed rows", "2 rows: 843 Lawrence (Upper), 309 Morrison (Unit 1) - Weekly", `${first.filter(n => n.startsWith("property_operational_info: ")).length} rows: ${first.filter(n => n.startsWith("property_operational_info: ")).map(n => n.split(": ")[1].split(" 16")[0]).join(", ")}`)
  }
  const updatedBefore = JSON.stringify((await db.query(`SELECT property_id, updated_at FROM property_operational_info ORDER BY property_id`)).rows)
  const second = await capture()
  check("migration", "second run: no row changed", updatedBefore, JSON.stringify((await db.query(`SELECT property_id, updated_at FROM property_operational_info ORDER BY property_id`)).rows))
  if (second.length) check("migration", "second run: notices", "property_operational_info rows changed: 0", second.join(" | "))

  // The save path as PostgREST runs it: INSERT ... ON CONFLICT (property_id) DO UPDATE SET <sent columns only>.
  const upsert = async (payload: Record<string, unknown>) => {
    const cols = Object.keys(payload)
    const set  = cols.filter(c => c !== "property_id").map(c => `${c} = EXCLUDED.${c}`).join(", ")
    await db.query(`INSERT INTO property_operational_info (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})
      ON CONFLICT (property_id) DO ${set ? `UPDATE SET ${set}` : "NOTHING"}`, cols.map(c => payload[c] as any))
  }
  await db.exec(`UPDATE property_operational_info SET check_in_time='14:00', check_out_time='09:30' WHERE property_id='a'`)
  await upsert(propertyInfoPayload("a", { wifi_name: "Net A2", door_code: "5678", check_in_time: "16:00:00" }, true, { checkIn: "15:00:00", checkOut: "10:00:00" }))
  const a = (await db.query(`SELECT wifi_name, door_code, trash_day, check_in_time::text AS i, check_out_time::text AS o FROM property_operational_info WHERE property_id='a'`)).rows[0]
  check("save", "Wi-Fi save keeps the times and other fields", "Net A2 5678 Monday 14:00:00/09:30:00", `${a.wifi_name} ${a.door_code} ${a.trash_day} ${a.i}/${a.o}`)
  await db.exec(`INSERT INTO properties VALUES ('e','New',NULL)`)
  await upsert(propertyInfoPayload("e", { trash_day: "Tuesday" }, false, { checkIn: "15:30:00", checkOut: "10:15:00" }))
  const e = (await db.query(`SELECT trash_day, check_in_time::text AS i, check_out_time::text AS o FROM property_operational_info WHERE property_id='e'`)).rows[0]
  check("save", "first save creates the row with the app defaults", "Tuesday 15:30:00/10:15:00", `${e.trash_day} ${e.i}/${e.o}`)
  // A row the visible view hides looks like "no row": the save inserts, which fails, and the times stay.
  const hiddenPayload = propertyInfoPayload("a", { wifi_name: "Hidden" }, false, { checkIn: "15:00:00", checkOut: "10:00:00" })
  const cols = Object.keys(hiddenPayload)
  const refused = await db.query(
    `INSERT INTO property_operational_info (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    cols.map(c => hiddenPayload[c] as any),
  ).then(() => "inserted", () => "refused")
  const kept = (await db.query(`SELECT wifi_name, check_in_time::text AS i, check_out_time::text AS o FROM property_operational_info WHERE property_id='a'`)).rows[0]
  check("save", "unseen existing row: insert refused, times kept", "refused Net A2 14:00:00/09:30:00", `${refused} ${kept.wifi_name} ${kept.i}/${kept.o}`)
}

// ── 6. The card in a DOM ────────────────────────────────────────────────────
async function card() {
  const dir = join(tmpdir(), `fcch-jsdom-${JSDOM_VERSION}`)
  if (!existsSync(join(dir, "node_modules/jsdom/package.json"))) {
    mkdirSync(dir, { recursive: true })
    execSync(`npm install --no-audit --no-fund --silent --prefix "${dir}" jsdom@${JSDOM_VERSION}`, { stdio: "inherit" })
  }
  const { JSDOM } = createRequire(join(dir, "node_modules", "_.js"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true })
  const g: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(g)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  const React = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { StayTimesSection } = await import("../components/operations/property-info/stay-times-section")
  const text = (sel: string) => (document.querySelector(sel)?.textContent ?? "").replace(/\s+/g, " ").trim()
  const defaults = { checkIn: "15:00:00", checkOut: "10:00:00" }
  const mount = async (props: Record<string, unknown>) => {
    document.body.innerHTML = ""
    const el = document.createElement("div"); document.body.appendChild(el)
    const root = createRoot(el)
    await React.act(async () => { root.render(React.createElement(StayTimesSection as any, props)) })
    return root
  }
  const buttons = () => [...document.querySelectorAll("button")].map(b => (b.textContent ?? "").trim())
  const click = (label: string) => React.act(async () => {
    const b = [...document.querySelectorAll("button")].find(x => (x.textContent ?? "").trim() === label)!
    b.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }))
  })
  const type = (id: string, value: string) => React.act(async () => {
    const input = document.getElementById(id) as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!
    setter.call(input, value)
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
  })

  const saved: string[] = []
  const save = async (i: string, o: string) => { saved.push(`${i}/${o}`); return { ok: true } }

  let root = await mount({ row: null, defaults, canEdit: true, save })
  check("ui", "no row: defaults shown as default", "3:00 PM default | 10:00 AM default", `${text("[data-testid=check-in]")} | ${text("[data-testid=check-out]")}`)
  check("ui", "no row: greyed", true, document.querySelector("[data-testid=check-in]")!.className.includes("text-muted-foreground"))
  await React.act(async () => root.unmount())

  root = await mount({ row: { check_in_time: "15:00:00", check_out_time: "10:00:00" }, defaults, canEdit: true, save })
  check("ui", "own times shown without 'default'", "3:00 PM | 10:00 AM", `${text("[data-testid=check-in]")} | ${text("[data-testid=check-out]")}`)
  await click("Edit")
  check("ui", "edit: time pickers prefilled", "time 15:00 time 10:00",
    ["stay-checkIn", "stay-checkOut"].map(id => { const i = document.getElementById(id) as HTMLInputElement; return `${i.type} ${i.value}` }).join(" "))
  await type("stay-checkIn", "14:30")
  check("ui", "edit: picked time shown as 2:30 PM", true, (document.querySelector("[data-testid=stay-times]")?.textContent ?? "").includes("2:30 PM"))
  await click("Save")
  check("ui", "save sends 24-hour values", "14:30/10:00", saved.join(" "))
  check("ui", "after save: back to read view", false, !!document.getElementById("stay-checkIn"))
  await React.act(async () => root.unmount())

  const refuse = async () => ({ error: "Only admins can change check-in and check-out times" })
  root = await mount({ row: { check_in_time: "15:00:00", check_out_time: "10:00:00" }, defaults, canEdit: true, save: refuse })
  await click("Edit"); await click("Save")
  check("ui", "refused save shows the reason and stays in edit", "Only admins can change check-in and check-out times, editing", `${text(".text-destructive")}, ${document.getElementById("stay-checkIn") ? "editing" : "closed"}`)
  await React.act(async () => root.unmount())

  root = await mount({ row: { check_in_time: "15:00:00", check_out_time: "10:00:00" }, defaults, canEdit: false, save })
  check("ui", "non-admin: no Edit button", "", buttons().join(","))
  await React.act(async () => root.unmount())
}

async function main() {
  helpers()
  planner()
  await reconcileAndEngine()
  savePayloads()
  await migration()
  await card()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\n${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
