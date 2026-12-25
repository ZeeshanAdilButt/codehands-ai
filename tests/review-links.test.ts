import { describe, it, expect, afterEach } from 'vitest'
import { z } from 'zod'
import { readFileSync } from 'node:fs'
import { createLogger, FakeMailbox, MemoryMailer } from '@ap/adapters'
import { createApp, createPlatform, seedOrderIntake, type Platform, type PlatformOptions } from '@ap/control-api'
import { signLink } from '@ap/connectors'
import { defineComponent, library } from '@ap/components'
import { T, deploy, miniPlatform } from './helpers.ts'

const SECRET = 'a-test-link-secret-of-enough-length-000'
const URL_ = 'https://reviews.example.test'
const MEMBER = 'desk@example.test'

const textTrigger = defineComponent({ kind: 'trigger', name: 'triggers/text', config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), async run({ input }) { return input } })
const WF = `
workflow: approvals
nodes:
  start: { use: triggers/text }
  desk: { use: reviews/person, config: { question: Check this order }, in: { data: $.trigger } }
edges:
  - start -> desk
`

const open: Platform[] = []
afterEach(async () => {
  for (const p of open.splice(0)) await p.close()
})

async function setup(o: PlatformOptions = {}) {
  const mail = new MemoryMailer()
  const lines: string[] = []
  const clock = { at: new Date() }
  const p = await miniPlatform([...library, textTrigger], {
    mailer: mail, publicUrl: URL_, consoleUrl: URL_, env: { AP_LINK_SECRET: SECRET }, accountCost: { N: 1024, r: 8, p: 1 },
    clock: { now: () => clock.at }, log: createLogger({ write: (l) => lines.push(l) }), ...o,
  })
  open.push(p)
  await deploy(p, WF)
  const user = await p.accounts.createUser({ email: MEMBER, name: 'Desk', password: 'a long enough password', role: 'client-staff', tenantId: T }, { actor: 'test' })
  await p.reviewNotices.save(T, { enabled: true, emails: [MEMBER, 'outsider@example.test'], answerLinks: true })
  const app = createApp(p)
  const ask = async (text = 'Order <b>one</b>') => {
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'approvals', input: { text }, triggerKind: 'api' })
    await p.engine.process(T, runId)
    return { runId, review: (await p.services.runs.get(T, runId))!.reviews[0] }
  }
  const mailTo = async (to: string) => {
    mail.sent.length = 0
    await p.reviewNotices.send(T)
    return mail.sent.find((m) => m.to === to)?.text ?? ''
  }
  const link = (text: string) => /(https:\/\/\S+\/hr\/\S+)/.exec(text)?.[1]
  const path = (url: string) => new URL(url).pathname
  const submit = (at: string, form: Record<string, string>) => app.request(at, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
  const status = async (runId: string) => (await p.services.runs.get(T, runId))!.reviews[0]
  const audit = async (action: string) => (await p.services.admin.audit(T)).filter((a: any) => a.action === action)
  return { p, app, mail, lines, clock, user, ask, mailTo, link, path, submit, status, audit }
}

