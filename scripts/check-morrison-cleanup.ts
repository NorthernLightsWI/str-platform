// Run: npx tsx scripts/check-morrison-cleanup.ts
//
// Checks scripts/cleanup-morrison-thermostat.ts against a fake Seam and an in-memory database.
// No network: fetch, http and https are blocked and the run fails if anything tries.

import http from "http"
import https from "https"
import { spawnSync } from "child_process"
import { join } from "path"
import { CleanupRefusal, DEVICE_ID, runCleanup, SCHEDULE_ID, seamOverFetch, type SeamCall } from "./cleanup-morrison-thermostat"
import { FakeSupabase } from "./lib/fake-supabase"

let networkCalls = 0
globalThis.fetch = (async () => { networkCalls++; throw new Error("network blocked") }) as typeof fetch
for (const mod of [http, https]) {
  mod.request = (() => { networkCalls++; throw new Error("network blocked") }) as unknown as typeof http.request
  mod.get = mod.request as unknown as typeof http.get
}

const lines: { name: string; e: string; a: string; ok: boolean }[] = []
function check(name: string, expected: unknown, actual: unknown) {
  lines.push({ name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

type World = { db: FakeSupabase; calls: string[]; device: any; schedules: any[] }
function world(settings: Record<string, unknown> = { control_mode: "fixed", enabled: true, dry_run: false }, name = "309 Morrison (Unit 1) - Weekly"): World {
  const db = new FakeSupabase()
  db.add("properties", { id: "p-m", internal_name: name, external_name: null, is_hidden: false, is_active: true })
  db.add("thermostats", { id: "t-m", property_id: "p-m", seam_device_id: DEVICE_ID, label: "Main floor" })
  db.add("thermostat_settings", { property_id: "p-m", ...settings })
  db.add("app_settings", { key: "thermostat_automation_enabled", value: true })
  db.add("thermostat_schedules", { property_id: "p-m", thermostat_id: "t-m", seam_schedule_id: SCHEDULE_ID, status: "planned" })
  const device = {
    device_id: DEVICE_ID, display_name: "Basement",
    properties: {
      online: true, temperature_fahrenheit: 68, fallback_climate_preset_key: "vacant_shallow",
      current_climate_setting: { hvac_mode_setting: "heat", heating_set_point_fahrenheit: 68, display_name: "Occupied" },
      available_climate_presets: [
        { climate_preset_key: "occupied", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 68 },
        { climate_preset_key: "vacant", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 58 },
        { climate_preset_key: "vacant_shallow", hvac_mode_setting: "heat", heating_set_point_fahrenheit: 62 },
      ],
    },
  }
  const schedules = [
    { thermostat_schedule_id: SCHEDULE_ID, device_id: DEVICE_ID, name: "Booking 7799e484", climate_preset_key: "occupied", starts_at: "2026-12-16T18:00:00Z", ends_at: "2026-12-21T16:00:00Z" },
    { thermostat_schedule_id: "someone-elses", device_id: DEVICE_ID, name: "Owner", climate_preset_key: "occupied", starts_at: "2027-01-01T18:00:00Z", ends_at: "2027-01-02T16:00:00Z" },
  ]
  return { db, calls: [], device, schedules }
}
function fakeSeam(w: World): SeamCall {
  return async (method, path, body) => {
    w.calls.push(`${method} ${path.split("?")[0]}${body ? " " + JSON.stringify(body) : ""}`)
    if (path.startsWith("/workspaces/get")) return { workspace: { name: "Prod", is_sandbox: false } }
    if (path.startsWith("/devices/get")) return { device: w.device }
    if (path.startsWith("/thermostats/schedules/list")) return { thermostat_schedules: w.schedules }
    if (path === "/thermostats/set_fallback_climate_preset") { w.device.properties.fallback_climate_preset_key = body!.climate_preset_key; return {} }
    if (path === "/thermostats/schedules/delete") { w.schedules = w.schedules.filter(s => s.thermostat_schedule_id !== body!.thermostat_schedule_id); return {} }
    throw new Error(`unexpected ${path}`)
  }
}
const run = async (w: World, apply: boolean, device: string | null = null) => {
  const out: string[] = []
  try {
    const r = await runCleanup({ apply, device, seam: fakeSeam(w), db: w.db as any, log: l => out.push(l), wait: async () => {} })
    return { result: `${r.writes} writes`, out: out.join("\n") }
  } catch (e) {
    return { result: e instanceof CleanupRefusal ? "refused" : `error ${(e as Error).message}`, out: out.join("\n") }
  }
}
const posts = (w: World) => w.calls.filter(c => c.startsWith("POST"))

async function main() {
  {
    const w = world(); const r = await run(w, false)
    check("dry run: 0 writes", "0 writes", r.result)
    check("dry run: only GETs", 0, posts(w).length)
    check("dry run: plans fallback then delete", true, /1\. set fallback preset vacant_shallow -> occupied \(68°F heat\)\n {2}2\. delete schedule 8b042bac/.test(r.out))
    check("dry run: database untouched", "planned, 0 events", `${w.db.rows("thermostat_schedules")[0].status}, ${w.db.rows("thermostat_events").length} events`)
  }
  {
    const w = world(); const r = await run(w, false, "6499b4ba-56e9-4b34-b9c6-6a52b63e35e1")
    check("other device: refused before any call", "refused, 0 calls", `${r.result}, ${w.calls.length} calls`)
  }
  {
    const w = world({ control_mode: "fixed" }, "1509 Oneida (Upper)"); const r = await run(w, true)
    check("device assigned to another property: refused, no writes", "refused, 0 posts", `${r.result}, ${posts(w).length} posts`)
  }
  {
    const w = world(); w.device.device_id = "something-else"; const r = await run(w, true)
    check("Seam returns another device: refused, no writes", "refused, 0 posts", `${r.result}, ${posts(w).length} posts`)
  }
  {
    const w = world({ control_mode: "automatic", enabled: true, dry_run: false }); const r = await run(w, true)
    check("--apply while reconcile is live in Automatic: refused, no writes", "refused, 0 posts", `${r.result}, ${posts(w).length} posts`)
  }
  {
    const w = world(); w.device.properties.available_climate_presets[0].heating_set_point_fahrenheit = 62; const r = await run(w, true)
    check("occupied preset not 68 heat: refused, no writes", "refused, 0 posts", `${r.result}, ${posts(w).length} posts`)
  }
  {
    const w = world(); const r = await run(w, true)
    check("--apply in Fixed: 2 writes", "2 writes", r.result)
    check("--apply: fallback first, then delete, exact bodies", [
      `POST /thermostats/set_fallback_climate_preset {"device_id":"${DEVICE_ID}","climate_preset_key":"occupied"}`,
      `POST /thermostats/schedules/delete {"thermostat_schedule_id":"${SCHEDULE_ID}"}`,
    ].join(" | "), posts(w).join(" | "))
    check("--apply: other schedule left alone", "someone-elses", w.schedules.map(s => s.thermostat_schedule_id).join())
    check("--apply: row cancelled, 2 manual events", "cancelled, cleanup_set_fallback/manual cleanup_delete_schedule/manual",
      `${w.db.rows("thermostat_schedules")[0].status}, ${w.db.rows("thermostat_events").map(e => `${e.action}/${e.source}`).join(" ")}`)
    check("--apply: verified", true, /Verified: fallback occupied, schedule gone/.test(r.out))
    const again = await run(w, true)
    check("--apply again: nothing to do", "0 writes, 0 new posts", `${again.result}, ${posts(w).length - 2} new posts`)
  }
  {
    // Over fetch: without --apply a POST never leaves the process; the key is only in the header.
    const seen: { method: string; auth: string }[] = []
    const f = (async (_u: string, init: any) => { seen.push({ method: init.method, auth: init.headers.Authorization }); return new Response("{}") }) as any
    const dry = seamOverFetch("seam_testkey_123", false, f)
    check("dry-run transport refuses POST", "refused", await dry("POST", "/thermostats/schedules/delete", {}).then(() => "sent", () => "refused"))
    check("dry-run transport allows GET", "GET", await dry("GET", "/devices/get").then(() => seen.map(s => s.method).join()))
  }
  {
    // The CLI refuses another device before reading anything (no environment needed).
    const r = spawnSync(process.execPath, [...process.execArgv, join(__dirname, "cleanup-morrison-thermostat.ts"), "--device", "abc"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv })
    check("CLI: --device other id exits 2 with a refusal", "2 true", `${r.status} ${/Refusing: this script only works on fc848c03/.test(r.stderr)}`)
    const s = spawnSync(process.execPath, [...process.execArgv, join(__dirname, "cleanup-morrison-thermostat.ts"), "--aply"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv })
    check("CLI: misspelt flag refused", 2, s.status)
  }
  check("network calls attempted", 0, networkCalls)

  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${l.name}${l.ok ? "" : `\n      expected: ${l.e}\n      actual:   ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\n${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
