// Minimal in-memory stand-in for the Supabase query builder. Simulation only.
// visible_<table> views drop rows of hidden properties, like the real ones.

type Row = Record<string, any>

export class FakeSupabase {
  tables: Record<string, Row[]> = {}
  private seq = 1
  /** Optional: refuse an insert like a database constraint would (return the error), or null to allow it. */
  beforeInsert: ((table: string, row: Row) => { code: string; message: string } | null) | null = null

  rows(table: string): Row[] {
    return (this.tables[table] ??= [])
  }

  add(table: string, row: Row): Row {
    const full = { id: row.id ?? `${table}-${this.seq++}`, ...row }
    this.rows(table).push(full)
    return full
  }

  private view(name: string): Row[] {
    if (!name.startsWith("visible_")) return this.rows(name)
    const base   = name.slice("visible_".length)
    const hidden = new Set(this.rows("properties").filter(p => p.is_hidden).map(p => p.id))
    const owner  = new Map(this.rows("thermostats").map(t => [t.id, t.property_id]))
    return this.rows(base).filter(r => {
      const pid = base === "properties" ? r.id : base === "thermostat_readings" ? owner.get(r.thermostat_id) : r.property_id
      return pid == null || !hidden.has(pid)
    })
  }

  from(name: string): any {
    const filters: ((r: Row) => boolean)[] = []
    let op: "select" | "insert" | "update" | "upsert" | "delete" = "select"
    let payload: any = null
    let upsertOpts: any = {}
    let sort: { col: string; asc: boolean } | null = null
    let max = Infinity
    let one: "single" | "maybe" | null = null
    let countOnly = false
    const val = (r: Row, c: string) => (r[c] === undefined ? null : r[c])

    const insertOne = (row: Row): { error: any; row?: Row } => {
      const refused = this.beforeInsert?.(name, row)
      if (refused) return { error: refused }
      if (name === "alerts" && this.rows("alerts").some(a => a.dedupe_key === row.dedupe_key && !a.resolved_at)) {
        return { error: { code: "23505", message: "duplicate key" } }
      }
      // Column defaults the real tables have and some code relies on
      const stamp = new Date().toISOString()
      const base = name === "alerts" ? { resolved_at: null, acknowledged_at: null, notified_at: null }
        : name === "maintenance_issues" ? { created_at: stamp, updated_at: stamp } : {}
      return { error: null, row: this.add(name, { ...base, ...row }) }
    }

    const run = () => {
      if (op === "insert" || op === "upsert") {
        const out: Row[] = []
        for (const row of Array.isArray(payload) ? payload : [payload]) {
          const key = upsertOpts.onConflict
          const hit = op === "upsert" && key && row[key] != null ? this.rows(name).find(r => r[key] === row[key]) : null
          if (hit) { if (!upsertOpts.ignoreDuplicates) Object.assign(hit, row); continue }
          const r = insertOne(row)
          if (r.error) return { data: null, error: r.error }
          out.push(r.row!)
        }
        // .single() / .maybeSingle() after an insert return the row itself, like Supabase
        if (one === "single") return out.length === 1 ? { data: { ...out[0] }, error: null } : { data: null, error: { message: `expected 1 row, got ${out.length}` } }
        if (one === "maybe")  return { data: out[0] ? { ...out[0] } : null, error: null }
        return { data: out, error: null }
      }
      let rows = this.view(name).filter(r => filters.every(f => f(r)))
      if (op === "delete") {
        const gone = new Set(rows)
        this.tables[name] = this.rows(name).filter(r => !gone.has(r))
        return { data: rows.map(r => ({ ...r })), error: null }
      }
      if (op === "update") {
        rows.forEach(r => Object.assign(r, payload))
        return { data: rows.map(r => ({ ...r })), error: null }
      }
      if (sort) {
        const { col, asc } = sort
        rows = [...rows].sort((a, b) => (val(a, col) < val(b, col) ? -1 : val(a, col) > val(b, col) ? 1 : 0) * (asc ? 1 : -1))
      }
      const count = rows.length
      rows = rows.slice(0, max).map(r => ({ ...r }))
      if (countOnly) return { data: null, count, error: null }
      if (one === "single") return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: `expected 1 row, got ${rows.length}` } }
      if (one === "maybe")  return { data: rows[0] ?? null, error: null }
      return { data: rows, error: null }
    }

    const q: any = {
      select: (_c?: string, o?: any) => { countOnly = !!o?.head; return q },
      insert: (p: any) => { op = "insert"; payload = p; return q },
      update: (p: any) => { op = "update"; payload = p; return q },
      delete: () => { op = "delete"; return q },
      upsert: (p: any, o: any = {}) => { op = "upsert"; payload = p; upsertOpts = o; return q },
      eq : (c: string, v: any) => { filters.push(r => val(r, c) === v); return q },
      is : (c: string, v: any) => { filters.push(r => val(r, c) === v); return q },
      neq: (c: string, v: any) => { filters.push(r => val(r, c) !== null && val(r, c) !== v); return q },
      in : (c: string, v: any[]) => { filters.push(r => v.includes(val(r, c))); return q },
      gt : (c: string, v: any) => { filters.push(r => val(r, c) !== null && val(r, c) >  v); return q },
      gte: (c: string, v: any) => { filters.push(r => val(r, c) !== null && val(r, c) >= v); return q },
      lt : (c: string, v: any) => { filters.push(r => val(r, c) !== null && val(r, c) <  v); return q },
      lte: (c: string, v: any) => { filters.push(r => val(r, c) !== null && val(r, c) <= v); return q },
      not: (c: string, o: string, v: any) => {
        if (o === "is") filters.push(r => val(r, c) !== v)
        else if (o === "in") {
          const list = String(v).replace(/[()"]/g, "").split(",")
          filters.push(r => !list.includes(String(val(r, c))))
        } else throw new Error(`fake: not.${o} unsupported`)
        return q
      },
      order: (col: string, o?: any) => { sort = { col, asc: o?.ascending !== false }; return q },
      limit: (n: number) => { max = n; return q },
      single: () => { one = "single"; return q },
      maybeSingle: () => { one = "maybe"; return q },
      then: (res: any, rej: any) => Promise.resolve().then(run).then(res, rej),
    }
    return q
  }
}
