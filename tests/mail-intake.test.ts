import { describe, it, expect } from 'vitest'
import { createApp, createPlatform, seedOrderIntake, loadEmails } from '@ap/control-api'
import { GmailMailbox, MemoryCursorStore, type GmailClient } from '@ap/connectors'
import type { Mailbox, RawEmail } from '@ap/ports'

/** A message that was not taken in is read again, the failure is told, and it never holds up the rest. */

const T = 'demo-shop'

describe('mail intake that fails', () => {
  it('tells the mailbox and the log which messages were left behind, then takes them in once', async () => {
    const p = await createPlatform()
    try {
      await seedOrderIntake(p, T)
      const all = loadEmails().filter((m) => m.attachments?.length).slice(0, 2) as RawEmail[]
      const committed: string[][] = []
      const mailbox: Mailbox = { fetchNew: async () => all, commit: async (failed) => { committed.push(failed); return [] } }
      const put = p.documents.put.bind(p.documents)
      let full = true
      p.documents.put = async (...a: Parameters<typeof put>) => {
        if (full && a[0].includes('/mail/')) throw new Error('disk full')
        return put(...a)
      }
      const told: string[] = []
      const poll = () => p.services.ingress.pollEnabledEmails(async () => mailbox, (tenant, source, e) => told.push(`${tenant}/${source}: ${(e as Error).message}`))

      expect(await poll()).toEqual({ polled: 1, started: 0, failed: 2 })
      expect(committed).toEqual([all.map((m) => m.messageId)])
      expect(told).toHaveLength(2)
      expect(told[0]).toContain('demo-shop/orders-mailbox')
      expect(told[0]).toContain(all[0]!.messageId)
      expect(told[0]).toContain('disk full')

      full = false
      expect(await poll()).toEqual({ polled: 1, started: 2, failed: 0 })
      expect(committed[1]).toEqual([])
    } finally {
      await p.close()
    }
  })
})

/** A Gmail account whose history id is the number of messages that ever arrived. */
function gmailAccount() {
  const box: string[] = []
  const reads: string[] = []
  const client = {
    profile: async () => ({ emailAddress: 'orders@shop.example', historyId: String(box.length) }),
    list: async (o: { maxResults?: number }) => ({ ids: box.slice(0, o.maxResults) }),
    history: async (start: string) => ({ expired: false, ids: box.slice(Number(start)), historyId: String(box.length) }),
    getRaw: async (id: string) => {
      reads.push(id)
      return { id, threadId: id, labelIds: ['INBOX'], historyId: '1', raw: Buffer.from(`Message-ID: <${id}@acme.example>\r\nFrom: pat@acme.example\r\nTo: orders@shop.example\r\nSubject: ${id}\r\n\r\nhello`) }
    },
  }
  return { client: client as unknown as GmailClient, reads, arrive: (n: number) => { for (let i = 0; i < n; i++) box.push(`m${box.length}`) } }
}

describe('Gmail polling with much mail and a message that always fails', () => {
  it('gets to every other message, keeps trying the bad one, and raises one alert about it', async () => {
    const account = gmailAccount()
    const cursor = new MemoryCursorStore()
    // as in the server: a new mailbox for every poll, so what it remembers has to be in the cursor
    const p = await createPlatform({ mailboxFactory: async () => new GmailMailbox(account.client, { cursor }) })
    try {
      await seedOrderIntake(p, T)
      const accept = p.services.ingress.accept.bind(p.services.ingress)
      let broken = true
      p.services.ingress.accept = async (a) => {
        if (broken && a.dedupeKey.includes('<m3@')) throw new Error('cannot be stored')
        return accept(a)
      }
      const started = async () => Number((await p.root.query(`select count(*)::int as n from runs where trigger_kind = 'email'`))[0].n)
      await p.pollMailboxes()
      account.arrive(120)
      expect((await p.pollMailboxes()).started).toBe(49)
      expect((await p.pollMailboxes()).started).toBe(50)
      expect((await p.pollMailboxes()).started).toBe(20)
      expect(await started()).toBe(119)
      // nothing that was taken in is read a second time
      expect(account.reads.filter((id) => id !== 'm3')).toHaveLength(119)

      account.arrive(1)
      expect((await p.pollMailboxes()).started).toBe(1)
      expect(await p.quality.alerts.list(T)).toEqual([])
      for (let i = 0; i < 12; i++) await p.pollMailboxes()
      const app = createApp(p, { apiKey: 'k' })
      const alerts = (await (await app.request('/v1/alerts', { headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': 'owner' } })).json()) as { type: string; message: string }[]
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toMatchObject({ type: 'mail_intake' })
      expect(alerts[0]!.message).toContain('<m3@acme.example>')
      expect(alerts[0]!.message).toContain('cannot be stored')

      broken = false
      expect((await p.pollMailboxes()).started).toBe(1)
      expect(await started()).toBe(121)
      expect(await cursor.get('gmail:history')).toBe('121')
      expect(await p.pollMailboxes()).toMatchObject({ started: 0, failed: 0 })
    } finally {
      await p.close()
    }
  })

  it('puts a message it cannot read aside instead of stopping at it', async () => {
    const account = gmailAccount()
    const get = account.client.getRaw.bind(account.client)
    account.client.getRaw = async (id) => ({ ...(await get(id))!, ...(id === 'm0' ? { raw: null as never } : {}) })
    account.arrive(2)
    const mb = new GmailMailbox(account.client, { cursor: new MemoryCursorStore() })
    const got = await mb.fetchNew()
    expect(got.map((m) => [m.messageId, !!m.unreadable])).toEqual([['gmail-m0', true], ['<m1@acme.example>', false]])
    await mb.commit(['gmail-m0'])
    expect((await mb.fetchNew()).map((m) => m.messageId)).toEqual(['gmail-m0'])
  })
})
