// Current outdoor temperature from Open-Meteo. Returns null on any failure so
// outdoor-dependent alert rules skip instead of guessing.

const TTL_MS = 30 * 60_000
const cache  = new Map<string, { at: number; tempF: number }>()

export async function getOutdoorTempF(
  latitude : number | null | undefined,
  longitude: number | null | undefined,
  deps: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<number | null> {
  if (typeof latitude !== "number" || typeof longitude !== "number") return null
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null

  // ~1 km precision is plenty for weather and avoids sending an exact address location.
  const lat = latitude.toFixed(2)
  const lon = longitude.toFixed(2)
  const key = `${lat},${lon}`
  const now = deps.now?.() ?? Date.now()

  const hit = cache.get(key)
  if (hit && now - hit.at < TTL_MS) return hit.tempF

  try {
    const res = await (deps.fetchImpl ?? fetch)(
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m&temperature_unit=fahrenheit`,
      { signal: AbortSignal.timeout(5000), cache: "no-store" },
    )
    if (!res.ok) return null
    const body  = await res.json()
    const tempF = body?.current?.temperature_2m
    if (typeof tempF !== "number" || !Number.isFinite(tempF)) return null
    cache.set(key, { at: now, tempF })
    return tempF
  } catch {
    return null
  }
}
