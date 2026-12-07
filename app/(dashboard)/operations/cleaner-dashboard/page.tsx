import { createClient } from "@/lib/supabase/server"
import { DashboardClient } from "@/components/operations/cleaner-dashboard/dashboard-client"
import { addDays, todayLocal } from "@/lib/local-date"
import { computeSchedule, LOOKBACK_DAYS, MAX_RANGE_DAYS } from "@/lib/cleaning-schedule"
import { loadStayTimes } from "@/lib/stay-times-load"

// Cleaner Dashboard: un-cleaned turnovers ("Needs attention") and upcoming checkouts.
// Reads with the signed-in user's own access (visible_* views), as before; only the check-in/out
// times come from the server-side loader, because cleaners cannot read property_operational_info.
// If a main query fails the page says so; it never shows an empty list in place of an error.

export default async function CleanerDashboardPage() {
  const supabase = await createClient()
  const now      = new Date()
  const today    = todayLocal(now)

  const [propRes, bkRes, cleanRes, progRes, times] = await Promise.all([
    // All visible listings (inactive too) so a unit's listings are grouped; units with no active listing are dropped.
    (supabase as any)
      .from("visible_properties")
      .select("id, external_name, internal_name, city, state, is_active, parent_property_id")
      .order("external_name"),

    // Checkouts from the look-back window through the longest range, plus the next arrivals after them.
    (supabase as any)
      .from("visible_bookings")
      .select("id, property_id, arrival, departure, guest_name, status")
      .neq("is_block", true)
      .neq("status", "cancelled")
      .gte("departure", addDays(today, -LOOKBACK_DAYS))
      .lte("arrival",   addDays(today, MAX_RANGE_DAYS + 365)),

    // Completed cleanings since just before the look-back window ("already cleaned").
    (supabase as any)
      .from("visible_cleaning_records")
      .select("id, property_id, booking_id, scheduled_date, completed_at, status")
      .eq("status", "completed")
      .gte("scheduled_date", addDays(today, -(LOOKBACK_DAYS + 1)))
      .order("completed_at", { ascending: false }),

    // In-progress records (carry notes forward into the card)
    (supabase as any)
      .from("visible_cleaning_records")
      .select("id, property_id, notes")
      .eq("status", "in_progress")
      .gte("scheduled_date", addDays(today, -(LOOKBACK_DAYS + 1))),

    loadStayTimes(),
  ])

  const failed = [
    ["properties", propRes], ["bookings", bkRes], ["cleanings", cleanRes], ["cleanings in progress", progRes],
  ].filter(([, r]) => !r || r.error) as [string, any][]

  let body: React.ReactNode
  if (failed.length) {
    const detail = failed.map(([what, r]) => `${what}: ${r?.error?.message ?? "no response"}`).join("; ")
    console.error("[cleaner-dashboard] could not load:", detail)
    body = (
      <div role="alert" data-testid="dashboard-error" className="rounded-xl border border-destructive/40 bg-destructive/10 px-6 py-10 text-center">
        <p className="text-sm font-semibold text-destructive">The cleaning list could not be loaded</p>
        <p className="mt-1 text-xs text-muted-foreground">Could not read {failed.map(([what]) => what).join(", ")}. Reload the page; if it keeps happening, tell an admin.</p>
      </div>
    )
  } else {
    const { units, attention, upcoming } = computeSchedule({
      props     : propRes.data ?? [],
      bookings  : bkRes.data ?? [],
      cleanings : cleanRes.data ?? [],
      inProgress: progRes.data ?? [],
      timesFor  : times.timesFor,
      now, today,
    })
    body = (
      <DashboardClient
        units={units.map(u => ({ id: u.id, name: u.name }))}
        attention={attention}
        upcoming={upcoming}
        today={today}
        nowISO={now.toISOString()}
        timesWarning={times.error ? "Check-in/out times could not be loaded; showing the default 3:00 PM / 10:00 AM." : null}
      />
    )
  }

  return (
    <div className="p-4 md:p-6 space-y-6 max-w-[1400px]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Cleaner Dashboard</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Turnovers waiting for a clean, and upcoming checkouts. Times are Central.
        </p>
      </div>
      {body}
    </div>
  )
}
