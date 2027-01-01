import type { Http, HttpRequest, HttpResponse, ModelRequest } from '@ap/ports'
import { parseClientTables } from '@ap/core'
import { defineBlueprint } from '@ap/blueprints'
import applyMapping from './components/apply-mapping.ts'
import finalList from './components/final-list.ts'
import loadRows from './components/load-rows.ts'
import mappingSheet from './components/mapping-sheet.ts'
import moveSummary from './components/move-summary.ts'

/** What a careful reader of the manual in `knowledge/` proposes for each old field. */
const PROPOSALS: Record<string, Record<string, string>> = {
  KNR: { to: 'old_number', how: 'copy', why: 'The manual calls it the number of the customer' },
  NAME1: { to: 'name', how: 'copy' },
  STAT: { to: 'status', how: 'codes', codes: '1 = active, 9 = on hold', codes_before: '9 = closed', changed_on: '2016-01-01', changed_by: 'STATDT', why: 'The manual says that 9 meant closed until the end of 2015' },
  STATDT: { to: 'status_since', how: 'date', form: 'DD.MM.YYYY' },
  ERFDAT: { to: 'customer_since', how: 'date', form: 'DD/MM/YYYY or MM/DD/YYYY', why: 'The main office wrote the day first and the branch the month' },
  SALDO: { to: 'balance', how: 'number', form: '1.234,56' },
  ZKNR: { to: 'pays_through', how: 'link' },
  KZ3: { how: 'leave out', why: 'A mark for reminder letters of a program that was switched off in 2009' },
  FAX: { how: 'leave out', why: 'Never filled after 2012' },
  TEL: { to: 'phone', how: 'copy' },
  ORT: { to: 'town', how: 'copy' },
  VKB: { to: 'sales_area', how: 'copy' },
}

/** Plays the model of this sample, so it runs without a key and costs nothing: a step for each field, manual, values, proposal. */
export function mappingModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  if (key === 'map-fields.plan') {
    const old = req.prompt.split('Old fields:\n')[1]?.split('\nNew fields:')[0] ?? ''
    return { steps: [...old.matchAll(/^- (\w+):/gm)].map(([, f]) => ({ id: f, title: f, instruction: `Read the manual and the values of ${f}, and propose where it goes.` })) }
  }
  if (key === 'map-fields.step') {
    const field = /CURRENT STEP\n(\w+):/.exec(req.prompt)?.[1] ?? ''
    const load = /^Load: (.+)$/m.exec(req.prompt)?.[1] ?? ''
    if (!/tool search-knowledge answered/.test(req.prompt)) return { action: 'tool', tool: 'search-knowledge', input: { base: 'old-system-manual', question: `What is ${field}?`, take: 1 } }
    if (!/tool table-find answered/.test(req.prompt)) return { action: 'tool', tool: 'table-find', input: { table: 'migration_fields', where: { load, field } } }
    return { action: 'finish', summary: `Read the manual and the values of ${field}.`, facts: { [field]: PROPOSALS[field] ?? { how: 'open', why: 'The manual does not say what it is' } } }
  }
  if (key === 'map-fields.compact') return { summary: 'The fields above were looked up in the manual and in the values. What was found is in the facts.' }
  return { error: 'the demo model does not know this prompt' }
}

type Customer = Record<string, string | number>

/**
 * The new system, with the faults such systems have. It answers "stored" and cuts a name after 40 characters, rounds a
 * balance to cents, and keeps only the digits of an old number. The same record again replaces the first one.
 */
export class NewSystem implements Http {
  readonly requests: HttpRequest[] = []
  readonly customers = new Map<string, Customer & { load: string }>()
  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    if (req.method === 'PUT' && req.url === '/customers') {
      const { load, records } = req.body as { load: string; records: Customer[] }
      for (const r of records) {
        this.customers.set(String(r.old_number), { ...r, load, old_number: String(r.old_number).replace(/\D/g, ''), name: String(r.name).slice(0, 40), balance: Math.round(Number(r.balance) * 100) / 100 })
      }
      return { status: 200, headers: {}, body: { stored: records.length } }
    }
    const load = /^\/customers\/of-load\/(.+)$/.exec(req.url)?.[1]
    if (req.method === 'GET' && load) return { status: 200, headers: {}, body: { records: [...this.customers.values()].filter((c) => c.load === decodeURIComponent(load)).map(({ load: _, ...c }) => c) } }
    return { status: 404, headers: {}, body: { error: 'not found' } }
  }
}

/** The old system. People worked in it until the first days of December. It can only be read. */
export class OldSystem implements Http {
  readonly requests: HttpRequest[] = []
  private readonly log = [{ number: '7003', at: '2026-11-20 10:15', what: 'NAME1' }, { number: '7005', at: '2026-12-02 09:40', what: 'SALDO' }]
  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    const since = /^\/changes\/KUNDEN\/(.+)$/.exec(req.url)?.[1]
    if (req.method !== 'GET' || !since) return { status: 405, headers: {}, body: { error: 'the old system only answers what changed' } }
    const changes = this.log.filter((c) => c.at > decodeURIComponent(since))
    return { status: 200, headers: {}, body: { count: changes.length, changes } }
  }
}

const TABLES = `tables:
  migration_fields: { columns: { load: text, field: text, filled: integer, different: integer, values: json }, key: [load, field] }
  migration_examples: { columns: { load: text, number: text, record: json }, key: [load, number] }`

export default defineBlueprint(import.meta.url, {
  components: [loadRows, mappingSheet, applyMapping, finalList, moveSummary],
  fakeModel: mappingModel,
  async setup(p, tenantId) {
    const folder = 'blueprint:record-migration'
    const defs = parseClientTables(TABLES)
    const plan = await p.services.clientTables.plan(tenantId, folder, defs)
    if (plan.statements.length) await p.services.clientTables.apply(tenantId, folder, defs, { hash: plan.hash, by: folder })
    const fakes = { old: new OldSystem(), fresh: new NewSystem() }
    for (const [name, http, readOnly] of [['old-system', fakes.old, true], ['new-system', fakes.fresh, false]] as const) {
      const instance = `${tenantId}:${name}`
      p.registerHttp(instance, http)
      await p.services.connections.upsert(tenantId, { name, env: 'live', kind: 'fake', settings: { instance }, readOnly, rateLimitPerMin: 600 })
    }
    return fakes
  },
})
