const ORIGIN     = "https://api.ownerrez.com"
const BASE_URL   = `${ORIGIN}/v2`
const PAGE_LIMIT = 100
const MAX_PAGES  = 200   // 20,000 records per query; all our history is about 800

// ── Credentials ────────────────────────────────────────────────────────────

export interface OwnerRezCredentials {
  email: string
  apiToken: string  // starts with pt_
}

// ── Response shapes ────────────────────────────────────────────────────────

export interface OwnerRezAddress {
  street?      : string | null
  city?        : string | null
  state?       : string | null
  postal_code? : string | null
  country?     : string | null
}

export interface OwnerRezProperty {
  id            : number
  external_name : string
  name          : string
  active        : boolean
  is_snoozed    : boolean
  max_guests    : number | null
  public_url    : string | null
  thumbnail_url : string | null
  bedrooms      : number | null
  bathrooms     : number | null
  address       : OwnerRezAddress | null
  description?  : string | null
  photos?       : Array<{ id: number; url?: string }> | null
}

export interface OwnerRezGuest {
  first_name : string
  last_name  : string
  email?     : string | null
  phone?     : string | null
}

// One line item of a booking (rent, tax, cleaning, pet fee, discount...). Kept raw in bookings.charges.
export interface OwnerRezCharge {
  type?        : string | null   // rent, surcharge, tax, tax_other, surcharge_other
  category?    : string | null   // rent, cleaning, pet, guest, tax, cancellation_fee... (channel lines often have none)
  description? : string | null
  amount?      : number | null
  [key: string]: unknown
}

// The deprecated is_block field is deliberately left out: use type.
export interface OwnerRezBooking {
  id              : number
  property_id     : number
  arrival         : string
  departure       : string
  type?           : string | null   // booking, owner, block, quote_hold, linked_availability
  status          : string          // active, canceled, pending
  total_amount    : number | null   // gross, tax included
  total_host_fees?: number | null
  total_paid?     : number | null
  total_refunded? : number | null
  listing_site    : string | null
  adults          : number | null
  children        : number | null
  guest?          : OwnerRezGuest | null
  charges?        : OwnerRezCharge[] | null
  updated_utc?    : string | null
}

export interface OwnerRezReview {
  id             : number
  property_id    : number
  booking_id?    : number | null
  listing_site?  : string | null
  reviewer_name? : string | null
  rating?        : number | null
  cleanliness?   : number | null
  communication? : number | null
  location?      : number | null
  accuracy?      : number | null
  value?         : number | null
  comments?      : string | null
  response?      : string | null
  response_date? : string | null
  submitted_date?: string | null
}

interface PagedResponse<T> {
  total_count?   : number
  items          : T[]
  next_page_url? : string | null
}

// ── Helpers ────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ── HTTP primitives ────────────────────────────────────────────────────────

function authHeader(creds: OwnerRezCredentials): string {
  const encoded = Buffer.from(`${creds.email}:${creds.apiToken}`).toString("base64")
  return `Basic ${encoded}`
}

async function get<T>(
  creds  : OwnerRezCredentials,
  path   : string,
  params : Record<string, string> = {},
): Promise<T> {
  const url = new URL(`${BASE_URL}${path}`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  return getUrl<T>(creds, url)
}

// Rate limited (HTTP 429). We stop instead of retrying, so a run can never hammer the API or hang:
// the caller reports the error, and the next run starts after Retry-After has passed.
export class OwnerRezRateLimitError extends Error {
  readonly retryAfterSeconds: number
  constructor(path: string, retryAfterSeconds: number) {
    super(`OwnerRez rate limit reached on ${path}. Stopped without retrying; wait ${retryAfterSeconds} seconds before running again.`)
    this.name = "OwnerRezRateLimitError"
    this.retryAfterSeconds = retryAfterSeconds
  }
}

// Retry-After is seconds or an HTTP date. OwnerRez documents 300 seconds, used when the header is missing or unreadable.
export function retryAfterSeconds(header: string | null, now = Date.now()): number {
  if (header == null || header.trim() === "") return 300
  const n = Number(header)
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n)
  const t = Date.parse(header)
  if (!Number.isNaN(t)) return Math.max(0, Math.ceil((t - now) / 1000))
  return 300
}

async function getUrl<T>(creds: OwnerRezCredentials, url: URL): Promise<T> {
  // Paging links come from the response; never send our credentials anywhere but OwnerRez.
  if (url.origin !== ORIGIN) throw new Error(`Refusing to send OwnerRez credentials to ${url.origin}`)

  const res = await fetch(url.toString(), {
    headers: {
      Authorization: authHeader(creds),
      Accept: "application/json",
    },
    cache: "no-store",
  })

  if (res.status === 429) {
    throw new OwnerRezRateLimitError(url.pathname, retryAfterSeconds(res.headers.get("retry-after")))
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`OwnerRez ${res.status} on ${url.pathname}: ${body.slice(0, 500)}`)
  }

  return res.json() as Promise<T>
}

// next_page_url is a path such as "/v2/bookings?...&cursor=..." (an absolute URL also works).
export function nextPageUrl(link: unknown): URL | null {
  if (typeof link !== "string" || link.trim() === "") return null
  return new URL(link, `${ORIGIN}/v2/`)
}

