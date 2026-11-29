import Link from "next/link"
import { notFound, redirect } from "next/navigation"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { toReading } from "@/lib/alerts/engine"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const temp = (v: number | null) => (v === null ? "—" : `${v}°`)

export default async function ThermostatReadingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect("/login")
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single()
  if (profile?.role !== "admin") redirect("/overview")
  if (!UUID.test(id)) notFound()

  const db = createAdminClient() as any
  const { data: thermostat } = await db.from("visible_thermostats").select("id, label, property_id, last_seen").eq("id", id).maybeSingle()
  if (!thermostat) notFound()

  const [{ data: property }, { data: rows, error }] = await Promise.all([
    db.from("visible_properties").select("id, internal_name, external_name").eq("id", thermostat.property_id).maybeSingle(),
    db.from("visible_thermostat_readings").select("*").eq("thermostat_id", id).order("recorded_at", { ascending: false }).limit(200),
  ])
  const readings = (rows ?? []).map(toReading)
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago",
  })

  return (
    <div className="p-4 md:p-6 space-y-5 max-w-[1100px]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">{thermostat.label}</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {property && (
            <Link href={`/properties/${property.id}`} className="hover:underline">
              {property.internal_name || property.external_name}
            </Link>
          )}
          {" · last 200 readings"}
        </p>
      </div>

      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        {readings.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted-foreground">
            {error ? "Readings could not be loaded." : "No readings yet."}
          </p>
        ) : (
          <table className="w-full min-w-[760px] text-xs">
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                {["Time (Central)", "Indoor", "Heat set", "Cool set", "Mode", "Running", "Humidity", "Outdoor", "Online", "Source"].map(h => (
                  <th key={h} scope="col" className="px-4 py-2.5 font-medium">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {readings.map((r: ReturnType<typeof toReading>, i: number) => (
                <tr key={`${r.recorded_at}-${i}`} className="text-foreground">
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{fmt(r.recorded_at)}</td>
                  <td className="px-4 py-2 font-medium">{temp(r.indoor_temp_f)}</td>
                  <td className="px-4 py-2">{temp(r.heat_set_f)}</td>
                  <td className="px-4 py-2">{temp(r.cool_set_f)}</td>
                  <td className="px-4 py-2">{r.mode ?? "—"}</td>
                  <td className="px-4 py-2">{r.is_heating ? "Heating" : r.is_cooling ? "Cooling" : r.is_heating === null ? "—" : "Idle"}</td>
                  <td className="px-4 py-2">{r.humidity === null ? "—" : `${Math.round(r.humidity)}%`}</td>
                  <td className="px-4 py-2">{temp(r.outdoor_temp_f)}</td>
                  <td className="px-4 py-2">{r.online === null ? "—" : r.online ? "Yes" : "No"}</td>
                  <td className="px-4 py-2 text-muted-foreground">{r.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
