// Core reconcile logic — talks only to ThermostatProvider interface and Supabase admin client.
// Called by the cron route. Also used for dry-run preview.

import { createAdminClient } from "@/lib/supabase/admin"
import { createSeamProvider } from "./seam"
import { DeviceRefusedError } from "./capabilities"
import { clampPresets, ScheduleNotUpdatableError, type PresetClamp, type ThermostatProvider } from "./provider"
import { isAutomationEnabled } from "@/lib/app-settings"
import { limitsOf, minGapOf } from "./limits"
import { loadClimateConfig } from "./load"
import { diffSchedules, mergeWindows, planWindows, type ExistingRow, type Wanted } from "./schedule-plan"
import { buildPropertyGroups } from "@/lib/property-groups"

const LOOKAHEAD_DAYS = 14
// Dates are local but "today" below is UTC, so a stay must not drop out of the query the evening
// before check-out. Two days also keeps back-to-back stays merged until the next guest is in.
const LOOKBACK_DAYS  = 2

// ── Types ─────────────────────────────────────────────────────────────────────

type ReconcileAction = {
  type         : "create" | "update_end" | "delete"
  thermostat_id: string
  booking_id   : string | null
  starts_at    : string
  ends_at      : string
  reason       : string
  seam_schedule_id?: string
  schedule_id     ?: string   // our thermostat_schedules row
}

