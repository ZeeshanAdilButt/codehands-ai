import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { NotFoundError } from '@ap/core'
import { recording } from '@ap/ports'
import { touchesOf, type DataTouch } from '@ap/services'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

/** The systems that live in this server and answer for a real one. Only their rows are read here. */
const PRACTICE = ['pglite', 'fake']
/** How far back the screens look, and how many rows they show. */
const CALLS = 2000
const ROWS = 100
const TOUCHING = `(e.type in ('call.connection', 'call.http') or (e.type = 'call.tool' and e.data->>'name' like 'table-%'))`
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

type Step = { workflow: string; id: string; label: string }
type Use = Step & { op: 'read' | 'write'; calls: number; last: string | null }
interface Table { name: string; columns: { name: string; type: string }[] | null; uses: Use[] }
interface System { name: string | null; kind: string; practice: boolean; readOnly: boolean; note?: string; steps: Step[]; tables: Table[] }

/** The tables behind the workflows: which systems they reach, which step reads or writes what, and the rows that can be shown. See docs/api.md. */
export function mountData<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't'>) {
  const { connections, clientTables, deployments, runs } = p.services

  /** One of each connection: live, or the first environment it exists in. No secret is looked up for this. */
  const reached = async (tenant: string) => {
    const out = new Map<string, { name: string; env: string; kind: string; readOnly: boolean }>()
    for (const c of await p.root.forTenant(tenant).query('select name, env, kind, read_only from connections order by name, env')) if (!out.has(c.name) || c.env === 'live') out.set(c.name, { name: c.name, env: c.env, kind: c.kind, readOnly: c.read_only })
    return out
  }
  /**
   * What the run page hides is hidden here too. The log is masked when it is written, but a table is not, and a web
   * address may hold a value in a form the mask did not know until it was read.
   */
  const shown = async <T,>(tenant: string, value: T): Promise<T> => JSON.parse((await recording(p.root.forTenant(tenant), tenant)).json(value))
  const columnsOf = async (tenant: string, c: { name: string; env: string }) => {
    const db = await connections.database(tenant, c.name, c.env)
    const rows = await db.query<{ t: string; c: string; type: string }>(`select table_name as t, column_name as c, data_type as type from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position`)
    const out = new Map<string, { name: string; type: string }[]>()
    for (const r of rows) out.set(r.t, [...(out.get(r.t) ?? []), { name: r.c, type: r.type }])
    return { db, tables: out }
  }

  /** What every step of one run read and wrote, in the order it happened. */
  app.get('/v1/runs/:id/data', async (c: Context<E>) => {
    const tenant = k.t(c)
    const id = c.req.param('id')!
    if (!(await runs.get(tenant, id, { summary: true }))) throw new NotFoundError('run not found')
    const events = await p.root.forTenant(tenant).query(`select type, node_id, data from events e where run_id = $1 and node_id is not null and ${TOUCHING} order by seq limit ${CALLS}`, [id])
    const kinds = await reached(tenant)
    const touches = events.flatMap((e) => touchesOf({ type: e.type, nodeId: e.node_id, data: e.data })).map((t: DataTouch) => ({ ...t, practice: t.system !== null && PRACTICE.includes(kinds.get(t.system)?.kind ?? '') }))
    return c.json(await shown(tenant, touches))
  })

  app.get('/v1/data', async (c: Context<E>) => {
    const tenant = k.t(c)
    const db = p.root.forTenant(tenant)
    const all = await reached(tenant)
    const systems = new Map<string | null, System>()
    for (const x of all.values()) systems.set(x.name, { name: x.name, kind: x.kind, practice: PRACTICE.includes(x.kind), readOnly: x.readOnly, steps: [], tables: [] })
    const table = (system: string | null, name: string): Table | undefined => {
      const s = systems.get(system)
      if (!s) return undefined
      let t = s.tables.find((y) => y.name === name)
      if (!t) s.tables.push((t = { name, columns: null, uses: [] }))
      return t
    }
    // the tables that can be looked at: the workspace's own, and those of the pretend databases
    const own = await clientTables.applied(tenant)
    if (own.length) systems.set(null, { name: null, kind: 'own', practice: false, readOnly: false, steps: [], tables: own.map((t) => ({ name: t.name, columns: Object.entries(t.definition.columns).map(([name, type]) => ({ name, type })), uses: [] })) })
    for (const x of all.values()) {
      if (x.kind !== 'pglite') continue
      try {
        for (const [name, columns] of (await columnsOf(tenant, x)).tables) table(x.name, name)!.columns = columns
      } catch {
        systems.get(x.name)!.note = 'This practice database is not running here. It starts with the example that brought it.'
      }
    }
    // the steps set up to use a system, also before the first run
    const labels = new Map<string, string>()
    for (const { workflow } of await db.query('select distinct workflow from bundle_labels order by workflow')) {
      const at = await deployments.labels(tenant, workflow)
      for (const bundleId of new Set(['draft', 'staging', 'canary', 'live'].flatMap((l) => (at[l] ? [at[l]!.bundleId] : [])))) {
        const bundle = await deployments.get(tenant, bundleId)
        if (!bundle) continue
        const registry = await p.componentsOf(tenant, bundle)
        for (const [id, node] of Object.entries(bundle.ir.nodes)) {
          const label = (node as { label?: string }).label ?? id
          labels.set(`${workflow} ${id}`, label)
          const comp = registry.get(node.use)
          const config = { ...(node.config ?? {}), ...(bundle.tuning.nodeConfig[id] ?? {}) }
          const parsed = comp?.config?.safeParse(config)
          const named = Object.values((parsed?.success ? parsed.data : config) as Record<string, unknown>).filter((v): v is string => typeof v === 'string' && all.has(v))
          for (const name of named.length ? named : (comp?.connections ?? [])) {
            const s = systems.get(name)
            if (s && !s.steps.some((y) => y.workflow === workflow && y.id === id)) s.steps.push({ workflow, id, label })
          }
        }
      }
    }
    // what the latest runs did. Answers can be long, so only what became of a web call is read
    const calls = await db.query(
      `select e.type, e.node_id, e.ts, r.workflow, e.data - 'output' as data, case when e.type = 'call.http' and jsonb_typeof(e.data->'output') = 'object' then jsonb_build_object('status', e.data->'output'->'status', 'body', jsonb_build_object('dryRun', e.data->'output'->'body'->'dryRun')) end as output
       from events e join runs r on r.id = e.run_id where e.node_id is not null and ${TOUCHING} order by e.ts desc limit ${CALLS}`)
    for (const e of calls) {
      for (const t of touchesOf({ type: e.type, nodeId: e.node_id, data: { ...e.data, output: e.output } })) {
        if (t.outcome !== 'done' || !t.table) continue
        const to = table(t.system, t.table)
        if (!to) continue
        const use = to.uses.find((u) => u.workflow === e.workflow && u.id === t.step && u.op === t.op)
        if (use) use.calls++
        else to.uses.push({ workflow: e.workflow, id: t.step, label: labels.get(`${e.workflow} ${t.step}`) ?? t.step, op: t.op, calls: 1, last: new Date(e.ts).toISOString() })
      }
    }
    for (const s of systems.values()) s.tables.sort((a, b) => a.name.localeCompare(b.name))
    return c.json({ systems: [...systems.values()], calls: calls.length, limit: CALLS })
  })

  /**
   * The rows of one table. `own` and `practice` are read from the table itself. For any other system there is only what
   * the runs of this workspace wrote there, from their own record: nothing is asked of a real system.
   */
  app.get('/v1/data/rows', async (c: Context<E>) => {
    const tenant = k.t(c)
    const system = c.req.query('system') || null
    const name = z.string().min(1).max(200).parse(c.req.query('table'))
    if (system === null) {
      const def = (await clientTables.applied(tenant)).find((t) => t.name === name)?.definition
      if (!def) throw new NotFoundError('this workspace has no such table')
      const found = []
      for (const env of ['live', 'staging'] as const) for (const values of (await clientTables.rows(tenant, env).find(name, { limit: ROWS })).rows) found.push({ values, env })
      return c.json({ from: 'own', columns: Object.keys(def.columns), rows: await shown(tenant, found), more: found.length >= ROWS })
    }
    const conn = (await reached(tenant)).get(system)
    if (!conn) throw new NotFoundError('this workspace has no such connection')
    if (conn.kind === 'pglite') {
      // a practice database that is not running here has no tables to show
      const there = await columnsOf(tenant, conn).catch(() => undefined)
      const columns = there?.tables.get(name)?.map((x) => x.name)
      if (there && columns) {
        const rows = await there.db.query<Record<string, unknown>>(`select * from ${quoted(name)} limit ${ROWS + 1}`)
        return c.json({ from: 'practice', columns, rows: await shown(tenant, rows.slice(0, ROWS).map((values) => ({ values }))), more: rows.length > ROWS })
      }
    }
    const events = await p.root.forTenant(tenant).query(
      `select e.type, e.node_id, e.ts, e.run_id, r.workflow, e.data from events e join runs r on r.id = e.run_id
       where e.type = 'call.http' and e.node_id is not null and left(e.data->>'name', $1) = $2 order by e.ts desc limit ${CALLS}`, [system.length + 1, `${system}.`])
    const seen = new Set<string>()
    const rows: { values: Record<string, unknown>; run: string; workflow: string; at: string }[] = []
    for (const e of events) {
      const [t] = touchesOf({ type: e.type, nodeId: e.node_id, data: e.data })
      if (!t || t.table !== name || t.op !== 'write' || t.outcome !== 'done') continue
      // the same thing sent twice by one run is one row
      const key = `${e.run_id} ${t.id ?? JSON.stringify(e.data.input?.body)}`
      if (seen.has(key)) continue
      seen.add(key)
      const body = e.data.input?.body
      rows.push({ values: { ...(t.id ? { id: t.id } : {}), ...(body && typeof body === 'object' && !Array.isArray(body) ? body : body === undefined ? {} : { sent: body }) }, run: e.run_id, workflow: e.workflow, at: new Date(e.ts).toISOString() })
    }
    return c.json({ from: 'runs', columns: [...new Set(rows.flatMap((r) => Object.keys(r.values)))], rows: await shown(tenant, rows.slice(0, ROWS)), more: rows.length > ROWS || events.length >= CALLS })
  })
}
