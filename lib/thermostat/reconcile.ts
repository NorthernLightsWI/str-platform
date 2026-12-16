// Core reconcile logic — talks only to ThermostatProvider interface and Supabase admin client.
// Called by the cron route. Also used for dry-run preview.

import { createAdminClient } from "@/lib/supabase/admin"
import { createSeamProvider } from "./seam"
import { DeviceRefusedError } from "./capabilities"
import { bookingOfSchedule, clampPresets, scheduleName, ScheduleMissingError, type DeviceSchedule, type PresetClamp, type ThermostatProvider } from "./provider"
import { isAutomationEnabled } from "@/lib/app-settings"
import { limitsOf, minGapOf, toNumOrNull } from "./limits"
import { loadClimateConfig } from "./load"
import { isFixedMode } from "./control-mode"
import { longestWarmup, setbackFrom, VACANT_KEYS, warmupMinutes, weatherWindowMs, type VacantKey } from "./setback"
import { getOutdoorTempF } from "@/lib/weather"
import { localToUtc } from "./time"
import { diffSchedules, ms, planWindows, SCHEDULE_GAP_MS, type ExistingRow, type Wanted } from "./schedule-plan"
import { buildPropertyGroups } from "@/lib/property-groups"
import { DEFAULT_CHECKIN_TIME, DEFAULT_CHECKOUT_TIME } from "@/lib/stay-times"

const LOOKAHEAD_DAYS = 14
// Dates are local but "today" below is UTC, so a stay must not drop out of the query the evening
// before check-out. Two days also keeps back-to-back stays merged until the next guest is in.
const LOOKBACK_DAYS  = 2
const DAY_MS         = 86_400_000

// A failed write is retried about once an hour. Slightly less, so an hourly run never just misses it.
const RETRY_AFTER_MS   = 55 * 60_000
// The sandbox device followed within 11 seconds of a schedule ending.
const FALLBACK_CHECKS  = 5
const FALLBACK_WAIT_MS = 5_000

// ── Types ─────────────────────────────────────────────────────────────────────

type ReconcileAction = {
  type         : "create" | "update_end" | "move" | "delete" | "end_now"
  thermostat_id: string
  booking_id   : string | null
  starts_at    : string
  ends_at      : string
  reason       : string
  seam_schedule_id?: string
  schedule_id     ?: string   // our thermostat_schedules row
}
type Applied = { fingerprint: string; fallback: VacantKey; deferred: string[] }   // deferred = presets in use, still to be updated
type PlannedAction = ReconcileAction & {
  key    : string                // identifies this exact change for back-off
  grows ?: boolean
  oldEnd?: string
  stops ?: boolean               // was running, starts again later
  roomFor: PlannedAction[]       // a shorter end that only makes room for these
}