export type ReconcileResult = {
  property_id    : string
  property_name  : string
  dry_run        : boolean
  actions        : ReconcileAction[]
  clamps         : PresetClamp[]
  errors         : string[]
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Fails closed: a failed read must never look like "no bookings" or "no schedules". */
async function load(label: string, query: PromiseLike<{ data: any; error: any }>): Promise<any[]> {
  const { data, error } = await query
  if (error) throw new Error(`Could not load ${label}: ${error.message}`)
  return data ?? []
}

async function save(label: string, query: PromiseLike<{ error: any }>): Promise<void> {
  const { error } = await query
  if (error) throw new Error(`${label} was not saved: ${error.message}`)
}

const iso = (t: number) => new Date(t).toISOString()

// ── Main reconcile ─────────────────────────────────────────────────────────────

export async function reconcileAll(
  forceDryRun = false,
  deps: { admin?: ReturnType<typeof createAdminClient>; provider?: ThermostatProvider; now?: Date } = {},
): Promise<ReconcileResult[]> {
  const admin = deps.admin ?? createAdminClient()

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
      const existing = (schedulesByThermostat.get(thermostat.id) ?? []) as ExistingRow[]
      const diff     = diffSchedules(existing, plan.wanted, { now: now.getTime(), live: !!live, heldBookingIds: held })

      // Already over: close our row, nothing to send.
      if (!forceDryRun) {
        for (const row of diff.finished) {
          await (admin as any).from("thermostat_schedules").update({ status: "done" }).eq("id", row.id)
        }
      }

      // Order matters: room is made first, so an extended stay never overlaps the next one.
      const base = (row: ExistingRow | null, w: Wanted | null) => ({
        thermostat_id   : thermostat.id as string,
        booking_id      : row?.booking_id ?? w?.booking_id ?? null,
        seam_schedule_id: row?.seam_schedule_id ?? undefined,
        schedule_id     : row?.id,
      })
      const actions: ReconcileAction[] = [
        ...diff.deletes.map(row => ({
          ...base(row, null), type: "delete" as const,
          starts_at: row.starts_at, ends_at: row.ends_at, reason: "No longer in plan",
        })),
        ...diff.updates.map(({ row, wanted }) => ({
          ...base(row, wanted), type: "update_end" as const,
          starts_at: row.starts_at, ends_at: iso(wanted.end), reason: "End time changed",
        })),
        ...diff.creates.map(({ row, wanted }) => ({
          ...base(row, wanted), type: "create" as const,
          // A stay already under way starts now; its original start may belong to a finished schedule.
          starts_at: iso(Math.max(wanted.start, now.getTime())), ends_at: iso(wanted.end),
          reason: row ? "Planned in a dry run, not on the thermostat yet" : "New schedule",
        })),
      ]
      result.actions.push(...actions)

      const logError = async (action: string, msg: string, extra: Record<string, unknown> = {}) => {
        result.errors.push(`${action} failed: ${msg}`)
        await admin.from("sync_log").insert({
          property_id  : prop.id,
          sync_type    : "thermostat_write",
          status       : "error",
          error_message: msg,
          metadata     : { action, thermostat_id: thermostat.id, ...extra },
        })
      }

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
        if (!live) return prepared
        try {
          await logClamps(await live.ensurePresets({ device_id: thermostat.seam_device_id, ...presetParams }))
          prepared = true
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (err instanceof DeviceRefusedError) {
            // Alert-worthy: this device is left without protection from the app until someone acts.
            console.error(`[thermostat] device refused: property=${prop.id} thermostat=${thermostat.id} ${msg}`)
            await (admin as any).from("thermostat_events").insert({
              property_id  : prop.id,
              thermostat_id: thermostat.id,
              action       : "device_refused",
              request      : presetParams,
              response     : { error: msg, code: err.code, severity: "critical" },
              source       : "cron",
            })
            await logError("ensure_presets", msg, { device_refused: true, code: err.code, severity: "critical" })
          } else {
            await logError("ensure_presets", msg)
          }
        }
        return prepared
      }

      if (diff.creates.length > 0) {
        if (live) await preparePresets()
        else      await logClamps(planned.clamps)
      }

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
            : (admin as any).from("thermostat_schedules").insert({
                property_id: prop.id, thermostat_id: thermostat.id, booking_id: action.booking_id, ...row,
              }))
        } catch (err) {
          // Unrecorded, it would be created again on every run.
          await p.deleteSchedule(seamId)
          throw err
        }
        return seamId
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
              .update(action.type === "delete" ? { status: "cancelled" } : { ends_at: action.ends_at })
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

        // Live execution
        try {
          if (action.type === "create") {
            if (!(await preparePresets())) continue   // error already recorded above
            logEntry.response = { seam_schedule_id: await create(live, action) }
          } else if (action.type === "delete") {
            // Do not remove a stay's schedule when its replacement cannot be created.
            const replaced = action.booking_id !== null &&
              actions.some(a => a.type === "create" && a.booking_id === action.booking_id)
            if (replaced && !(await preparePresets())) continue
            if (action.seam_schedule_id) await live.deleteSchedule(action.seam_schedule_id)
            await save("cancelled schedule", (admin as any).from("thermostat_schedules")
              .update({ status: "cancelled" })
              .eq("id", action.schedule_id))
            logEntry.response = { deleted: action.seam_schedule_id ?? null }
          } else if (action.type === "update_end" && action.seam_schedule_id) {
            // Seam first: our row only changes once the device's schedule has.
            try {
              await live.updateScheduleEnd(action.seam_schedule_id, action.ends_at)
              await save("new end time", (admin as any).from("thermostat_schedules")
                .update({ ends_at: action.ends_at })
                .eq("id", action.schedule_id))
              logEntry.response = { updated_ends_at: action.ends_at }
            } catch (err) {
              if (!(err instanceof ScheduleNotUpdatableError)) throw err
              if (!(await preparePresets())) continue   // keep the old schedule
              await live.deleteSchedule(action.seam_schedule_id)
              // If the create below fails, the next run sees a row that is not on the device and creates it.
              await save("removed schedule", (admin as any).from("thermostat_schedules")
                .update({ seam_schedule_id: null })
                .eq("id", action.schedule_id))
              const starts_at = iso(Math.max(new Date(action.starts_at).getTime(), now.getTime()))
              logEntry.response = {
                recreated       : true,
                old_schedule_id : action.seam_schedule_id,
                seam_schedule_id: await create(live, { ...action, starts_at }),
                reason          : err.message,
              }
            }
          }

          await (admin as any).from("thermostat_events").insert(logEntry)
          await admin.from("sync_log").insert({
            property_id   : prop.id,
            sync_type     : "thermostat_write",
            status        : "success",
            records_synced: 1,
            metadata      : { action: action.type, thermostat_id: thermostat.id, workspace_mode: workspaceMode },
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          await (admin as any).from("thermostat_events").insert({
            ...logEntry,
            response: { error: msg },
          })
          await logError(action.type, msg)
        }
      }
    }

    results.push(result)
  }

  return results
}
