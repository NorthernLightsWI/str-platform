// Run: npx tsx scripts/check-seam-sandbox-guard.ts
//
// The Seam sandbox test must never touch production. Checks the guard in scripts/lib/seam-sandbox.ts
// with a fake fetch, then runs scripts/thermostat-sandbox-test.ts itself in child processes whose
// fetch, http, https and net are stubbed. No network: nothing can reach Seam or Supabase.

import { spawnSync } from "child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { assertSandboxWorkspace, describeError, requireSandboxKey, sandboxKeyFromEnv, SandboxRefusal } from "./lib/seam-sandbox"

const ROOT   = join(__dirname, "..")
const SCRIPT = join(ROOT, "scripts/thermostat-sandbox-test.ts")
const FAKE   = "seam_fake_key_for_checks_0123456789"

const lines: { area: string; name: string; e: string; a: string; ok: boolean }[] = []
function check(area: string, name: string, expected: unknown, actual: unknown) {
  lines.push({ area, name, e: String(expected), a: String(actual), ok: String(expected) === String(actual) })
}

async function outcome(p: () => Promise<unknown> | unknown): Promise<string> {
  try { await p(); return "ok" } catch (e) { return e instanceof SandboxRefusal ? "refused" : `threw ${String(e)}` }
}
async function message(p: () => Promise<unknown> | unknown): Promise<string> {
  try { await p(); return "" } catch (e) { return e instanceof Error ? e.message : String(e) }
}

