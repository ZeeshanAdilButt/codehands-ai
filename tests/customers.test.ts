/** Who a message is from, which workflow it goes to, and that a repeat of it never makes a second run. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@ap/control-api'
import { basicLib, deploy, miniPlatform, T } from './helpers.ts'

const flow = (name: string) => `workflow: ${name}\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  end: { use: code/double, in: { n: $.nodes.start.n } }\nedges:\n  - start -> end\n`
const U = 't2'
const from = (address: string) => ({ from: address, subject: 'Hello', body: 'Hi' })
let p: Platform
const customers = () => p.services.customers
const who = async (payload: unknown, headers?: Record<string, string>) => {
  const r = await customers().resolve(T, { workflow: 'answers', payload, headers, ownWorkflow: true })
  return [r.customer ?? null, r.recognised?.by ?? null]
}
const workflowOf = async (id: string) => {
  const { run } = (await p.services.runs.get(T, id, { summary: true }))!
  return [run.workflow, run.askedWorkflow ?? null]
}

beforeAll(async () => {
  p = await miniPlatform(basicLib)
  await p.services.admin.ensureTenant(U)
  await deploy(p, flow('answers'))
  await deploy(p, flow('contoso-answers'))
  await customers().create(T, { name: 'Contoso', match: [{ kind: 'domain', value: '@Contoso.example' }, { kind: 'field', path: 'order.account', values: ['C-1', 'C-2'] }] }, 'dana')
  await customers().create(T, { name: 'Fabrikam', match: [{ kind: 'address', value: 'Bo <bo@contoso.example>' }, { kind: 'header', name: 'X-Shop', value: '12' }, { kind: 'field', path: '$.kind', values: ['F'] }] }, 'dana')
})
afterAll(() => p.close())

describe('recognising a customer', () => {
  it('an address counts before a domain, and only the exact domain counts', async () => {
    expect(await who(from('Ana <ana@contoso.example>'))).toEqual(['contoso', 'domain'])
    expect(await who(from('bo@contoso.example'))).toEqual(['fabrikam', 'address'])
    expect(await who(from('a@mail.contoso.example'))).toEqual([null, null])
  })

  it('an address in the display name is not the sender', async () => {
    expect(await who(from('"bo@contoso.example" <bad@other.example>'))).toEqual([null, null])
  })

  it('reads a header and a field of the data', async () => {
    expect(await who({}, { 'x-shop': '12' })).toEqual(['fabrikam', 'header'])
    expect(await who({ order: { account: 'C-2' } })).toEqual(['contoso', 'field'])
  })

  it('picks nobody when the rules of two customers fit', async () => {
    expect(await who({ order: { account: 'C-1' }, kind: 'F' })).toEqual([null, 'unclear'])
  })

  it('does not recognise an archived customer', async () => {
    await customers().setActive(T, 'contoso', false, 'dana')
    expect(await who(from('ana@contoso.example'))).toEqual([null, null])
    await customers().setActive(T, 'contoso', true, 'dana')
    expect(await who(from('ana@contoso.example'))).toEqual(['contoso', 'domain'])
  })
})

describe('saving a customer', () => {
  const add = (c: object) => customers().create(T, { name: 'Tailspin', ...c } as Parameters<ReturnType<typeof customers>['create']>[1], 'dana')

  it('refuses a rule that another customer has, and names that customer', async () => {
    await expect(add({ match: [{ kind: 'domain', value: 'contoso.example' }] })).rejects.toThrow(/Contoso is already recognised by the domain contoso.example/)
    await expect(add({ match: [{ kind: 'field', path: '$.order.account', values: ['X', 'C-2'] }] })).rejects.toThrow(/Contoso/)
  })

  it('refuses what would match strangers or hold a secret', async () => {
    await expect(add({ match: [{ kind: 'domain', value: 'gmail.com' }] })).rejects.toThrow(/Anybody/)
    await expect(add({ values: { apiToken: 'x' } })).rejects.toThrow(/password or a key/)
    await expect(add({ values: { a: '{{subject}}' } })).rejects.toThrow(/cannot contain/)
    await expect(add({ id: 'a@b.example' })).rejects.toThrow(/cannot be a key/)
  })

  it('checks for clashes again when an archived customer comes back', async () => {
    await customers().create(T, { name: 'Wingtip', match: [{ kind: 'domain', value: 'wingtip.example' }] }, 'dana')
    await customers().setActive(T, 'wingtip', false, 'dana')
    await customers().create(T, { name: 'Wingtip Two', match: [{ kind: 'domain', value: 'wingtip.example' }] }, 'dana')
    await expect(customers().setActive(T, 'wingtip', true, 'dana')).rejects.toThrow(/Wingtip Two/)
  })
})

describe('the own workflow of a customer, and repeats of a message', () => {
  const own = (workflows: Record<string, string>) => customers().update(T, 'contoso', { workflows }, 'dana')
  const body = { n: 1, order: { account: 'C-1' } }
  const send = (requestId: string, workflow = 'answers', o: object = {}) => p.services.ingress.api(T, workflow, body, { requestId, ...o })
  beforeEach(() => own({}))

  it('goes to the own workflow and says which one was asked for', async () => {
    await own({ answers: 'contoso-answers' })
    expect(await workflowOf((await send('own-1')).runId)).toEqual(['contoso-answers', 'answers'])
  })

  it('a repeat finds its run, also when the own workflow was set or taken away in between', async () => {
    const before = await send('rep-1')
    await own({ answers: 'contoso-answers' })
    expect(await send('rep-1')).toMatchObject({ runId: before.runId, deduped: true })
    const after = await send('rep-2')
    await own({})
    expect(await send('rep-2')).toMatchObject({ runId: after.runId, deduped: true })
  })

  it('the same request id sent straight to the other workflow is a run of its own', async () => {
    await own({ answers: 'contoso-answers' })
    const a = await send('two-1')
    const b = await send('two-1', 'contoso-answers')
    expect(b.runId).not.toBe(a.runId)
    expect(await send('two-1', 'contoso-answers')).toMatchObject({ runId: b.runId, deduped: true })
  })

  it('six deliveries at once make one run', async () => {
    await own({ answers: 'contoso-answers' })
    const all = await Promise.all(Array.from({ length: 6 }, () => send('many-1')))
    expect(new Set(all.map((r) => r.runId)).size).toBe(1)
    expect(all.filter((r) => !r.deduped)).toHaveLength(1)
  })

  it('a test, and an own workflow that is not live, run what was asked for', async () => {
    await own({ answers: 'contoso-answers' })
    expect(await workflowOf((await send('test-1', 'answers', { test: true })).runId)).toEqual(['answers', null])
    await p.root.query(`delete from bundle_labels where workflow = 'contoso-answers'`)
    expect(await workflowOf((await send('dead-1')).runId)).toEqual(['answers', null])
  })
})

describe('two workspaces', () => {
  it('have their own customers, below the queries too', async () => {
    expect((await customers().list(U)).customers).toEqual([])
    const same = await customers().create(U, { name: 'Contoso', match: [{ kind: 'domain', value: 'contoso.example' }] }, 'x')
    expect(same.id).toBe('contoso')
    expect(await p.root.forTenant(U).query('select id from client_customers')).toHaveLength(1)
    expect(await p.root.forTenant(T).query('select id from client_customers where tenant_id = $1', [U])).toEqual([])
    await expect(p.root.forTenant(U).query(`insert into client_customers (tenant_id, id, name) values ($1, 'z', 'z')`, [T])).rejects.toThrow(/row-level security/)
  })
})