export type ReconcileResult = {
  property_id    : string
  property_name  : string
  dry_run        : boolean
  actions        : ReconcileAction[]
  clamps         : PresetClamp[]
  errors         : string[]
  deferred       : string[]   // failed before, not attempted in this run
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Fails closed: a failed read must never look like "no bookings" or "no schedules". */
async function load(label: string, query: PromiseLike<{ data: any; error: any }>): Promise<any[]> {
  const { data, error } = await query
  if (error) throw new Error(`Could not load ${label}: ${error.message}`)
  return data ?? []
}

/** Our own database refused a row. sent = the device call before it had worked. */
class NotSavedError extends Error {
  constructor(message: string, public readonly sent: boolean) { super(message) }
}

async function save(label: string, query: PromiseLike<{ error: any }>, sent = true): Promise<void> {
  let error: any
  try { ({ error } = await query) } catch (e) { error = e }
  if (error) throw new NotSavedError(`${label} was not saved: ${error.message ?? error}`, sent)
}

/** A schedule that moves into another one's current place goes after it. */
function outOfTheWayFirst<U extends { row: ExistingRow; start: number; end: number }>(moves: U[]): U[] {
  const left = [...moves], out: U[] = []
  while (left.length > 0) {
    const i = left.findIndex(m => !left.some(x => x !== m && ms(x.row.starts_at) <= m.end && m.start <= ms(x.row.ends_at)))
    out.push(...left.splice(Math.max(i, 0), 1))
  }
  return out
}

const iso = (t: number) => new Date(t).toISOString()

// ── Main reconcile ─────────────────────────────────────────────────────────────

export async function reconcileAll(
  forceDryRun = false,
  deps: { admin?: ReturnType<typeof createAdminClient>; provider?: ThermostatProvider; now?: Date; outdoor?: (lat: number | null, lon: number | null) => Promise<number | null>; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ReconcileResult[]> {
  const admin = deps.admin ?? createAdminClient()
  const outdoor = deps.outdoor ?? ((lat, lon) => getOutdoorTempF(lat, lon))
  const sleep = deps.sleep ?? ((t: number) => new Promise<void>(r => setTimeout(r, t)))

  // Load master switch
  const { data: masterRow } = await admin
    .from("app_settings")
    .select("value")
    .eq("key", "thermostat_automation_enabled")
    .single()
  const masterEnabled = isAutomationEnabled(masterRow?.value)
  if (!masterEnabled && !forceDryRun) {
    return []
  }

  // Load all visible, active properties with group info and POI
  const propData = await load("properties", (admin as any)
    .from("visible_properties")
    .select("id, internal_name, external_name, parent_property_id, is_active, latitude, longitude")
    .eq("is_active", true))

  if (propData.length === 0) return []

  // Installer limits. Fails closed: without them nothing can be clamped, so nothing is written.
  const climateConfig = await loadClimateConfig(admin, propData.map((p: any) => p.id))

  const text = (key: string, fallback: string) => {
    const v = climateConfig.settings[key]
    return typeof v === "string" ? v : fallback
  }
  const apiKey        = text("seam_api_key", "").trim()
  const tz            = text("thermostat_timezone", "America/Chicago")
  const defCiTime     = text("default_checkin_time", DEFAULT_CHECKIN_TIME)
  const defCoTime     = text("default_checkout_time", DEFAULT_CHECKOUT_TIME)
  const workspaceMode = text("seam_workspace_mode", "sandbox")
  const setback       = setbackFrom(climateConfig.settings)

  // Load POI for check-in/check-out times per property
  const poiData = await load("check-in times", (admin as any)
    .from("visible_property_operational_info")
    .select("property_id, check_in_time, check_out_time")
    .in("property_id", propData.map((p: any) => p.id)))

  const poiByProperty = new Map<string, { check_in_time: string; check_out_time: string }>()
  for (const poi of (poiData ?? [])) {
    poiByProperty.set(poi.property_id, {
      check_in_time : poi.check_in_time  ?? defCiTime,
      check_out_time: poi.check_out_time ?? defCoTime,
    })
  }

  // Load thermostat settings for all properties
  const settingsData = await load("thermostat settings", (admin as any)
    .from("visible_thermostat_settings")
    .select("*")
    .in("property_id", propData.map((p: any) => p.id)))

  const settingsByProperty = new Map<string, any>()
  for (const s of (settingsData ?? [])) settingsByProperty.set(s.property_id, s)

  // Load thermostats
  const thermostatData = await load("thermostats", (admin as any)
    .from("visible_thermostats")
    .select("*")
    .in("property_id", propData.map((p: any) => p.id)))

  const thermostatsByProperty = new Map<string, any[]>()
  for (const t of (thermostatData ?? [])) {
    const arr = thermostatsByProperty.get(t.property_id) ?? []
    arr.push(t)
    thermostatsByProperty.set(t.property_id, arr)
  }

  // Build property groups to find siblings
  const groups    = buildPropertyGroups(propData as any[])
  const groupAllIds = new Map<string, string[]>()
  for (const g of groups) {
    for (const memberId of g.allIds) groupAllIds.set(memberId, g.allIds)
  }

  // Date range: today → today + LOOKAHEAD_DAYS
  const now     = deps.now ?? new Date()
  // Far enough around to tell how long the current gap and the last planned one are.
  const gapDays  = Math.ceil(Math.max(setback.minGapHours, setback.shallowGapHours) / 24) + 1
  const fromStr  = new Date(now.getTime() - Math.max(LOOKBACK_DAYS, gapDays) * DAY_MS).toISOString().slice(0, 10)
  const endStr   = new Date(now.getTime() + LOOKAHEAD_DAYS * 86_400_000).toISOString().slice(0, 10)

  // Load bookings for all visible properties in lookahead window
  const bookingData = await load("bookings", (admin as any)
    .from("visible_bookings")
    .select("id, property_id, arrival, departure")
    .neq("status", "cancelled")
    .eq("is_block", false)
    .lt("arrival", new Date(now.getTime() + (LOOKAHEAD_DAYS + gapDays) * DAY_MS).toISOString().slice(0, 10))
    .gte("departure", fromStr))

  const knownBookings = new Set<string>(bookingData.map((b: any) => b.id))
  const bookingsByProperty = new Map<string, any[]>()
  for (const b of (bookingData ?? [])) {
    const arr = bookingsByProperty.get(b.property_id) ?? []
    arr.push(b)
    bookingsByProperty.set(b.property_id, arr)
  }

  // Load existing thermostat_schedules
  const thermostatIds = (thermostatData ?? []).map((t: any) => t.id)
  const existingSchedules = thermostatIds.length > 0
    ? await load("thermostat schedules", (admin as any)
        .from("visible_thermostat_schedules")
        .select("*")
        .in("thermostat_id", thermostatIds)
        .not("status", "in", '("done","cancelled","failed")'))
    : []

  const schedulesByThermostat = new Map<string, any[]>()
  for (const s of (existingSchedules ?? [])) {
    const arr = schedulesByThermostat.get(s.thermostat_id) ?? []
    arr.push(s)
    schedulesByThermostat.set(s.thermostat_id, arr)
  }

  // Open write failures, for back-off. Kept in thermostat_events so no extra table is needed.
  const failureRows = thermostatIds.length > 0
    ? await load("thermostat write failures", (admin as any)
        .from("visible_thermostat_events")
        .select("id, thermostat_id, request, response, occurred_at")
        .eq("action", "write_failed")
        .in("thermostat_id", thermostatIds)
        .gte("occurred_at", new Date(now.getTime() - LOOKAHEAD_DAYS * DAY_MS).toISOString())
        .order("occurred_at", { ascending: true }))
    : []
  const failures = new Map<string, any>()
  for (const f of failureRows) {
    if (f.response?.resolved_at) failures.delete(`${f.thermostat_id}|${f.request?.key}`)
    else                         failures.set(`${f.thermostat_id}|${f.request?.key}`, f)
  }

  // What each device was last given: its presets and its fallback.
  const appliedRows = thermostatIds.length > 0
    ? await load("applied presets", (admin as any)
        .from("visible_thermostat_events")
        .select("thermostat_id, response, occurred_at")
        .eq("action", "presets_applied")
        .in("thermostat_id", thermostatIds)
        .order("occurred_at", { ascending: true }))
    : []
  const appliedBy = new Map<string, Applied>()
  for (const a of appliedRows) appliedBy.set(a.thermostat_id, { fingerprint: a.response?.fingerprint, fallback: a.response?.fallback, deferred: a.response?.deferred ?? [] })

  // Build Seam provider if we have an API key
  let provider: ThermostatProvider | null = deps.provider ?? null
  if (!provider && apiKey) {
    try { provider = createSeamProvider(apiKey) } catch { /* dry-run still proceeds */ }
  }

  const results: ReconcileResult[] = []

  for (const prop of propData as any[]) {
    const settings = settingsByProperty.get(prop.id)
    if (!settings?.enabled) continue
    // Fixed temperature (monitor only): never planned, previewed or written to. Alerts watch it.
    if (isFixedMode(settings)) continue

    const propThermostats = thermostatsByProperty.get(prop.id) ?? []
    if (propThermostats.length === 0) continue

    const isDryRun = forceDryRun || settings.dry_run || !masterEnabled
    const propName = prop.internal_name || prop.external_name

    const result: ReconcileResult = {
      property_id  : prop.id,
      property_name: propName,
      dry_run      : isDryRun,
      actions      : [],
      clamps       : [],
      errors       : [],
      deferred     : [],
    }

    // Gather bookings for the whole group
    const memberIds = groupAllIds.get(prop.id) ?? [prop.id]
    const groupBookings: Array<{ arrival: string; departure: string; booking_id: string }> = []
    for (const memberId of memberIds) {
      for (const b of (bookingsByProperty.get(memberId) ?? [])) {
        groupBookings.push({ arrival: b.arrival, departure: b.departure, booking_id: b.id })
      }
    }

    const limits       = limitsOf(climateConfig.climateFor(prop.id))
    const presetParams = {
      occupied_heat: settings.occupied_heat,
      occupied_cool: settings.occupied_cool,
      vacant_heat  : settings.vacant_heat,
      vacant_cool  : settings.vacant_cool,
      freeze_floor : settings.freeze_floor,
      limits,
      min_gap_f    : minGapOf(climateConfig.settings),
      shallow_heat   : setback.shallowHeatF,
      shallow_cool   : setback.shallowCoolF,
      vacant_cool_cap: setback.coolCapF,
    }
    const planned = clampPresets(presetParams)
    result.clamps = planned.clamps

    const poi  = poiByProperty.get(prop.id)
    const checkIn = poi?.check_in_time ?? defCiTime

    // The weather is only asked for when a check-in is close enough for it to matter.
    const withinMs = weatherWindowMs(setback, settings.warmup_minutes)
    const soon     = groupBookings.some(b => {
      try { const t = ms(localToUtc(b.arrival, checkIn, tz)) - now.getTime(); return t > 0 && t <= withinMs } catch { return false }
    })
    const place    = prop.latitude != null && prop.longitude != null ? prop : propData.find((p: any) => p.id === prop.parent_property_id)
    const tempF    = soon ? await outdoor(toNumOrNull(place?.latitude), toNumOrNull(place?.longitude)).catch(() => null) : null
    const keepStarts = new Map<string, number>()
    for (const t of propThermostats) for (const r of schedulesByThermostat.get(t.id) ?? []) {
      if (r.booking_id) keepStarts.set(r.booking_id, Math.min(ms(r.starts_at), keepStarts.get(r.booking_id) ?? Infinity))
    }
    const plan = planWindows(groupBookings, {
      checkIn,
      checkOut     : poi?.check_out_time ?? defCoTime,
      tz,
      warmupMinutes: settings.warmup_minutes,
      bufferMinutes: settings.checkout_buffer_minutes,
      now          : now.getTime(),
      setback,
      near         : { withinMs, minutes: warmupMinutes(settings.warmup_minutes, tempF, setback), longestMinutes: longestWarmup(setback, settings.warmup_minutes) },
      keepStarts,
      horizon      : endStr,
    })
    // While the setpoints are kept through a short gap, the fallback stays whatever it is.
    const wantFallback: VacantKey | null = plan.gap === "hold" ? null : plan.gap === "shallow" ? "vacant_shallow" : "vacant"
    const held = new Set(plan.problems.flatMap(p => p.booking_ids))
    for (const p of plan.problems) {
      const msg = `booking ${p.booking_ids.join(", ")}: ${p.message}`
      result.errors.push(msg)
      await admin.from("sync_log").insert({
        property_id  : prop.id,
        sync_type    : "thermostat_write",
        status       : "error",
        error_message: msg,
        metadata     : { action: "plan", dry_run: isDryRun },
      })
    }

    for (const thermostat of propThermostats) {
      const live     = !isDryRun && provider ? provider : null
      const nowMs    = now.getTime()
      const existing = [...(schedulesByThermostat.get(thermostat.id) ?? [])] as ExistingRow[]
      let   diff     = diffSchedules(existing, plan.wanted, { now: nowMs, live: !!live, heldBookingIds: held })

      // ── Failures: logged once per reason, retried at most once per back-off period ──
      const failureOf = (key: string) => failures.get(`${thermostat.id}|${key}`)
      const backedOff = (key: string) => {
        const last = failureOf(key)?.response?.last_attempt_at
        return !!last && nowMs - ms(last) < RETRY_AFTER_MS
      }
      const logError = async (action: string, msg: string, extra: Record<string, unknown> = {}) => {
        await admin.from("sync_log").insert({
          property_id  : prop.id,
          sync_type    : "thermostat_write",
          status       : "error",
          error_message: msg,
          metadata     : { action, thermostat_id: thermostat.id, ...extra },
        })
      }
      /** Returns true when this reason is new and was logged. */
      const fail = async (key: string, action: string, msg: string, extra: Record<string, unknown> = {}): Promise<boolean> => {
        result.errors.push(`${action} failed: ${msg}`)
        // Request ids and links differ on every attempt; they are not a new reason.
        const reason = msg.replace(/https?:\/\/\S+|[0-9a-f]{8}-[0-9a-f-]{27}/gi, "…")
        const prev   = failureOf(key)
        if (prev && prev.response?.reason === reason) {
          prev.response = { ...prev.response, attempts: (prev.response.attempts ?? 1) + 1, last_attempt_at: now.toISOString() }
          await (admin as any).from("thermostat_events").update({ response: prev.response }).eq("id", prev.id)
          return false
        }
        if (prev) await (admin as any).from("thermostat_events").update({ response: { ...prev.response, resolved_at: now.toISOString() } }).eq("id", prev.id)
        if (extra.severity === "critical") console.error(`[thermostat] critical: property=${prop.id} thermostat=${thermostat.id} ${action}: ${msg}`)
        await (admin as any).from("thermostat_events").insert({
          property_id  : prop.id,
          thermostat_id: thermostat.id,
          occurred_at  : now.toISOString(),
          action       : "write_failed",
          request      : { key, action },
          response     : { error: msg, reason, attempts: 1, last_attempt_at: now.toISOString(), ...extra },
          source       : "cron",
        })
        await logError(action, msg, extra)
        return true
      }
      const succeed = async (key: string) => {
        const prev = failureOf(key)
        if (!prev) return
        await (admin as any).from("thermostat_events").update({ response: { ...prev.response, resolved_at: now.toISOString() } }).eq("id", prev.id)
        failures.delete(`${thermostat.id}|${key}`)
      }

      const isVacant = async (p: ThermostatProvider) =>
        VACANT_KEYS.includes((await p.getState(thermostat.seam_device_id)).active_climate_preset_key ?? "")
      /** The device follows a few seconds after the schedule ends. */
      const fellBack = async (p: ThermostatProvider): Promise<boolean> => {
        for (let i = 0; i < FALLBACK_CHECKS; i++) {
          if (i > 0) await sleep(FALLBACK_WAIT_MS)
          try { if (await isVacant(p)) return true } catch { /* counts as not confirmed */ }
        }
        return false
      }

      // Moved to a later stay while running, but not seen on the vacant preset yet: look again (read-only).
      if (live) {
        for (const row of existing.filter(r => ms(r.starts_at) > nowMs && failureOf(`fallback|${r.id}`))) {
          if (plan.wanted.some(w => w.start <= nowMs) || await isVacant(live).catch(() => false)) await succeed(`fallback|${row.id}`)
        }
      }

      // ── Already over: close our row, nothing to send ──
      if (!forceDryRun) {
        for (const row of diff.finished) {
          const key = `fallback|${row.id}`
          if (failureOf(key)) {
            // Ended early but not seen on the vacant preset yet: look again (read-only), for a day.
            const moot = plan.wanted.some(w => w.start <= nowMs) || nowMs - ms(row.ends_at) > DAY_MS
            if (!moot && live && !(await isVacant(live).catch(() => false))) continue
            await succeed(key)
          }
          await (admin as any).from("thermostat_schedules").update({ status: "done" }).eq("id", row.id)
        }
      }

      const presetsKey = `presets|${JSON.stringify(presetParams)}`
      const makePlan = () => {
        // Nothing may start in the gap after something that ended or is being ended now.
        const lastEnd  = Math.max(0, ...diff.finished.map(r => ms(r.ends_at)), ...(diff.ends.length > 0 ? [nowMs] : []))
        const startFor = (t: number) => Math.max(t, t <= nowMs ? nowMs : 0, lastEnd > 0 ? lastEnd + SCHEDULE_GAP_MS : 0)
        const base = (row: ExistingRow | null, w: Wanted | null) => ({
          thermostat_id   : thermostat.id as string,
          booking_id      : row?.booking_id && (!w || w.booking_ids.includes(row.booking_id)) ? row.booking_id : w?.booking_id ?? null,
          seam_schedule_id: row?.seam_schedule_id ?? undefined,
          schedule_id     : row?.id,
          roomFor         : [] as PlannedAction[],
        })
        const updateEnd = diff.updates.filter(u => !u.move).map(({ row, wanted, start, end }) => ({
          ...base(row, wanted), type: "update_end" as const, key: `${row.id}|${start}|${end}`,
          starts_at: row.starts_at, ends_at: iso(end), reason: "End time changed",
          grows: end > ms(row.ends_at), oldEnd: row.ends_at,
        }))

        // Order matters: room is made first, so a longer or moved stay never meets an old schedule.
        const all: PlannedAction[] = [
          ...diff.deletes.map(row => ({
            ...base(row, null), type: "delete" as const, key: `${row.id}|remove`,
            starts_at: row.starts_at, ends_at: row.ends_at, reason: "No longer in plan",
          })),
          ...diff.ends.map(row => ({
            ...base(row, null), type: "end_now" as const, key: `${row.id}|remove`,
            // Deleting a running schedule leaves the device on its settings; ending it does not.
            starts_at: row.starts_at, ends_at: iso(Math.max(nowMs, ms(row.starts_at) + 1000)), reason: "Running, but no longer in plan",
          })),
          ...updateEnd.filter(a => !a.grows),
          ...outOfTheWayFirst(diff.updates.filter(u => u.move)).map(({ row, wanted, start, end }) => ({
            ...base(row, wanted), type: "move" as const, key: `${row.id}|${start}|${end}`,
            starts_at: iso(startFor(start)), ends_at: iso(end), reason: "Start time changed",
            stops: ms(row.starts_at) <= nowMs && startFor(start) > nowMs && !diff.updates.some(u => u.row !== row && ms(u.row.starts_at) <= nowMs),
          })),
          ...updateEnd.filter(a => a.grows),
          ...diff.creates.map(({ row, wanted }) => ({
            ...base(row, wanted), type: "create" as const, key: `create|${wanted.booking_id}|${wanted.start}|${wanted.end}`,
            starts_at: iso(startFor(wanted.start)), ends_at: iso(wanted.end),
            reason: row ? "Planned here, not on the thermostat yet" : "New schedule",
          })),
        ].filter(a => ms(a.starts_at) < ms(a.ends_at))

        // A schedule that is shortened to make room is tied to whatever needs that room.
        for (const a of all) {
          if (a.type !== "update_end" || a.grows) continue
          a.roomFor = all.filter(x => (x.type === "create" || x.type === "move") &&
            ms(x.starts_at) <= ms(a.oldEnd!) && ms(a.starts_at) <= ms(x.ends_at))
        }

        // Ending a running schedule is retried on every run; everything else backs off.
        const waiting = new Set(all.filter(a =>
          live && a.type !== "end_now" && (backedOff(a.key) || (a.type === "create" && backedOff(presetsKey)))))
        return { all, waiting }
      }
      let { all: plannedActions, waiting } = makePlan()

      // ── Schedules on the device that our rows do not know ──
      // Looked for before anything is changed, so the change is made to what is really there.
      const unsent  = (a: PlannedAction) => (a.type === "delete" || a.type === "end_now") && !a.seam_schedule_id
      if (live && plannedActions.some(a => !waiting.has(a))) {
        let onDevice: DeviceSchedule[] | null = null
        if (!backedOff("list")) {
          try {
            onDevice = await live.listSchedules(thermostat.seam_device_id)
            await succeed("list")
          } catch (err) {
            await fail("list", "list_schedules", err instanceof Error ? err.message : String(err))
          }
        }
        if (onDevice === null) {
          // Without the list, adding could duplicate and dropping could orphan. Both wait.
          for (const a of plannedActions) if (a.type === "create" || unsent(a)) waiting.add(a)
        } else {
          let changed = false
          const put = async (action: string, row: ExistingRow, query: PromiseLike<{ error: any }>) => {
            changed = true
            try {
              await save(action, query)
              await (admin as any).from("thermostat_events").insert({
                property_id: prop.id, thermostat_id: thermostat.id, action, source: "cron",
                request : { schedule_id: row.id, booking_id: row.booking_id },
                response: { seam_schedule_id: row.seam_schedule_id, starts_at: row.starts_at, ends_at: row.ends_at },
              })
            } catch (err) {
              // Used as found for this run; the next run finds it again.
              const msg = err instanceof Error ? err.message : String(err)
              result.errors.push(`${action} failed: ${msg}`)
              await logError(action, msg)
            }
          }
          for (const s of onDevice) {
            const times = { starts_at: s.starts_at, ends_at: s.ends_at }
            const known = existing.find(r => r.seam_schedule_id === s.seam_schedule_id)
            if (known) {
              if (ms(known.starts_at) === ms(s.starts_at) && ms(known.ends_at) === ms(s.ends_at)) continue
              Object.assign(known, times)
              await put("schedule_corrected", known, (admin as any).from("thermostat_schedules").update(times).eq("id", known.id))
              continue
            }
            const bookingId = bookingOfSchedule(s)
            if (ms(s.ends_at) <= nowMs) continue                  // over
            if (bookingId === null) continue                      // not created by this app: left alone
            const draft = existing.find(r => !r.seam_schedule_id && (r.booking_id ?? "") === bookingId && ms(r.starts_at) === ms(s.starts_at))
              ?? existing.find(r => !r.seam_schedule_id && (r.booking_id ?? "") === bookingId)
            if (draft) {
              Object.assign(draft, times, { seam_schedule_id: s.seam_schedule_id })
              await put("schedule_adopted", draft, (admin as any).from("thermostat_schedules")
                .update({ ...times, seam_schedule_id: s.seam_schedule_id })
                .eq("id", draft.id))
            } else {
              const row: ExistingRow = {
                id: crypto.randomUUID(), booking_id: knownBookings.has(bookingId) ? bookingId : null,
                seam_schedule_id: s.seam_schedule_id, ...times,
              }
              existing.push(row)
              await put("schedule_adopted", row, (admin as any).from("thermostat_schedules")
                .insert({ ...row, property_id: prop.id, thermostat_id: thermostat.id, status: "planned" }))
            }
          }
          if (changed) {
            diff = diffSchedules(existing, plan.wanted, { now: nowMs, live: true, heldBookingIds: held })
            ;({ all: plannedActions, waiting } = makePlan())
          }
        }
      }

      // Nothing is shortened to make room for something that has to wait.
      for (const a of plannedActions) if (a.roomFor.some(x => waiting.has(x))) waiting.add(a)
      const actions: PlannedAction[] = []
      for (const a of plannedActions) {
        if (waiting.has(a)) result.deferred.push(`${a.type} ${a.starts_at}: failed before, waiting to retry`)
        else                actions.push(a)
      }
      result.actions.push(...actions)

      const logClamps = async (clamps: PresetClamp[]) => {
        if (clamps.length === 0) return
        result.clamps = clamps
        await (admin as any).from("thermostat_events").insert({
          property_id  : prop.id,
          thermostat_id: thermostat.id,
          action       : "setpoints_clamped",
          request      : presetParams,
          response     : { dry_run: !live, clamps },
          source       : "cron",
        })
        await admin.from("sync_log").insert({
          property_id   : prop.id,
          sync_type     : "thermostat_clamp",
          status        : "success",
          records_synced: 0,
          metadata      : { dry_run: !live, thermostat_id: thermostat.id, clamps },
        })
      }

      const fingerprint = JSON.stringify(presetParams)
      let   applied     = appliedBy.get(thermostat.id) ?? null
      const recordApplied = async (a: Applied) => {
        applied = a
        await (admin as any).from("thermostat_events").insert({
          property_id: prop.id, thermostat_id: thermostat.id, occurred_at: now.toISOString(),
          action: "presets_applied", request: presetParams, response: a, source: "cron",
        })
      }

      // Somebody is in the unit, or a schedule of ours is running: presets in use are not touched.
      const scheduleRunning = () => existing.some(r => r.seam_schedule_id && ms(r.starts_at) <= nowMs && nowMs < ms(r.ends_at))
      const inHouse         = () => plan.wanted.some(w => (w.stays ?? []).some(x => x.checkIn <= nowMs && nowMs < x.checkOut))

      // A schedule activates the "occupied" preset and falls back to a vacant one, so the presets
      // must be on the device, and fit it, before any schedule is created. Runs at most once.
      let prepared: boolean | null = null
      const preparePresets = async (): Promise<boolean> => {
        if (prepared !== null) return prepared
        prepared = false
        if (!live || backedOff(presetsKey)) return prepared
        try {
          const fallback = wantFallback ?? applied?.fallback ?? "vacant"
          const r = await live.ensurePresets({
            device_id: thermostat.seam_device_id, ...presetParams, fallback,
            occupied: inHouse(), runningPreset: scheduleRunning() ? "occupied" : null,
          })
          await logClamps(r.clamps)
          prepared = true
          await succeed(presetsKey)
          const same = applied?.fingerprint === fingerprint && applied?.deferred.join() === r.deferred.join()
          // Once per change, not on every run.
          if (r.deferred.length > 0 && !same) {
            await (admin as any).from("thermostat_events").insert({
              property_id: prop.id, thermostat_id: thermostat.id, occurred_at: now.toISOString(),
              action: "presets_deferred", request: presetParams, source: "cron",
              response: { presets: r.deferred, reason: "in use: the unit is occupied or a schedule is running" },
            })
          }
          if (!same || applied?.fallback !== fallback) await recordApplied({ fingerprint, fallback, deferred: r.deferred })
        } catch (err) {
          const msg     = err instanceof Error ? err.message : String(err)
          const refused = err instanceof DeviceRefusedError
          // Alert-worthy when refused: the device is left without protection from the app until someone acts.
          const isNew = await fail(presetsKey, "ensure_presets", msg, refused ? { device_refused: true, code: err.code, severity: "critical" } : {})
          if (refused && isNew) {
            await (admin as any).from("thermostat_events").insert({
              property_id  : prop.id,
              thermostat_id: thermostat.id,
              action       : "device_refused",
              request      : presetParams,
              response     : { error: msg, code: err.code, severity: "critical" },
              source       : "cron",
            })
          }
        }
        return prepared
      }

      if (!live && diff.creates.length > 0) await logClamps(planned.clamps)

      /** Our row comes first, so a schedule on the device always has a row to be matched to. */
      const saveRow = async (action: ReconcileAction) => {
        const row = {
          booking_id: action.booking_id, seam_schedule_id: null,
          starts_at: action.starts_at, ends_at: action.ends_at, status: "planned",
        }
        if (action.schedule_id) {
          await save("planned schedule", (admin as any).from("thermostat_schedules").update(row).eq("id", action.schedule_id), false)
        } else {
          const id = crypto.randomUUID()
          await save("planned schedule", (admin as any).from("thermostat_schedules")
            .insert({ id, property_id: prop.id, thermostat_id: thermostat.id, ...row }), false)
          action.schedule_id = id
        }
      }

      /** If the id cannot be recorded the schedule stays; the next run finds it on the device. */
      const create = async (p: ThermostatProvider, action: ReconcileAction) => {
        const seamId = await p.createSchedule({
          device_id         : thermostat.seam_device_id,
          climate_preset_key: "occupied",
          starts_at         : action.starts_at,
          ends_at           : action.ends_at,
          name              : scheduleName(action.booking_id),
          limits,
        })
        await save("schedule id", (admin as any).from("thermostat_schedules").update({ seam_schedule_id: seamId }).eq("id", action.schedule_id))
        return seamId
      }

      const madeRoom = new Set<PlannedAction>()
      /** What needed the room failed: give the shortened schedule its end back. */
      const undoRoom = async (p: ThermostatProvider, failedAction: PlannedAction): Promise<boolean> => {
        let ok = true
        for (const a of madeRoom) {
          if (!a.roomFor.includes(failedAction)) continue
          try {
            await p.updateSchedule(a.seam_schedule_id!, { ends_at: iso(ms(a.oldEnd!)) })
            madeRoom.delete(a)
            await save("restored end", (admin as any).from("thermostat_schedules").update({ ends_at: iso(ms(a.oldEnd!)) }).eq("id", a.schedule_id))
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (err instanceof NotSavedError) { await logError("restore", msg); continue }   // the device is right; our row is corrected from it
            ok = false
            result.errors.push(`schedule stays shortened: ${msg}`)
            console.error(`[thermostat] critical: property=${prop.id} thermostat=${thermostat.id} schedule stays shortened: ${msg}`)
            await logError("restore", msg, { severity: "critical", schedule_id: a.schedule_id })
          }
        }
        return ok
      }

      // A device the app has already set up follows the settings and the gap it is heading for.
      // Before the schedule changes below, so one that ends now falls back to the right preset.
      if (live && applied) {
        const before = (applied as Applied).fallback
        const held = (applied as Applied).deferred.length > 0 && !inHouse() && !scheduleRunning()
        if ((applied as Applied).fingerprint !== fingerprint || held) await preparePresets()
        const key = `fallback_preset|${wantFallback}|${fingerprint}`
        if (wantFallback && before !== wantFallback && !backedOff(key)) {
          try {
            // Already done if the presets were just written with it.
            if ((applied as Applied).fallback !== wantFallback) {
              await live.setFallback(thermostat.seam_device_id, wantFallback, limits)
            }
            // Empty right now: the new setback applies at once, unless somebody chose something else.
            if (!plan.wanted.some(w => w.start <= nowMs && nowMs < w.end)) {
              const active = (await live.getState(thermostat.seam_device_id)).active_climate_preset_key
              if (active !== wantFallback && VACANT_KEYS.includes(active ?? "")) {
                await live.setPreset(thermostat.seam_device_id, wantFallback, limits)
              }
            }
            await succeed(key)
            if ((applied as Applied).fallback !== wantFallback) await recordApplied({ ...(applied as Applied), fallback: wantFallback })
          } catch (err) {
            await fail(key, "set_fallback", err instanceof Error ? err.message : String(err))
          }
        }
      }

      // Presets and our rows first. A create that cannot get them is not attempted, and nothing
      // is shortened for it.
      if (live) {
        const skip = new Set<PlannedAction>()
        for (const a of actions.filter(x => x.type === "create")) {
          if (!(await preparePresets())) { skip.add(a); continue }   // error already recorded
          try {
            await saveRow(a)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            result.errors.push(`create failed: ${msg}`)
            await logError("create", msg)
            skip.add(a)
          }
        }
        for (const a of actions) if (a.roomFor.some(x => skip.has(x))) skip.add(a)
        actions.splice(0, actions.length, ...actions.filter(a => !skip.has(a)))
      }

      // Execute actions (or just log them in dry-run)
      for (const action of actions) {
        const logEntry = {
          property_id  : prop.id,
          thermostat_id: thermostat.id,
          action       : action.type,
          request      : { starts_at: action.starts_at, ends_at: action.ends_at, booking_id: action.booking_id },
          response     : null as any,
          source       : "cron" as const,
        }

        if (!live) {
          // Dry-run: write planned event, no Seam call
          await (admin as any).from("thermostat_events").insert({
            ...logEntry,
            response: { dry_run: true, action: action.type, reason: action.reason },
          })

          if (action.type === "create") {
            await (admin as any).from("thermostat_schedules").insert({
              property_id  : prop.id,
              thermostat_id: thermostat.id,
              booking_id   : action.booking_id,
              starts_at    : action.starts_at,
              ends_at      : action.ends_at,
              status       : "planned",
            })
          } else if (!action.seam_schedule_id) {
            // Only a planned row of our own. Rows for real schedules are left as the device has them.
            await (admin as any).from("thermostat_schedules")
              .update(action.type === "delete" || action.type === "end_now"
                ? { status: "cancelled" }
                : { starts_at: action.starts_at, ends_at: action.ends_at })
              .eq("id", action.schedule_id)
          }

          // Log to sync_log per CONVENTIONS
          await admin.from("sync_log").insert({
            property_id   : prop.id,
            sync_type     : "thermostat_write",
            status        : "success",
            records_synced: 0,
            metadata      : { dry_run: true, action: action.type, thermostat_id: thermostat.id },
          })

          continue
        }

        // Live execution. A failed write never removes anything: whatever is on the device stays.
        try {
          if (action.type === "create") {
            logEntry.response = { seam_schedule_id: await create(live, action) }
          } else if (action.type === "delete") {
            // Only schedules that have not started, and that no stay needs.
            if (action.seam_schedule_id) await live.deleteSchedule(action.seam_schedule_id)
            await save("cancelled schedule", (admin as any).from("thermostat_schedules").update({ status: "cancelled" }).eq("id", action.schedule_id))
            logEntry.response = { deleted: action.seam_schedule_id ?? null }
          } else if (action.type === "end_now") {
            if (!action.seam_schedule_id) {
              await save("cancelled schedule", (admin as any).from("thermostat_schedules").update({ status: "cancelled" }).eq("id", action.schedule_id))
              logEntry.response = { deleted: null }
            } else {
              try {
                await live.updateSchedule(action.seam_schedule_id, { ends_at: action.ends_at })
              } catch (err) {
                if (!(err instanceof ScheduleMissingError)) throw err   // gone already; the device still has to be checked
              }
              await save("ended schedule", (admin as any).from("thermostat_schedules").update({ ends_at: action.ends_at }).eq("id", action.schedule_id))
              const confirmed = await fellBack(live)
              if (confirmed) {
                await (admin as any).from("thermostat_schedules").update({ status: "done" }).eq("id", action.schedule_id)
              } else {
                await fail(`fallback|${action.schedule_id}`, "fallback", "schedule ended, but the device is not on the vacant preset", { severity: "critical" })
              }
              logEntry.response = { ended_at: action.ends_at, on_vacant_preset: confirmed }
            }
          } else if (action.seam_schedule_id) {
            // update_end or move. Seam first: our row only changes once the device's schedule has.
            const change = action.type === "move"
              ? { starts_at: action.starts_at, ends_at: action.ends_at }
              : { ends_at: action.ends_at }
            try {
              await live.updateSchedule(action.seam_schedule_id, change)
              if (action.roomFor.length > 0) madeRoom.add(action)   // on the device already, whatever our save does
              await save("changed schedule", (admin as any).from("thermostat_schedules")
                .update(action.type === "move" ? { ...change, booking_id: action.booking_id } : change)
                .eq("id", action.schedule_id))
              logEntry.response = { updated: change }
              if (action.type === "move" && action.stops) {
                const confirmed = await fellBack(live)
                if (!confirmed) await fail(`fallback|${action.schedule_id}`, "fallback", "schedule moved to a later stay, but the device is not on the vacant preset", { severity: "critical" })
                logEntry.response = { updated: change, on_vacant_preset: confirmed }
              }
            } catch (err) {
              // Only a schedule that no longer exists may be created again: there is nothing left to
              // lose. Seam refuses overlaps, so a replacement cannot be made while the old one exists.
              if (!(err instanceof ScheduleMissingError)) throw err
              if (!(await preparePresets())) { await undoRoom(live, action); continue }
              const again = { ...action, starts_at: iso(Math.max(ms(action.starts_at), nowMs)) }
              await saveRow(again)
              logEntry.response = {
                recreated       : true,
                old_schedule_id : action.seam_schedule_id,
                seam_schedule_id: await create(live, again),
                reason          : err.message,
              }
            }
          }

          await succeed(action.key)
          await (admin as any).from("thermostat_events").insert(logEntry)
          await admin.from("sync_log").insert({
            property_id   : prop.id,
            sync_type     : "thermostat_write",
            status        : "success",
            records_synced: 1,
            metadata      : { action: action.type, thermostat_id: thermostat.id, workspace_mode: workspaceMode },
          })
        } catch (err) {
          const msg      = err instanceof Error ? err.message : String(err)
          // The device is as planned if only our own row is missing; otherwise give back what was shortened.
          const undone = (err instanceof NotSavedError && err.sent) || await undoRoom(live, action)
          if (!undone) {
            // A stay lost part of its schedule, so this one is not backed off: the next run tries again.
            result.errors.push(`${action.type} failed: ${msg}`)
            await logError(action.type, msg, { severity: "critical" })
          } else if (err instanceof NotSavedError) {
            // Our own database: nothing on the device is undone for it. The next run finds the schedule or tries again.
            result.errors.push(`${action.type} failed: ${msg}`)
            await logError(action.type, msg)
          } else {
            await fail(action.key, action.type, msg, action.type === "end_now" ? { severity: "critical" } : {})
          }
        }
      }
    }

    results.push(result)
  }

  return results
}