function fakeFetch(answer: { status?: number; body?: unknown; raw?: string; fail?: boolean }) {
  const calls: { url: string; method: string; auth: boolean }[] = []
  const f = (async (url: any, init?: any) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", auth: init?.headers?.Authorization === `Bearer ${FAKE}` })
    if (answer.fail) throw new Error("network down")
    const text = answer.raw ?? JSON.stringify(answer.body ?? {})
    return new Response(text, { status: answer.status ?? 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  return { f, calls }
}

const SANDBOX    = { ok: true, workspace: { workspace_id: "ws-s", name: "Test Sandbox", is_sandbox: true } }
const PRODUCTION = { ok: true, workspace: { workspace_id: "ws-p", name: "Test Production", is_sandbox: false } }

async function guard() {
  check("key", "no key in the environment", "refused", await outcome(() => sandboxKeyFromEnv({})))
  check("key", "blank keys count as missing", "refused", await outcome(() => sandboxKeyFromEnv({ SEAM_SANDBOX_API_KEY: "  ", SEAM_API_KEY: "" })))
  check("key", "database settings in the env are not a key", "refused",
    await outcome(() => sandboxKeyFromEnv({ NEXT_PUBLIC_SUPABASE_URL: "http://db.invalid", SUPABASE_SERVICE_ROLE_KEY: "x" })))
  check("key", "SEAM_SANDBOX_API_KEY is preferred", "a", sandboxKeyFromEnv({ SEAM_SANDBOX_API_KEY: "a", SEAM_API_KEY: "b" }))
  check("key", "SEAM_API_KEY is used when it is the only one", "b", sandboxKeyFromEnv({ SEAM_API_KEY: " b " }))

  const prod = fakeFetch({ body: PRODUCTION })
  check("workspace", "production workspace refused", "refused", await outcome(() => assertSandboxWorkspace(FAKE, prod.f)))
  check("workspace", "refusal names the workspace, never the key", "true false",
    `${(await message(() => assertSandboxWorkspace(FAKE, prod.f))).includes("Test Production")} ${(await message(() => assertSandboxWorkspace(FAKE, prod.f))).includes(FAKE)}`)
  check("workspace", "no is_sandbox flag refused", "refused",
    await outcome(() => assertSandboxWorkspace(FAKE, fakeFetch({ body: { workspace: { name: "x" } } }).f)))
  check("workspace", "is_sandbox \"true\" (text) refused", "refused",
    await outcome(() => assertSandboxWorkspace(FAKE, fakeFetch({ body: { workspace: { name: "x", is_sandbox: "true" } } }).f)))
  check("workspace", "no workspace in the answer refused", "refused", await outcome(() => assertSandboxWorkspace(FAKE, fakeFetch({ body: { ok: true } }).f)))
  check("workspace", "401 refused", "refused", await outcome(() => assertSandboxWorkspace(FAKE, fakeFetch({ status: 401, body: {} }).f)))
  check("workspace", "network error refused", "refused", await outcome(() => assertSandboxWorkspace(FAKE, fakeFetch({ fail: true }).f)))
  check("workspace", "unreadable answer refused", "refused", await outcome(() => assertSandboxWorkspace(FAKE, fakeFetch({ raw: "<html>" }).f)))

  const sb = fakeFetch({ body: SANDBOX })
  const ok = await requireSandboxKey({ SEAM_SANDBOX_API_KEY: FAKE }, sb.f)
  check("workspace", "sandbox workspace accepted", "Test Sandbox", ok.workspace.name)
  check("workspace", "one read-only call: GET /workspaces/get with the key",
    "1 GET https://connect.getseam.com/workspaces/get true", `${sb.calls.length} ${sb.calls[0]?.method} ${sb.calls[0]?.url} ${sb.calls[0]?.auth}`)
  const sdkLike = Object.assign(new Error(`Request failed, Authorization: Bearer ${FAKE}`), { response: { status: 500 }, config: { headers: { Authorization: `Bearer ${FAKE}` } } })
  const described = describeError(sdkLike, FAKE)
  check("errors", "SDK-style error described without the key", "false true", `${described.includes(FAKE)} ${described.includes("status 500")}`)
  const none = fakeFetch({ body: SANDBOX })
  await outcome(() => requireSandboxKey({}, none.f))
  check("workspace", "no key: Seam is not even asked", 0, none.calls.length)
}

function source() {
  const src = readFileSync(SCRIPT, "utf8")
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
  check("source", "no database key fallback (app_settings / seam_api_key / supabase)", false, /app_settings|seam_api_key|supabase/i.test(code))
  const guardAt = code.indexOf("requireSandboxKey(")
  const firstClient = Math.min(...["new Seam(", "new SeamThermostatProvider("].map(s => code.indexOf(s)).filter(i => i >= 0))
  check("source", "guard runs before any Seam client exists", true, guardAt >= 0 && guardAt < firstClient)
}

// A preload for the child: fetch answers /workspaces/get as told by FAKE_SEAM_WORKSPACE and records
// every request on stderr (never the key); http, https and net refuse to connect.
function preload(): string {
  const dir = mkdtempSync(join(tmpdir(), "fcch-seam-guard-"))
  const file = join(dir, "preload.mjs")
  writeFileSync(file, `
import http from "node:http"; import https from "node:https"; import net from "node:net"; import tls from "node:tls"
const blocked = (what) => () => { process.stderr.write("BLOCKED " + what + "\\n"); throw new Error("network blocked in check: " + what) }
http.request = blocked("http"); http.get = blocked("http"); https.request = blocked("https"); https.get = blocked("https")
net.connect = blocked("net"); net.createConnection = blocked("net"); tls.connect = blocked("tls")
globalThis.fetch = async (url, init) => {
  process.stderr.write("FETCH " + (init?.method ?? "GET") + " " + String(url) + "\\n")
  const mode = process.env.FAKE_SEAM_WORKSPACE
  if (!String(url).endsWith("/workspaces/get") || !mode) throw new Error("fetch blocked in check")
  const ws = { workspace_id: "ws-" + mode, name: "Fake " + mode, is_sandbox: mode === "sandbox" }
  return new Response(JSON.stringify({ ok: true, workspace: ws }), { status: 200, headers: { "content-type": "application/json" } })
}`)
  return pathToFileURL(file).href
}

function run(env: Record<string, string>, pre: string) {
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^SEAM_|SUPABASE/.test(k)) base[k] = v
  const r = spawnSync(process.execPath, [...process.execArgv, "--import", pre, SCRIPT], {
    cwd: ROOT, env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: "utf8", timeout: 60_000,
  })
  const out = `${r.stdout}\n${r.stderr}`
  const fetches = out.split("\n").filter(l => l.startsWith("FETCH ")).map(l => l.slice(6))
  return { code: r.status, out, fetches, blocked: out.includes("BLOCKED ") }
}

function script() {
  const pre = preload()

  const noKey = run({ NEXT_PUBLIC_SUPABASE_URL: "http://db.invalid", SUPABASE_SERVICE_ROLE_KEY: "fake-service-role" }, pre)
  check("script", "no key (database env present): exit code", 2, noKey.code)
  check("script", "no key: says REFUSED", true, noKey.out.includes("REFUSED"))
  check("script", "no key: nothing sent anywhere", "0 false", `${noKey.fetches.length} ${noKey.blocked}`)

  const prod = run({ SEAM_API_KEY: FAKE, FAKE_SEAM_WORKSPACE: "production" }, pre)
  check("script", "production key: exit code", 2, prod.code)
  check("script", "production key: says REFUSED and names the workspace", true, prod.out.includes("REFUSED") && prod.out.includes("Fake production"))
  check("script", "production key: only the workspace read was sent", "GET https://connect.getseam.com/workspaces/get", prod.fetches.join(" | "))
  check("script", "production key: no Seam SDK traffic", false, prod.blocked)
  check("script", "production key: the key is never printed", false, prod.out.includes(FAKE))

  const sbProd = run({ SEAM_SANDBOX_API_KEY: FAKE, SEAM_API_KEY: "other", FAKE_SEAM_WORKSPACE: "production" }, pre)
  check("script", "SEAM_SANDBOX_API_KEY pointing at production: refused", 2, sbProd.code)

  const sb = run({ SEAM_SANDBOX_API_KEY: FAKE, FAKE_SEAM_WORKSPACE: "sandbox" }, pre)
  check("script", "sandbox key: guard passes", true, sb.out.includes("Sandbox confirmed"))
  check("script", "sandbox key: then the SDK is used (blocked here) and the run fails", "1 true", `${sb.code} ${sb.out.includes("TEST FAILED")}`)
  check("script", "sandbox key: the failure never prints the key", false, sb.out.includes(FAKE))
}

async function main() {
  await guard()
  source()
  script()
  const w = Math.max(...lines.map(l => l.area.length + l.name.length + 3))
  for (const l of lines) console.log(`${l.ok ? "PASS" : "FAIL"}  ${(l.area + " | " + l.name).padEnd(w)}  ${l.ok ? l.a : `expected ${l.e}, got ${l.a}`}`)
  const failed = lines.filter(l => !l.ok).length
  console.log(`\ncheck-seam-sandbox-guard: ${lines.length} checks, ${lines.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.log(e); process.exit(1) })
