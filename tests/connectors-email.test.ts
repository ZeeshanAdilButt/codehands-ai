import { describe, it, expect } from 'vitest'
import { FakeMailbox } from '@ap/adapters'
import {
  composeMime, createRestHttp, gmailDriver, gmailMailHttp, GmailClient, GmailMailbox, ImapMailbox, jsonMailer, mailHttp, MemoryCursorStore, parseMime, parsePubSubPush, type ImapSession,
} from '@ap/connectors'
import { fakeFetch, noSleep } from './connectors-helpers.ts'

const mail = (id: string, subject: string, extra = '') =>
  Buffer.from(`Message-ID: <${id}@acme.example>\r\nFrom: Pat Lee <pat@acme.example>\r\nTo: orders@jiffy.example\r\nSubject: ${subject}\r\nDate: Mon, 02 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello ${id}\r\n${extra}`)

describe('mail parsing', () => {
  it('takes the dedupe key from the Message-ID and keeps attachments as bytes', async () => {
    const raw = await composeMime({ from: 'Pat <pat@acme.example>', to: 'orders@jiffy.example', subject: 'PO 1', text: 'see attached', messageId: '<abc123@acme.example>', attachments: [{ filename: 'po.pdf', contentType: 'application/pdf', content: new Uint8Array([37, 80, 68, 70, 45]) }] })
    const m = await parseMime(raw, 'fallback')
    expect(m.messageId).toBe('<abc123@acme.example>')
    expect(m.subject).toBe('PO 1')
    expect(m.attachments).toHaveLength(1)
    expect(m.attachments![0].filename).toBe('po.pdf')
    expect(Buffer.from(m.attachments![0].data as Uint8Array).toString()).toBe('%PDF-')
  })
  it('makes a stable id when there is no Message-ID', async () => {
    const a = await parseMime('From: a@b.test\r\nSubject: x\r\n\r\nbody', 'gmail-77')
    const b = await parseMime('From: a@b.test\r\nSubject: x\r\n\r\nbody', 'gmail-77')
    expect(a.messageId).toBe(b.messageId)
  })
})

function gmailFake(state: { history?: 'ok' | 'expired'; messages: Record<string, Buffer>; labels?: { id: string; name: string }[] }) {
  return fakeFetch((r) => {
    const u = new URL(r.url)
    if (u.host === 'oauth2.googleapis.com') return { json: { access_token: 'gtok', expires_in: 3600 } }
    expect(r.headers.authorization).toBe('Bearer gtok')
    const p = u.pathname.replace('/gmail/v1/users/me', '')
    if (p === '/profile') return { json: { emailAddress: 'orders@jiffy.example', historyId: '100' } }
    if (p === '/messages' && r.method === 'GET') {
      const q = u.searchParams.get('q') ?? ''
      if (q.startsWith('rfc822msgid:')) return { json: { messages: state.messages[`sent:${q.slice(12)}`] ? [{ id: 'x' }] : undefined } }
      return { json: { messages: Object.keys(state.messages).filter((k) => !k.startsWith('sent:')).map((id) => ({ id, threadId: `t${id}` })) } }
    }
    if (p === '/history') {
      if (state.history === 'expired') return { status: 404, json: { error: { code: 404 } } }
      return { json: { history: [{ messagesAdded: [{ message: { id: 'm2' } }, { message: { id: 'm3' } }] }, { messagesAdded: [{ message: { id: 'm2' } }] }], historyId: '120' } }
    }
    const m = /^\/messages\/([^/]+)$/.exec(p)
    if (m && r.method === 'GET') {
      const raw = state.messages[m[1]]
      return raw ? { json: { id: m[1], threadId: `t${m[1]}`, labelIds: ['INBOX', 'UNREAD'], historyId: '110', raw: raw.toString('base64url') } } : { status: 404, json: {} }
    }
    if (p === '/labels' && r.method === 'GET') return { json: { labels: state.labels ?? [] } }
    if (p === '/labels' && r.method === 'POST') return { json: { id: 'Label_9', name: JSON.parse(r.body!).name } }
    if (/\/modify$/.test(p)) return { json: { id: 'm1' } }
    if (p === '/messages/send') return { json: { id: 'sent1', threadId: 't1' } }
    if (p === '/watch') return { json: { historyId: '130', expiration: '1763000000000' } }
    return undefined
  })
}

