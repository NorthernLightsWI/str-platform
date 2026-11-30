// Core reconcile logic — talks only to ThermostatProvider interface and Supabase admin client.
// Called by the cron route. Also used for dry-run preview.

import { createAdminClient } from "@/lib/supabase/admin"
import { createSeamProvider } from "./seam"
import { DeviceRefusedError } from "./capabilities"
import { clampPresets, ScheduleMissingError, type PresetClamp, type ThermostatProvider } from "./provider"
import { isAutomationEnabled } from "@/lib/app-settings"
import { limitsOf, minGapOf } from "./limits"
import { loadClimateConfig } from "./load"
import { diffSchedules, mergeWindows, ms, planWindows, SCHEDULE_GAP_MS, type ExistingRow, type Wanted } from "./schedule-plan"
import { buildPropertyGroups } from "@/lib/property-groups"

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
type PlannedAction = ReconcileAction & {
  key    : string          // identifies this exact change for back-off
  absorbs: ExistingRow[]   // schedules deleted only because this one will cover them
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

/** Our own database refused a row after the device call worked. */
class NotSavedError extends Error {}

async function save(label: string, query: PromiseLike<{ error: any }>): Promise<void> {
  const { error } = await query
  if (error) throw new NotSavedError(`${label} was not saved: ${error.message}`)
}

const iso = (t: number) => new Date(t).toISOString()

// ── Main reconcile ─────────────────────────────────────────────────────────────

export async function reconcileAll(
  forceDryRun = false,
  deps: { admin?: ReturnType<typeof createAdminClient>; provider?: ThermostatProvider; now?: Date; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ReconcileResult[]> {
  const admin = deps.admin ?? createAdminClient()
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
    .select("id, internal_name, external_name, parent_property_id, is_active")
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
  const defCiTime     = text("default_checkin_time", "16:00:00")
  const defCoTime     = text("default_checkout_time", "11:00:00")
  const workspaceMode = text("seam_workspace_mode", "sandbox")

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
  const fromStr  = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10)
  const endStr   = new Date(now.getTime() + LOOKAHEAD_DAYS * 86_400_000).toISOString().slice(0, 10)

  // Load bookings for all visible properties in lookahead window
  const bookingData = await load("bookings", (admin as any)
    .from("visible_bookings")
    .select("id, property_id, arrival, departure")
    .neq("status", "cancelled")
    .eq("is_block", false)
    .lt("arrival", endStr)
    .gte("departure", fromStr))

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

  // Build Seam provider if we have an API key
  let provider: ThermostatProvider | null = deps.provider ?? null
  if (!provider && apiKey) {
    try { provider = createSeamProvider(apiKey) } catch { /* dry-run still proceeds */ }
  }

  const results: ReconcileResult[] = []

  for (const prop of propData as any[]) {
    const settings = settingsByProperty.get(prop.id)
    if (!settings?.enabled) continue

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

    const windows = mergeWindows(groupBookings)

    const limits       = limitsOf(climateConfig.climateFor(prop.id))
    const presetParams = {
      occupied_heat: settings.occupied_heat,
      occupied_cool: settings.occupied_cool,
      vacant_heat  : settings.vacant_heat,
      vacant_cool  : settings.vacant_cool,
      freeze_floor : settings.freeze_floor,
      limits,
      min_gap_f    : minGapOf(climateConfig.settings),
    }
    const planned = clampPresets(presetParams)
    result.clamps = planned.clamps

    const poi  = poiByProperty.get(prop.id)
    const plan = planWindows(windows, {
      checkIn      : poi?.check_in_time  ?? defCiTime,
      checkOut     : poi?.check_out_time ?? defCoTime,
      tz,
      warmupMinutes: settings.warmup_minutes,
      bufferMinutes: settings.checkout_buffer_minutes,
      now          : now.getTime(),
    })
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
      const existing = (schedulesByThermostat.get(thermostat.id) ?? []) as ExistingRow[]
      const diff     = diffSchedules(existing, plan.wanted, { now: nowMs, live: !!live, heldBookingIds: held })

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
        (await p.getState(thermostat.seam_device_id)).active_climate_preset_key === "vacant"
      /** The device follows a few seconds after the schedule ends. */
      const fellBack = async (p: ThermostatProvider): Promise<boolean> => {
        for (let i = 0; i < FALLBACK_CHECKS; i++) {
          if (i > 0) await sleep(FALLBACK_WAIT_MS)
          try { if (await isVacant(p)) return true } catch { /* counts as not confirmed */ }
        }
        return false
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

      // Nothing may start in the gap after something that ended or is being ended now.
      const lastEnd  = Math.max(0, ...diff.finished.map(r => ms(r.ends_at)), ...(diff.ends.length > 0 ? [nowMs] : []))
      const startFor = (w: Wanted) => Math.max(w.start, w.start <= nowMs ? nowMs : 0, lastEnd > 0 ? lastEnd + SCHEDULE_GAP_MS : 0)

      const base = (row: ExistingRow | null, w: Wanted | null) => ({
        thermostat_id   : thermostat.id as string,
        booking_id      : w?.booking_id ?? row?.booking_id ?? null,
        seam_schedule_id: row?.seam_schedule_id ?? undefined,
        schedule_id     : row?.id,
        absorbs         : w ? diff.deletes.filter(d => ms(d.starts_at) <= w.end && w.start <= ms(d.ends_at)) : [],
        key             : `${row?.id ?? w?.booking_id}|${w ? `${w.start}|${w.end}` : "remove"}`,
      })
      const updateEnd = diff.updates.filter(u => !u.move).map(({ row, wanted }) => ({
        ...base(row, wanted), type: "update_end" as const,
        starts_at: row.starts_at, ends_at: iso(wanted.end), reason: "End time changed",
        grows: wanted.end > ms(row.ends_at),
      }))

      // Order matters: room is made first, so a longer or moved stay never meets an old schedule.
      const planned_: PlannedAction[] = [
        ...diff.deletes.map(row => ({
          ...base(row, null), type: "delete" as const,
          starts_at: row.starts_at, ends_at: row.ends_at, reason: "No longer in plan",
        })),
        ...diff.ends.map(row => ({
          ...base(row, null), type: "end_now" as const,
          // Deleting a running schedule leaves the device on its settings; ending it does not.
          starts_at: row.starts_at, ends_at: iso(Math.max(nowMs, ms(row.starts_at) + 1000)), reason: "Running, but no longer in plan",
        })),
        ...updateEnd.filter(a => !a.grows),
        ...diff.updates.filter(u => u.move).map(({ row, wanted }) => ({
          ...base(row, wanted), type: "move" as const,
          starts_at: iso(startFor(wanted)), ends_at: iso(wanted.end), reason: "Start time changed",
        })),
        ...updateEnd.filter(a => a.grows),
        ...diff.creates.map(({ row, wanted }) => ({
          ...base(row, wanted), type: "create" as const,
          starts_at: iso(startFor(wanted)), ends_at: iso(wanted.end),
          reason: row ? "Planned in a dry run, not on the thermostat yet" : "New schedule",
        })),
      ].filter(a => ms(a.starts_at) < ms(a.ends_at))

      // Ending a running schedule is retried on every run; everything else backs off.
      const presetsKey = `presets|${JSON.stringify(presetParams)}`
      const actions: PlannedAction[] = []
      const waiting = new Set(planned_.filter(a =>
        live && a.type !== "end_now" && (backedOff(a.key) || (a.type === "create" && backedOff(presetsKey)))))
      // A schedule is not removed while the one that will cover it has to wait.
      const keepRows = new Set([...waiting].flatMap(a => a.absorbs.map(r => r.id)))
      for (const a of planned_) {
        if (waiting.has(a) || (a.type === "delete" && keepRows.has(a.schedule_id!))) result.deferred.push(`${a.type} ${a.starts_at}: failed before, waiting to retry`)
        else      actions.push(a)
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

      // A schedule activates the "occupied" preset and falls back to "vacant", so the presets
      // must be on the device, and fit it, before any schedule is created. Runs at most once.
      let prepared: boolean | null = null
      const preparePresets = async (): Promise<boolean> => {
        if (prepared !== null) return prepared
        prepared = false
        if (!live || backedOff(presetsKey)) return prepared
        try {
          await logClamps(await live.ensurePresets({ device_id: thermostat.seam_device_id, ...presetParams }))
          prepared = true
          await succeed(presetsKey)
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

      const create = async (p: ThermostatProvider, action: ReconcileAction) => {
        const seamId = await p.createSchedule({
          device_id         : thermostat.seam_device_id,
          climate_preset_key: "occupied",
          starts_at         : action.starts_at,
          ends_at           : action.ends_at,
          name              : `Booking ${action.booking_id ?? ""}`,
          limits,
        })
        const row = { seam_schedule_id: seamId, starts_at: action.starts_at, ends_at: action.ends_at, status: "planned" }
        try {
          await save("schedule", action.schedule_id
            ? (admin as any).from("thermostat_schedules").update(row).eq("id", action.schedule_id)
            : (admin as any).from("thermostat_schedules").insert({ property_id: prop.id, thermostat_id: thermostat.id, booking_id: action.booking_id, ...row }))
        } catch (err) {
          // Unrecorded, it could never be changed or ended again. Retried on the next run.
          if (ms(action.starts_at) <= nowMs) await p.updateSchedule(seamId, { ends_at: iso(Math.max(nowMs, ms(action.starts_at) + 1000)) })
          else                               await p.deleteSchedule(seamId)
          throw err
        }
        return seamId
      }

      const removed = new Set<string>()
      /** The change that was to cover these schedules failed: put them back. */
      const restore = async (p: ThermostatProvider, action: PlannedAction) => {
        let ok = true
        for (const r of action.absorbs.filter(x => x.seam_schedule_id && removed.has(x.id))) {
          try {
            await create(p, {
              ...action, type: "create", booking_id: r.booking_id, schedule_id: r.id,
              starts_at: iso(Math.max(ms(r.starts_at), nowMs)), ends_at: r.ends_at,
            })
            removed.delete(r.id)
          } catch (err) {
            ok = false
            const msg = `stay ${r.booking_id ?? r.id} has no schedule: ${err instanceof Error ? err.message : String(err)}`
            result.errors.push(msg)
            console.error(`[thermostat] critical: property=${prop.id} thermostat=${thermostat.id} ${msg}`)
            await logError("restore", msg, { severity: "critical" })
          }
        }
        return ok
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
            if (!(await preparePresets())) { await restore(live, action); continue }   // error already recorded above
            logEntry.response = { seam_schedule_id: await create(live, action) }
          } else if (action.type === "delete") {
            // Only schedules that have not started, and that no stay needs.
            if (action.seam_schedule_id) await live.deleteSchedule(action.seam_schedule_id)
            removed.add(action.schedule_id!)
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
              await save("changed schedule", (admin as any).from("thermostat_schedules")
                .update(action.type === "move" ? { ...change, booking_id: action.booking_id } : change)
                .eq("id", action.schedule_id))
              logEntry.response = { updated: change }
            } catch (err) {
              // Only a schedule that no longer exists may be created again: there is nothing left to
              // lose. Seam refuses overlaps, so a replacement cannot be made while the old one exists.
              if (!(err instanceof ScheduleMissingError)) throw err
              if (!(await preparePresets())) { await restore(live, action); continue }
              const starts_at = iso(Math.max(ms(action.starts_at), nowMs))
              logEntry.response = {
                recreated       : true,
                old_schedule_id : action.seam_schedule_id,
                seam_schedule_id: await create(live, { ...action, starts_at }),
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
          const restored = err instanceof NotSavedError || await restore(live, action)
          if (!restored) {
            // A stay is left without a schedule, so this one is not backed off: the next run tries again.
            result.errors.push(`${action.type} failed: ${msg}`)
            await logError(action.type, msg, { severity: "critical" })
          } else if (err instanceof NotSavedError) {
            // Our own database: the device call worked, so it is simply repeated on the next run.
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
