import { describe, it, expect } from 'vitest'
import { createPlatform, seedOrderIntake, loadEmails } from '@ap/control-api'
import type { Mailbox, RawEmail } from '@ap/ports'

/** A message that was not taken in is read again, and the failure is told. */

const T = 'demo-shop'

describe('mail intake that fails', () => {
  it('leaves the mailbox where it was and reports each message, then takes them in once', async () => {
    const p = await createPlatform()
    try {
      await seedOrderIntake(p, T)
      const all = loadEmails().filter((m) => m.attachments?.length).slice(0, 2) as RawEmail[]
      let committed = 0
      const mailbox: Mailbox = { fetchNew: async () => all, commit: async () => { committed++ } }
      const put = p.documents.put.bind(p.documents)
      let full = true
      p.documents.put = async (...a: Parameters<typeof put>) => {
        if (full && a[0].includes('/mail/')) throw new Error('disk full')
        return put(...a)
      }
      const told: string[] = []
      const poll = () => p.services.ingress.pollEnabledEmails(async () => mailbox, (tenant, source, e) => told.push(`${tenant}/${source}: ${(e as Error).message}`))

      expect(await poll()).toEqual({ polled: 1, started: 0, failed: 2 })
      expect(committed).toBe(0)
      expect(told).toHaveLength(2)
      expect(told[0]).toContain('demo-shop/orders-mailbox')
      expect(told[0]).toContain(all[0]!.messageId)
      expect(told[0]).toContain('disk full')

      full = false
      expect(await poll()).toEqual({ polled: 1, started: 2, failed: 0 })
      expect(committed).toBe(1)
    } finally {
      await p.close()
    }
  })
})