describe('answering a review from an email link', () => {
  it('is in the mail of a member only, and only once the owner turned it on', async () => {
    const s = await setup()
    await s.ask()
    const text = await s.mailTo(MEMBER)
    expect(s.link(text)).toContain(`${URL_}/hr/`)
    expect(s.mail.sent.find((m) => m.to === 'outsider@example.test')!.text).not.toContain('/hr/')
    await s.p.reviewNotices.save(T, { answerLinks: false })
    await s.ask()
    expect(await s.mailTo(MEMBER)).not.toContain('/hr/')
  })

  it('never answers when Enter is pressed: no line input, and the first button of the form is not a decision', async () => {
    const s = await setup()
    await s.ask()
    const html = await (await s.app.request(s.path(s.link(await s.mailTo(MEMBER))!))).text()
    expect(html).not.toContain('<input')
    expect(html).toContain('<textarea name="comment"')
    const first = /<button[^>]*>/.exec(html)![0]
    expect(first).toContain('disabled')
    expect(first).not.toContain('name="decision"')
  })

  it('keeps what was typed and does not answer when corrections come with Approve', async () => {
    const s = await setup()
    const { runId } = await s.ask()
    const at = s.path(s.link(await s.mailTo(MEMBER))!)
    const res = await s.submit(at, { decision: 'approve', comment: 'a <note>', changes: 'qty = 20' })
    const html = await res.text()
    expect(res.status).toBe(400)
    expect(html).toContain('You wrote corrections')
    expect(html).toContain('qty = 20</textarea>')
    expect(html).toContain('a &lt;note&gt;</textarea>')
    expect(html).toContain('<form method="post"')
    expect((await s.status(runId)).status).toBe('asked')
  })

  it('keeps the typed corrections in the comment of a rejection', async () => {
    const s = await setup()
    const { runId } = await s.ask()
    const at = s.path(s.link(await s.mailTo(MEMBER))!)
    expect((await s.submit(at, { decision: 'reject', comment: 'wrong price', changes: 'qty = 20' })).status).toBe(200)
    expect((await s.status(runId)).answer).toMatchObject({ decision: 'rejected', comment: 'wrong price qty = 20' })
  })

  it('is written for a person: named rows, plain words, a dark mode, and corrections by the name that is shown', async () => {
    const s = await setup()
    const { runId } = await s.ask('Order two')
    const at = s.path(s.link(await s.mailTo(MEMBER))!)
    const html = await (await s.app.request(at)).text()
    expect(html).toContain('<dt>Text</dt><dd>Order two</dd>')
    expect(html).not.toContain('"text"')
    expect(html).not.toContain('JSON')
    expect(html).toContain('What should change?')
    expect(html).toContain('color-scheme:light dark')
    expect(html).toMatch(/The link works for \d+ more (hours|days)/)
    const empty = await s.submit(at, { decision: 'change', comment: 'see below', changes: '' })
    expect(empty.status).toBe(400)
    expect(await empty.text()).toContain('see below</textarea>')
    expect((await s.submit(at, { decision: 'change', changes: 'Text = Order three' })).status).toBe(200)
    await s.p.worker.drain()
    expect((await s.p.services.runs.get(T, runId))!.nodes.find((n) => n.nodeId === 'desk')!.output).toMatchObject({ data: { text: 'Order three' } })
  })

  it('shows the question and changes nothing on GET, answers once on POST, and is audited', async () => {
    const s = await setup()
    const { runId } = await s.ask()
    const at = s.path(s.link(await s.mailTo(MEMBER))!)
    const page = await s.app.request(at)
    const html = await page.text()
    expect(page.status).toBe(200)
    expect(html).toContain('Check this order')
    expect(html).toContain('Order &lt;b&gt;one&lt;/b&gt;')
    expect(html).toContain(`Answering as ${MEMBER}`)
    expect(html).not.toContain(runId)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect((await s.status(runId)).status).toBe('asked')

    const done = await s.submit(at, { decision: 'approve', comment: 'ok by me' })
    expect(done.status).toBe(200)
    await s.p.worker.drain()
    expect((await s.p.services.runs.get(T, runId))!.run.status).toBe('finished')
    const review = (await s.p.services.runs.review(T, (await s.p.root.query('select id from reviews'))[0].id)) as any
    expect(JSON.stringify(review)).toContain(MEMBER)
    expect(await s.audit('review.answered')).toEqual([expect.objectContaining({ actor: MEMBER, detail: expect.objectContaining({ via: 'email-link', decision: 'approved' }) })])

    const again = await s.submit(at, { decision: 'reject' })
    expect(await again.text()).toContain('already answered')
    expect(await s.audit('review.answered')).toHaveLength(1)
    expect(await s.audit('review.answer_refused')).toHaveLength(0)
    // the token is a credential: the log has the route only
    expect(s.lines.join()).not.toContain(at.slice(4))
    expect(s.lines.join()).toContain('/hr/:token')
  })

  it('shows the reviewer the real value where the stored copy shows a marker', async () => {
    const s = await setup()
    const { review } = await s.ask('Send it to buyer@acme.test')
    const [row] = await s.p.root.query('select data from reviews where id = $1', [review.id])
    expect(JSON.stringify(row.data)).toContain('[REDACTED_EMAIL]')
    const page = await (await s.app.request(s.path(s.link(await s.mailTo(MEMBER))!))).text()
    expect(page).toContain('buyer@acme.test')
    expect(page).not.toContain('REDACTED')
  })

  it('approves with corrections, and asks for one when there is none', async () => {
    const s = await setup()
    const { runId } = await s.ask()
    const at = s.path(s.link(await s.mailTo(MEMBER))!)
    expect((await s.submit(at, { decision: 'change', changes: '' })).status).toBe(400)
    expect((await s.submit(at, { decision: 'change', changes: 'text = Order two' })).status).toBe(200)
    await s.p.worker.drain()
    expect((await s.p.services.runs.get(T, runId))!.nodes.find((n) => n.nodeId === 'desk')!.output).toMatchObject({ decision: 'approved', data: { text: 'Order two' } })
  })

  it('shows no data and changes nothing when the link is no longer good', async () => {
    const cases: [string, (s: Awaited<ReturnType<typeof setup>>, x: { runId: string }) => Promise<string | void>][] = [
      ['disabled member', async (s) => void (await s.p.root.query(`update users set status = 'disabled' where id = $1`, [s.user]))],
      ['links turned off', async (s) => void (await s.p.reviewNotices.save(T, { answerLinks: false }))],
      ['address removed', async (s) => void (await s.p.reviewNotices.save(T, { emails: ['outsider@example.test'] }))],
      ['suspended workspace', async (s) => void (await s.p.root.query(`update tenants set status = 'suspended' where id = $1`, [T]))],
      ['cancelled run', async (s, x) => void (await s.p.services.runs.cancel(T, x.runId))],
      ['expired', async (s) => void (s.clock.at = new Date(Date.now() + 73 * 3600_000))],
    ]
    for (const [name, spoil] of cases) {
      const s = await setup()
      const x = await s.ask()
      const at = s.path(s.link(await s.mailTo(MEMBER))!)
      await spoil(s, x)
      for (const res of [await s.app.request(at), await s.submit(at, { decision: 'approve' })]) {
        const html = await res.text()
        expect(html, name).not.toMatch(/Check this order|Order &lt;|@example|<form/)
      }
      expect((await s.status(x.runId)).status, name).not.toBe('answered')
    }
  }, 120_000)

  it('an altered or forged link is not valid, and a refused member is written down on POST only', async () => {
    const s = await setup()
    const { runId, review } = await s.ask()
    const at = s.path(s.link(await s.mailTo(MEMBER))!)
    expect((await s.app.request(at.slice(0, -3) + 'abc')).status).toBe(403)
    const forged = signLink('another-secret-of-enough-length-000000', { t: T, r: review.id, to: MEMBER, e: 4e9 })
    expect((await s.app.request(`/hr/${forged}`)).status).toBe(403)
    await s.p.root.query(`update users set status = 'disabled' where id = $1`, [s.user])
    await s.app.request(at)
    expect(await s.audit('review.answer_refused')).toHaveLength(0)
    await s.submit(at, { decision: 'approve' })
    expect(await s.audit('review.answer_refused')).toEqual([expect.objectContaining({ actor: MEMBER, detail: expect.objectContaining({ via: 'email-link' }) })])
    expect((await s.status(runId)).status).toBe('asked')
  })

  it('is not offered without a secret or a public https address, and the settings say why', async () => {
    for (const o of [{ env: {} }, { env: { AP_LINK_SECRET: 'short' } }, { publicUrl: 'http://localhost:8787' }, { publicUrl: 'http://reviews.example.test' }] as PlatformOptions[]) {
      const s = await setup(o)
      await s.ask()
      expect(await s.mailTo(MEMBER)).not.toContain('/hr/')
      expect((await s.p.reviewNotices.settings(T)).answerLinksUnavailable).toMatch(/AP_LINK_SECRET|https/)
    }
  }, 120_000)
})

