import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeMailbox } from '@ap/adapters'
import { createPlatform, loadEmails, prepareWorkspaceForBlueprint, seedOrderIntake, type Platform } from '@ap/control-api'
import orderIntake from '../blueprints/order-intake/index.ts'

/** Order intake: a customer sends the same order in a second email. */
const T = 'demo-shop'
const first = loadEmails()[0]!
let p: Platform
let seed: Awaited<ReturnType<typeof seedOrderIntake>>
let n = 0

/** A new email with the first sample's order, under its own message id. */
const mail = (po: string, edit = (s: string) => s) => ({
  ...first, messageId: `<repeat-${++n}@northwind.example>`, subject: `Purchase order ${po}`,
  attachments: first.attachments!.map((a) => ({ ...a, data: edit(String(a.data).replace('PO-1042', po)) })),
})
const view = async (runId: string) => {
  await p.worker.drain()
  const v = (await p.services.runs.get(T, runId))!
  return { status: v.run.status, steps: v.nodes.map((x) => x.nodeId), out: (id: string) => v.nodes.find((x) => x.nodeId === id)?.output as any }
}
const receive = async (m: ReturnType<typeof mail>) => {
  const mailbox = new FakeMailbox()
  mailbox.deliver(m)
  const [got] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mailbox)
  return { runId: got!.runId, ...(await view(got!.runId)) }
}
const answer = async (runId: string, decision: 'approved' | 'rejected') => {
  const open = (await p.services.runs.openReviews(T)).find((r) => r.runId === runId)!
  await p.services.runs.answerReview(T, open.id, { decision, by: 'desk' }, { voter: 'desk' })
  return view(runId)
}
const created = (po: string) => seed.erpApi.orders.filter((o) => o.body.reference === po).length

beforeAll(async () => {
  p = await createPlatform({ worker: { retryInMs: 0 } })
  seed = await seedOrderIntake(p, T)
}, 60_000)
afterAll(() => p.close())

describe('the same order in a second email', () => {
  it('goes to a person, and a repeat that is rejected creates nothing', async () => {
    const one = await receive(mail('PO-7001'))
    expect(one.status).toBe('finished')
    const two = await receive(mail('PO-7001'))
    expect(two.status).toBe('waiting')
    expect(two.steps.at(-1)).toBe('again')
    expect(two.out('seen').why[0]).toContain(one.runId.slice(-8))
    expect(created('PO-7001')).toBe(1)
    expect((await answer(two.runId, 'rejected')).status).toBe('finished')
    expect(created('PO-7001')).toBe(1)
  })

  it('is created when the person says that it is a new order', async () => {
    await receive(mail('PO-7002'))
    const two = await receive(mail('PO-7002'))
    expect((await answer(two.runId, 'approved')).status).toBe('finished')
    expect(created('PO-7002')).toBe(2)
  })

  it('is not mistaken for the order of another customer with the same number', async () => {
    await receive(mail('PO-7003'))
    const other = await receive(mail('PO-7003', (s) => s.replace('Northwind Traders', 'Contoso Hardware')))
    expect(other.status).toBe('finished')
    expect(created('PO-7003')).toBe(2)
  })

  it('is found too when the desk had to correct the first one, and not when the desk rejected it', async () => {
    const wrongPrice = (s: string) => s.replace('0.12', '0.50')
    const one = await receive(mail('PO-7004', wrongPrice))
    expect(one.steps.at(-1)).toBe('desk')
    expect((await answer(one.runId, 'rejected')).status).toBe('finished')
    const two = await receive(mail('PO-7004', wrongPrice))
    expect((await answer(two.runId, 'approved')).status).toBe('finished')
    expect(created('PO-7004')).toBe(1)
    expect((await receive(mail('PO-7004'))).steps.at(-1)).toBe('again')
  })

  it('is found inside one email that has the order attached twice', async () => {
    const m = mail('PO-7005')
    const r = await receive({ ...m, attachments: [...m.attachments, { ...m.attachments[0]!, filename: 'copy.txt' }] })
    expect(r.status).toBe('waiting')
    expect(created('PO-7005')).toBe(1)
  })

  it('an order without a number waits, and is created when the person approves it', async () => {
    const before = seed.erpApi.orders.length
    const r = await receive(mail('without a number'))
    expect(r.steps.at(-1)).toBe('again')
    expect(seed.erpApi.orders.length).toBe(before)
    expect((await answer(r.runId, 'approved')).status).toBe('finished')
    expect(seed.erpApi.orders.length).toBe(before + 1)
  })
})

describe('trying it out', () => {
  const claim = (environment: 'live' | 'staging', runId: string, step: string, message: string) =>
    p.tools.get('table-claim')!.call({ table: 'orders_done', key: `try / ${environment}`, about: { message } }, {
      documents: p.documents, tables: p.services.clientTables.rows(T, environment), scope: { tenantId: T, workflow: 'order-intake', nodeId: 'seen', environment, runId, step },
    })

  it('a draft may play the same email again, and still finds the order in a new email or twice in one run', async () => {
    expect(await claim('staging', 'r1', 's1', 'mail-1')).toMatchObject({ mine: true })
    expect(await claim('staging', 'r2', 's2', 'mail-1')).toMatchObject({ mine: true })
    expect(await claim('staging', 'r2', 's3', 'mail-1')).toMatchObject({ mine: false, runId: 'r2' })
    expect(await claim('staging', 'r3', 's4', 'mail-2')).toMatchObject({ mine: false, runId: 'r2' })
  })

  it('live never lets the same email through twice', async () => {
    expect(await claim('live', 'r1', 's1', 'mail-1')).toMatchObject({ mine: true })
    expect(await claim('live', 'r2', 's2', 'mail-1')).toMatchObject({ mine: false, runId: 'r1' })
  })

  it('gives an older workspace the table and leaves its real connections alone', async () => {
    const W = 'older'
    await p.services.admin.ensureTenant(W)
    for (const name of ['erp', 'erp-api']) await p.services.connections.upsert(W, { name, env: 'live', kind: 'http', settings: { baseUrl: 'https://erp.example' }, readOnly: name === 'erp', rateLimitPerMin: 5 })
    const before = await p.services.connections.list(W)
    await prepareWorkspaceForBlueprint(p, orderIntake, W)
    await prepareWorkspaceForBlueprint(p, orderIntake, W)
    expect(await p.services.connections.list(W)).toEqual(before)
    expect((await p.services.clientTables.rows(W, 'live').find('orders_done')).rows).toEqual([])
  })
})
