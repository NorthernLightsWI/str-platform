// Guest feedback: read-only OwnerRez client for threads and messages, with the OAuth token (read-only app).
// GET only, to https://api.ownerrez.com only. Retries 5xx and network errors twice with backoff (1s, then 3s); a 429
// with a short Retry-After (30s or less) is retried too, a longer one stops the run (OwnerRezRateLimited).
// Error messages carry the path and status only: never the token, never response bodies.

const ORIGIN = "https://api.ownerrez.com"

export class OwnerRezRateLimited extends Error {
  constructor(path: string, public retryAfterSeconds: number) { super(`OwnerRez rate limit on ${path} (retry after ${retryAfterSeconds}s)`) }
}

export type OwnerRezFetch = (url: string, init: { method: "GET"; headers: Record<string, string> }) =>
  Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<any> }>

export type OwnerRezReader = { get(pathOrUrl: string): Promise<any> }

export function ownerRezReader(token: string, opts: { fetch?: OwnerRezFetch; sleep?: (ms: number) => Promise<void> } = {}): OwnerRezReader {
  const doFetch: OwnerRezFetch = opts.fetch ?? ((url, init) => fetch(url, { ...init, cache: "no-store" } as RequestInit) as any)
  const sleep = opts.sleep ?? (ms => new Promise(r => setTimeout(r, ms)))
  const BACKOFF = [1000, 3000]
  return {
    async get(pathOrUrl: string) {
      const url = new URL(pathOrUrl, ORIGIN)
      if (url.origin !== ORIGIN) throw new Error("Refusing to send the OwnerRez token outside api.ownerrez.com")
      const path = url.pathname
      for (let attempt = 0; ; attempt++) {
        let res: Awaited<ReturnType<OwnerRezFetch>>
        try {
          res = await doFetch(url.toString(), { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "str-platform-guest-feedback" } })
        } catch {
          if (attempt < BACKOFF.length) { await sleep(BACKOFF[attempt]); continue }
          throw new Error(`OwnerRez GET ${path} failed (network)`)
        }
        if (res.ok) return res.json()
        if (res.status === 429) {
          const ra = Number(res.headers.get("retry-after"))
          const wait = Number.isFinite(ra) && ra >= 0 ? ra : 300
          if (wait <= 30 && attempt < BACKOFF.length) { await sleep(Math.max(wait * 1000, BACKOFF[attempt])); continue }
          throw new OwnerRezRateLimited(path, wait)
        }
        if (res.status >= 500 && attempt < BACKOFF.length) { await sleep(BACKOFF[attempt]); continue }
        throw new Error(`OwnerRez GET ${path} returned HTTP ${res.status}`)
      }
    },
  }
}