describe('an order that is rejected from the email link', () => {
  it('never reaches the ERP', async () => {
    const mail = new MemoryMailer()
    const q = await createPlatform({ mailer: mail, publicUrl: URL_, consoleUrl: URL_, env: { AP_LINK_SECRET: SECRET }, accountCost: { N: 1024, r: 8, p: 1 }, worker: { retryInMs: 0 } })
    open.push(q)
    const seed = await seedOrderIntake(q, 'acme')
    await q.accounts.createUser({ email: MEMBER, password: 'a long enough password', role: 'client-staff', tenantId: 'acme' }, { actor: 'test' })
    await q.reviewNotices.save('acme', { enabled: true, emails: [MEMBER], answerLinks: true })
    const mailbox = new FakeMailbox()
    mailbox.deliver(JSON.parse(readFileSync(new URL('../blueprints/order-intake/fixtures/02-unknown-product.json', import.meta.url), 'utf8')))
    const [{ runId }] = await q.services.ingress.pollMailbox('acme', 'orders-mailbox', mailbox)
    await q.worker.drain()
    expect((await q.services.runs.get('acme', runId))!.run.status).toBe('waiting')
    await q.reviewNotices.send('acme')
    const at = new URL(/(https:\/\/\S+\/hr\/\S+)/.exec(mail.sent.find((m) => m.to === MEMBER)!.text)![1]).pathname
    const res = await createApp(q).request(at, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ decision: 'reject', comment: 'wrong product' }).toString() })
    expect(res.status).toBe(200)
    await q.worker.drain()
    expect((await q.services.runs.get('acme', runId))!.run.status).toBe('finished')
    expect(seed.erpApi.orders).toHaveLength(0)
  })
})

