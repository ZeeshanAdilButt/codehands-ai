import { describe, it, expect } from 'vitest'
import { createPlatform, seedOrderIntake, loadEmails, type Platform } from '@ap/control-api'
import { FakeMailbox } from '@ap/adapters'

/** A test case whose run was purged cannot be checked: it is left out of the score, never counted as a failure. */

const T = 'demo-shop'

describe('retention and test cases', () => {
  it('leaves the purged case out of the score, and gives no score when none can be checked', async () => {
    const p: Platform = await createPlatform()
    try {
      const seed = await seedOrderIntake(p, T)
      const mailbox = new FakeMailbox()
      mailbox.deliver(...loadEmails().filter((m) => m.messageId === '<m1001@northwind.example>' || m.messageId === '<m1004@northwind.example>'))
      const [first, second] = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mailbox)
      await p.worker.drain()
      const a = await p.services.tests.createCaseFromRun(T, first!.runId, { name: 'first' })
      await p.services.tests.createCaseFromRun(T, second!.runId, { name: 'second' })
      const score = () => p.services.tests.scoreBundle(T, 'order-intake', seed.bundle.id)
      expect((await score()).score).toBe(1)

      const purge = async (runId: string) => {
        await p.root.forTenant(T).query(`update runs set finished_at = now() - interval '100 days' where id = $1`, [runId])
        await p.services.retention.purge(T, {})
      }
      await purge(first!.runId)
      const one = await score()
      expect(one.score).toBe(1)
      expect(one.results.find((r) => r.caseId === a)).toMatchObject({ status: 'purged', misses: [expect.stringContaining('Cannot be checked')] })
      const cases = await p.services.tests.cases(T, 'order-intake')
      expect(cases.find((c) => c.id === a)!.lastScore).toBeNull()
      // the same mean after a case is deleted and worked out again from what is stored
      const extra = await p.services.tests.addCase(T, 'order-intake', { name: 'extra', input: { subject: 'x' }, expected: { nodes: { kind: { nothing: 1 } } } })
      await score()
      await p.services.tests.deleteCase(T, extra)
      expect((await p.services.deployments.get(T, seed.bundle.id))!.testScore).toBe(1)

      await purge(second!.runId)
      expect((await score()).score).toBeNull()
      expect((await p.services.deployments.get(T, seed.bundle.id))!.testScore).toBeNull()
    } finally {
      await p.close()
    }
  })
})
