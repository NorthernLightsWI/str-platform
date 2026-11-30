// Who may call the thermostat job endpoints.
//
// Scheduled calls (Supabase pg_cron + pg_net) are signed: the request carries a timestamp and
// HMAC-SHA256(secret, "<timestamp>.<path>"), so the secret itself never appears in a request,
// a queue or a log. Manual calls may still send the shared secret as a bearer token.

import { createHash, createHmac, timingSafeEqual } from "crypto"

export const TIMESTAMP_HEADER = "x-thermostat-timestamp"
export const SIGNATURE_HEADER = "x-thermostat-signature"

const MAX_AGE_S   = 120
const MAX_AHEAD_S = 60      // clock difference
const MIN_SECRET  = 32

export type CallerAuth = "signature" | "secret" | null

export function signRequest(secret: string, timestamp: string, path: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${path}`).digest("hex")
}

/** Constant-time whatever the lengths are. */
function same(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest()
  return timingSafeEqual(h(a), h(b))
}

function validSignature(request: Request, secret: string, nowMs: number): boolean {
  const timestamp = request.headers.get(TIMESTAMP_HEADER) ?? ""
  const signature = request.headers.get(SIGNATURE_HEADER) ?? ""
  if (!/^\d{10}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) return false

  const age = nowMs / 1000 - Number(timestamp)
  if (age > MAX_AGE_S || age < -MAX_AHEAD_S) return false

  const url = new URL(request.url)
  return same(signature, signRequest(secret, timestamp, url.pathname + url.search))
}

function validBearer(request: Request, secret: string | undefined): boolean {
  return !!secret && same(request.headers.get("authorization") ?? "", `Bearer ${secret}`)
}

/** Fails closed: a secret that is not configured never lets anyone in. */
export function authorizeCaller(
  request: Request,
  opts   : { bearer?: string; now?: number } = {},
): CallerAuth {
  const signing = (process.env.THERMOSTAT_CRON_SECRET ?? "").trim()
  if (signing.length >= MIN_SECRET && validSignature(request, signing, opts.now ?? Date.now())) return "signature"
  return validBearer(request, opts.bearer ?? process.env.SYNC_SECRET) ? "secret" : null
}