describe('what an email link does with a test run, nested data and yes or no', () => {
  it('gives a client person no link to a test run, and an old link opens nothing', async () => {
    const s = await setup()
    const { runId } = await s.p.engine.createRun({ tenantId: T, workflow: 'approvals', input: { text: 'Order test' }, triggerKind: 'api', mode: 'test' })
    await s.p.engine.process(T, runId)
    const review = (await s.status(runId)).id
    expect(s.link(await s.mailTo(MEMBER))).toBeUndefined()
    const at = `/hr/${signLink(SECRET, { t: T, r: review, to: MEMBER, e: Math.floor(Date.now() / 1000) + 3600 })}`
    for (const res of [await s.app.request(at), await s.submit(at, { decision: 'approve' })]) {
      expect(res.status).toBe(403)
      expect(await res.text()).not.toContain('Order test')
    }
    expect((await s.status(runId)).status).toBe('asked')
  })

  const DATA = `
workflow: nested
nodes:
  start: { use: triggers/record }
  desk: { use: reviews/person, config: { question: Check the record }, in: { data: $.trigger } }
edges:
  - start -> desk
`
  const recordTrigger = defineComponent({ kind: 'trigger', name: 'triggers/record', config: z.object({}), input: z.any(), output: z.any(), async run({ input }) { return input } })
  const record = async () => {
    const mail = new MemoryMailer()
    const p = await miniPlatform([...library, recordTrigger], { mailer: mail, publicUrl: URL_, consoleUrl: URL_, env: { AP_LINK_SECRET: SECRET }, accountCost: { N: 1024, r: 8, p: 1 } })
    open.push(p)
    await deploy(p, DATA)
    await p.accounts.createUser({ email: MEMBER, password: 'a long enough password', role: 'client-staff', tenantId: T }, { actor: 'test' })
    await p.reviewNotices.save(T, { enabled: true, emails: [MEMBER], answerLinks: true })
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'nested', input: { order: { qty: 12 }, urgent: true }, triggerKind: 'api' })
    await p.engine.process(T, runId)
    await p.reviewNotices.send(T)
    const at = new URL(/(https:\/\/\S+\/hr\/\S+)/.exec(mail.sent[0].text)![1]).pathname
    const app = createApp(p)
    const submit = (changes: string) => app.request(at, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ decision: 'change', changes }).toString() })
    return { p, runId, submit }
  }

  it('does not approve a correction that names no field of the data', async () => {
    const s = await record()
    const res = await s.submit('Qty = 20')
    const html = await res.text()
    expect(res.status).toBe(400)
    expect(html).toContain('Qty = 20</textarea>')
    expect(html).toContain('Order, Urgent')
    expect((await s.p.services.runs.get(T, s.runId))!.reviews[0].status).toBe('asked')
  })

  it('reads yes and no for a field that is yes or no', async () => {
    const s = await record()
    expect((await s.submit('Urgent = no')).status).toBe(200)
    await s.p.worker.drain()
    expect((await s.p.services.runs.get(T, s.runId))!.nodes.find((n) => n.nodeId === 'desk')!.output).toMatchObject({ data: { urgent: false } })
  })
})