export type PagingOptions = {
  maxPages? : number   // hard stop, so a bad link can never loop forever
  delayMs?  : number   // pause between pages
}

// Follows next_page_url until it is absent (OwnerRez's documented paging; offset/page_num is being retired).
export async function fetchAllPages<T>(
  creds   : OwnerRezCredentials,
  path    : string,
  params  : Record<string, string> = {},
  options : PagingOptions = {},
): Promise<T[]> {
  const maxPages = options.maxPages ?? MAX_PAGES
  const delayMs  = options.delayMs  ?? 500

  let url: URL | null = new URL(`${BASE_URL}${path}`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  url.searchParams.set("limit", String(PAGE_LIMIT))

  const all  : T[] = []
  const seen = new Set<string>()
  let pages  = 0

  while (url) {
    if (pages >= maxPages) {
      throw new Error(`OwnerRez ${path}: stopped after ${maxPages} pages and more remain; nothing past that was read`)
    }
    const key = url.toString()
    if (seen.has(key)) throw new Error(`OwnerRez ${path}: the next page link repeated, stopped to avoid a loop`)
    seen.add(key)

    const data: PagedResponse<T> = await getUrl<PagedResponse<T>>(creds, url)
    pages++
    if (Array.isArray(data?.items)) all.push(...data.items)

    url = nextPageUrl(data?.next_page_url)
    if (url && delayMs > 0) await sleep(delayMs)
  }

  return all
}

// ── Public fetch functions ─────────────────────────────────────────────────

export async function fetchProperties(
  creds: OwnerRezCredentials,
): Promise<OwnerRezProperty[]> {
  return fetchAllPages<OwnerRezProperty>(creds, "/properties")
}

const BOOKING_BATCH_SIZE = 25

// Every record (all types and statuses) created or changed in OwnerRez since sinceUtc, whatever its stay dates.
// Sorting out blocks, holds and statuses is the mapping's job (lib/sync/ownerrez-bookings.ts).
export async function fetchBookings(
  creds       : OwnerRezCredentials,
  propertyIds : string[],
  sinceUtc    : string,
  options     : PagingOptions = {},
): Promise<OwnerRezBooking[]> {
  const all: OwnerRezBooking[] = []

  for (let i = 0; i < propertyIds.length; i += BOOKING_BATCH_SIZE) {
    if (i > 0 && (options.delayMs ?? 500) > 0) await sleep(options.delayMs ?? 500)

    const batch = propertyIds.slice(i, i + BOOKING_BATCH_SIZE)
    const page  = await fetchAllPages<OwnerRezBooking>(creds, "/bookings", {
      include_guest   : "true",
      include_charges : "true",
      property_ids    : batch.join(","),
      since_utc       : sinceUtc,
    }, options)
    all.push(...page)
  }

  return all
}

// ── Reviews-specific pager ─────────────────────────────────────────────────
// The /reviews endpoint has returned inconsistent shapes across OwnerRez API
// versions (bare array, { items: [] }, { reviews: [] }, etc.).  This function
// logs the raw first-page response so the shape is visible in server logs, then
// extracts items defensively regardless of which wrapper key is present.

async function fetchReviewPages(
  creds  : OwnerRezCredentials,
  params : Record<string, string> = {},
): Promise<OwnerRezReview[]> {
  const all: OwnerRezReview[] = []
  let pageNum = 1

  while (true) {
    const raw = await get<unknown>(creds, "/reviews", {
      ...params,
      limit    : String(PAGE_LIMIT),
      page_num : String(pageNum),
    })

    if (pageNum === 1) {
      // Log the shape so we can see what the API actually returns
      try {
        const preview = JSON.stringify(raw)?.slice(0, 600)
        console.log(`[ownerrez] /reviews raw response (page 1, property_id=${params.property_id ?? "all"}):`, preview)
      } catch { /* ignore stringify errors */ }
    }

    let items: OwnerRezReview[]
    let nextPageUrl: string | null | undefined

    if (Array.isArray(raw)) {
      // Bare array response
      items = raw as OwnerRezReview[]
      nextPageUrl = null
    } else if (raw !== null && typeof raw === "object") {
      const obj = raw as Record<string, unknown>
      // Try every key OwnerRez has been known to use
      const candidate = obj.items ?? obj.reviews ?? obj.data ?? obj.results ?? null
      items = Array.isArray(candidate) ? (candidate as OwnerRezReview[]) : []
      nextPageUrl = typeof obj.next_page_url === "string" ? obj.next_page_url : null
    } else {
      items = []
      nextPageUrl = null
    }

    all.push(...items)

    if (items.length < PAGE_LIMIT || !nextPageUrl) break
    pageNum++
    await sleep(500)
  }

  return all
}

export async function fetchReviews(
  creds: OwnerRezCredentials,
): Promise<OwnerRezReview[]> {
  return fetchReviewPages(creds)
}

export async function fetchReviewsForProperty(
  creds      : OwnerRezCredentials,
  propertyId : string,
): Promise<OwnerRezReview[]> {
  return fetchReviewPages(creds, { property_id: propertyId })
}