describe('Gmail', () => {
  const secret = JSON.stringify({ clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' })

  it('first poll lists and stores the history id, later polls read only what was added, once each', async () => {
    const f = gmailFake({ messages: { m1: mail('one', 'PO 1'), m2: mail('two', 'PO 2'), m3: mail('three', 'PO 3') } })
    const http = await gmailDriver({ fetch: f.fetch, sleep: noSleep })({ settings: {}, secret })
    const cursor = new MemoryCursorStore()
    const mb = new GmailMailbox(new GmailClient(http), { cursor, query: 'in:inbox is:unread' })
    const first = await mb.fetchNew()
    expect(first.map((m) => m.messageId)).toEqual(['<one@acme.example>', '<two@acme.example>', '<three@acme.example>'])
    expect(await cursor.get('gmail:history')).toBeUndefined() // not before the messages are taken in
    await mb.commit()
    expect(await cursor.get('gmail:history')).toBe('100')
    const second = await mb.fetchNew()
    expect(second.map((m) => m.messageId)).toEqual(['<two@acme.example>', '<three@acme.example>']) // m2 listed twice in history, fetched once
    await mb.commit()
    expect(await cursor.get('gmail:history')).toBe('120')
    // the refresh token was exchanged once and reused
    expect(f.seen.filter((s) => s.url.includes('oauth2.googleapis.com'))).toHaveLength(1)
    const tokenForm = new URLSearchParams(f.seen.find((s) => s.url.includes('oauth2'))!.body)
    expect(tokenForm.get('grant_type')).toBe('refresh_token')
  })

  it('falls back to a full sync when Gmail no longer has the history', async () => {
    const f = gmailFake({ history: 'expired', messages: { m1: mail('one', 'PO 1') } })
    const http = await gmailDriver({ fetch: f.fetch, sleep: noSleep })({ settings: {}, secret })
    const cursor = new MemoryCursorStore()
    await cursor.set('gmail:history', '5')
    const mb = new GmailMailbox(new GmailClient(http), { cursor })
    const got = await mb.fetchNew()
    await mb.commit()
    expect(got).toHaveLength(1)
    expect(await cursor.get('gmail:history')).toBe('100')
  })

  it('does not move the cursor when a fetch fails, so nothing is skipped', async () => {
    const f = gmailFake({ messages: { m1: mail('one', 'x') } })
    const http = await gmailDriver({ fetch: f.fetch, sleep: noSleep })({ settings: {}, secret })
    const cursor = new MemoryCursorStore()
    await cursor.set('gmail:history', '5')
    const client = new GmailClient(http)
    const orig = client.getRaw.bind(client)
    client.getRaw = async (id) => {
      if (id === 'm3') throw new Error('boom')
      return orig(id)
    }
    await expect(new GmailMailbox(client, { cursor }).fetchNew()).rejects.toThrow('boom')
    expect(await cursor.get('gmail:history')).toBe('5')
  })

  it('works as a Mailbox for ingress and feeds the same dedupe key twice harmlessly', async () => {
    const f = gmailFake({ messages: { m1: mail('one', 'x') } })
    const http = await gmailDriver({ fetch: f.fetch, sleep: noSleep })({ settings: {}, secret })
    const mb = new GmailMailbox(new GmailClient(http), { cursor: new MemoryCursorStore() })
    const all = (await mb.fetchNew()).concat(await new GmailMailbox(new GmailClient(http), { cursor: new MemoryCursorStore() }).fetchNew())
    expect(new Set(all.map((m) => m.messageId)).size).toBe(1)
    void FakeMailbox
  })

  it('labels by name, creating a missing label, and sends with a fixed Message-ID once', async () => {
    const state = { messages: {} as Record<string, Buffer>, labels: [{ id: 'Label_1', name: 'Processed' }] }
    const f = gmailFake(state)
    const http = await gmailDriver({ fetch: f.fetch, sleep: noSleep })({ settings: {}, secret })
    await http.request({ method: 'POST', url: '/label', body: { messageId: 'm1', add: ['Processed', 'Needs review'], remove: ['UNREAD'] } })
    const modify = f.seen.find((s) => s.url.endsWith('/messages/m1/modify'))!
    expect(JSON.parse(modify.body!)).toEqual({ addLabelIds: ['Label_1', 'Label_9'], removeLabelIds: ['UNREAD'] })

    const r1 = await http.request({ method: 'POST', url: '/send', body: { to: 'pat@acme.example', subject: 'Re: PO', text: 'thanks' }, idempotencyKey: 'run1-box1' })
    expect((r1.body as any).messageId).toBe('<run1-box1@jiffy.local>')
    const sent = f.seen.find((s) => s.url.endsWith('/messages/send'))!
    const mime = Buffer.from(JSON.parse(sent.body!).raw, 'base64url').toString()
    expect(mime).toContain('Message-ID: <run1-box1@jiffy.local>')
    // the same step again: Gmail already has that Message-ID, so nothing is sent
    state.messages['sent:run1-box1@jiffy.local'] = Buffer.from('')
    const r2 = await http.request({ method: 'POST', url: '/send', body: { to: 'pat@acme.example', subject: 'Re: PO', text: 'thanks' }, idempotencyKey: 'run1-box1' })
    expect((r2.body as any).alreadySent).toBe(true)
    expect(f.seen.filter((s) => s.url.endsWith('/messages/send'))).toHaveLength(1)
  })

  it('registers a watch and reads the Pub/Sub push', async () => {
    const f = gmailFake({ messages: {} })
    const http = createRestHttp({ baseUrl: 'https://gmail.googleapis.com/gmail/v1/users/me', fetch: f.fetch, auth: { type: 'bearer', token: 'gtok' } })
    const w = await new GmailClient(http).watch('projects/p/topics/gmail-push')
    expect(w.historyId).toBe('130')
    expect(JSON.parse(f.seen.at(-1)!.body!)).toEqual({ topicName: 'projects/p/topics/gmail-push', labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' })
    const data = Buffer.from(JSON.stringify({ emailAddress: 'orders@jiffy.example', historyId: 777 })).toString('base64url')
    expect(parsePubSubPush({ message: { data, messageId: '1' }, subscription: 's' })).toEqual({ emailAddress: 'orders@jiffy.example', historyId: '777' })
    expect(parsePubSubPush({ message: {} })).toBeUndefined()
    // gmailMailHttp passes other paths through
    expect((await gmailMailHttp(http).request({ method: 'GET', url: '/profile' })).status).toBe(200)
  })
})

describe('IMAP and SMTP', () => {
  function fakeImap(msgs: { uid: number; source: Buffer }[], validity = '7') {
    const flags: [number, string[]][] = []
    const moved: [number, string][] = []
    const session: ImapSession = {
      uidValidity: async () => validity,
      fetchAfter: async (after, limit) => msgs.filter((m) => m.uid > after).slice(0, limit),
      addFlags: async (uid, f) => void flags.push([uid, f]),
      move: async (uid, d) => void moved.push([uid, d]),
      close: async () => {},
    }
    return { session, flags, moved }
  }

  it('reads new messages by uid, remembers the cursor, restarts when UIDVALIDITY changes', async () => {
    const msgs = [1, 2, 3].map((n) => ({ uid: n * 10, source: mail(`imap${n}`, `s${n}`) }))
    const f = fakeImap(msgs)
    const cursor = new MemoryCursorStore()
    const mb = new ImapMailbox(async () => f.session, { cursor, maxPerPoll: 2, markSeen: true })
    expect((await mb.fetchNew()).map((m) => m.messageId)).toEqual(['<imap1@acme.example>', '<imap2@acme.example>'])
    expect(await cursor.get('imap:cursor')).toBe('7:20')
    expect((await mb.fetchNew()).map((m) => m.messageId)).toEqual(['<imap3@acme.example>'])
    expect(await mb.fetchNew()).toEqual([])
    expect(f.flags).toHaveLength(3)
    expect(f.flags[0]).toEqual([10, ['\\Seen']])
    const reset = new ImapMailbox(async () => fakeImap(msgs, '8').session, { cursor })
    expect(await reset.fetchNew()).toHaveLength(3)
  })

  it('sends through SMTP with a fixed Message-ID and supports flag and move on IMAP', async () => {
    const mailer = await jsonMailer()
    const im = fakeImap([])
    const http = mailHttp({ mailer, from: 'jiffy@jiffy.example', imap: async () => im.session })
    const r = await http.request({ method: 'POST', url: '/send', body: { to: ['a@x.test'], subject: 'S', text: 'T', inReplyTo: '<o@x.test>' }, idempotencyKey: 'k1' })
    expect(r.status).toBe(200)
    expect((r.body as any).messageId).toBe('<k1@jiffy.local>')
    await http.request({ method: 'POST', url: '/flag', body: { uid: 5, flags: ['\\Flagged'] } })
    await http.request({ method: 'POST', url: '/move', body: { uid: 5, destination: 'Done' } })
    expect(im.flags).toEqual([[5, ['\\Flagged']]])
    expect(im.moved).toEqual([[5, 'Done']])
    expect((await http.request({ method: 'GET', url: '/nope' })).status).toBe(404)
  })
})

describe('a send that was stopped', () => {
  it('is not sent when the stop comes while earlier mail is being looked up', async () => {
    const stop = new AbortController()
    const posts: string[] = []
    const http = gmailMailHttp({
      async request(req) {
        if (req.method === 'POST') posts.push(req.url)
        else stop.abort(new Error('stopped'))
        return { status: 200, headers: {}, body: {} }
      },
    })
    await expect(http.request({ method: 'POST', url: '/send', idempotencyKey: 'k', signal: stop.signal, body: { to: ['a@example.test'], subject: 's', text: 't' } })).rejects.toThrow('stopped')
    expect(posts).toEqual([])
  })
})
