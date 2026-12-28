import { FakeMailbox, createPgliteDatabase } from '@ap/adapters'
import { FakeErpApi, orderIntakeModel, seedErp } from '@ap/components'
import { addClaimTable, defineBlueprint } from '@ap/blueprints'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))

/** Order intake: the first blueprint, for a typical distributor. Uses only shared components. */
export default defineBlueprint(import.meta.url, {
  fakeModel: orderIntakeModel,
  setupAgain: true,
  /** Safe to run again: a workspace that has the connections, stand-ins or real ones, only gets the table if it is missing. */
  async setup(p, tenantId) {
    const s = p.services
    await addClaimTable(p, tenantId, 'order-intake', 'orders_done')
    const have = new Set((await s.connections.list(tenantId)).map((c: { name: string }) => c.name))
    if (have.has('erp') && have.has('erp-api')) return {}
    const erp = await createPgliteDatabase()
    await seedErp(erp)
    const erpApi = new FakeErpApi()
    p.registerDatabase('erp-main', erp)
    p.registerHttp('erp-api-main', erpApi)
    await s.connections.upsert(tenantId, { name: 'erp', env: 'live', kind: 'pglite', settings: { instance: 'erp-main' }, readOnly: true, rateLimitPerMin: 600 })
    await s.connections.upsert(tenantId, { name: 'erp-api', env: 'live', kind: 'fake', settings: { instance: 'erp-api-main' }, readOnly: false, rateLimitPerMin: 120 })
    await s.policy.set(tenantId, 'order-intake', { id: 'big-orders-need-review', component: 'actions/*', when: { path: 'order.total', gt: 10000 }, then: 'review', message: 'Orders above 10,000 need a person to approve them first' })
    await s.ingress.defineSource(tenantId, { name: 'orders-mailbox', kind: 'email', workflow: 'order-intake', settings: { mailbox: 'orders@example.test' } })
    return { erp, erpApi }
  },
  /** Delivers one fixture email through the fake mailbox, as the real ingress would. */
  async start(p, tenantId, c) {
    const mailbox = new FakeMailbox()
    mailbox.deliver(JSON.parse(readFileSync(join(here, c.start.email), 'utf8')))
    const got = await p.services.ingress.pollMailbox(tenantId, 'orders-mailbox', mailbox)
    return got[0].runId
  },
})
