import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { defineComponent, library } from '@ap/components'
import {
  EmailChannel, ReviewDispatcher, handleSlackInteraction, handleWhatsAppWebhook, mailHttp, parseChanges, signLink, SlackChannel, verifyLink, verifyWhatsAppChallenge, WhatsAppChannel, createRestHttp,
} from '@ap/connectors'
import { deploy, miniPlatform, T } from './helpers.ts'
import { fakeFetch, noSleep } from './connectors-helpers.ts'

const textTrigger = defineComponent({ kind: 'trigger', name: 'triggers/text', config: z.object({}), input: z.object({ text: z.string(), qty: z.number().default(1) }), output: z.object({ text: z.string(), qty: z.number() }), async run({ input }) { return input } })
const mark = (name: string) => defineComponent({ kind: 'code', name, config: z.object({}), input: z.object({ data: z.any() }), output: z.object({ data: z.any() }), async run({ input }) { return { data: input.data } } })

const WF = `
workflow: approvals
nodes:
  start: { use: triggers/text }
  desk: { use: reviews/person, config: { who: order desk, question: Check this order }, in: { data: $.trigger } }
  ok: { use: code/ok, in: { data: $.nodes.desk.data } }
  no: { use: code/no, in: { data: $.nodes.desk.data } }
edges:
  - start -> desk
  - desk.approved -> ok
  - desk.rejected -> no
`

async function setup(opts: { now?: () => Date } = {}) {
  const p = await miniPlatform([...library, textTrigger, mark('code/ok'), mark('code/no')])
  await deploy(p, WF)
  await p.root.forTenant(T).query('insert into recording_policies (tenant_id, policy) values ($1, $2::jsonb)', [T, JSON.stringify({ disabled: ['email'] })])
  const start = async (text = 'PO-1', qty = 10) => {
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'approvals', input: { text, qty }, triggerKind: 'api' })
    await p.engine.process(T, runId)
    return runId
  }
  const review = async (runId: string) => (await p.services.runs.get(T, runId))!.reviews[0]
  const result = async (runId: string) => {
    await p.worker.drain()
    const r = (await p.services.runs.get(T, runId))!
    return { status: r.run.status, nodes: r.nodes.map((n) => n.nodeId), desk: r.nodes.find((n) => n.nodeId === 'desk')?.output, review: r.reviews[0] }
  }
  void opts
  return { p, start, review, result }
}

const slackSecret = 'slack-signing-secret'
function slackSigned(payload: unknown, ts = Math.floor(Date.now() / 1000), secret = slackSecret) {
  const rawBody = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${rawBody}`).digest('hex')}`
  return { rawBody, headers: { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sig } }
}
function slackFake() {
  return fakeFetch((r) => {
    const m = new URL(r.url).pathname.replace('/api/', '')
    if (m === 'chat.postMessage') return { json: { ok: true, channel: JSON.parse(r.body!).channel, ts: '1700000000.0001' } }
    if (['views.open', 'chat.update'].includes(m)) return { json: { ok: true } }
    return undefined
  })
}

describe('reviews in Slack', () => {
  it('posts once with three buttons, and an Approve click resumes the run', async () => {
    const { p, start, review, result } = await setup()
    const f = slackFake()
    const slack = new SlackChannel(SlackChannel.http('xoxb-test', { fetch: f.fetch, sleep: noSleep }))
    const d = p.createReviewDispatcher({ channels: [slack], linkSecret: 's', baseUrl: 'https://api.jiffy.test' })
    await d.setRoute(T, { name: 'orders', steps: [{ afterMinutes: 0, kind: 'ask', channel: 'slack', to: '#orders' }] })
    const runId = await start()
    expect(await d.tick(T)).toEqual({ sent: 1, failed: 0 })
    expect(await d.tick(T)).toEqual({ sent: 0, failed: 0 }) // not twice
    const post = JSON.parse(f.seen.find((s) => s.url.endsWith('chat.postMessage'))!.body!)
    expect(post.channel).toBe('#orders')
    const buttons = post.blocks.find((b: any) => b.type === 'actions').elements
    expect(buttons.map((b: any) => b.text.text)).toEqual(['Approve', 'Change', 'Reject'])
    const rev = await review(runId)
    expect(buttons[0].value).toBe(rev.id)
    expect(f.seen[0].headers.authorization).toBe('Bearer xoxb-test')

    const click = slackSigned({ type: 'block_actions', user: { id: 'U1' }, channel: { id: 'C1' }, message: { ts: '1.1' }, actions: [{ action_id: 'review_approve', value: rev.id, block_id: `review:${T}` }] })
    const res = await handleSlackInteraction({ dispatcher: d, slack, signingSecret: slackSecret, ...click })
    expect(res.status).toBe(200)
    const out = await result(runId)
    expect(out.status).toBe('finished')
    expect(out.nodes).toContain('ok')
    expect(out.desk).toMatchObject({ decision: 'approved', by: 'slack:U1' })
    expect(f.seen.some((s) => s.url.endsWith('chat.update'))).toBe(true)
    // a second click, from anyone, changes nothing
    await handleSlackInteraction({ dispatcher: d, slack, signingSecret: slackSecret, ...slackSigned({ type: 'block_actions', user: { id: 'U2' }, actions: [{ action_id: 'review_reject', value: rev.id, block_id: `review:${T}` }] }) })
    await p.worker.drain()
    expect((await result(runId)).desk).toMatchObject({ decision: 'approved' })
    await p.close()
  })

  it('Change opens a modal, and the submitted corrections reach the run', async () => {
    const { p, start, review, result } = await setup()
    const f = slackFake()
    const slack = new SlackChannel(SlackChannel.http('xoxb-test', { fetch: f.fetch }))
    const d = p.createReviewDispatcher({ channels: [slack], linkSecret: 's', baseUrl: 'https://api.jiffy.test' })
    const runId = await start('PO-9', 10)
    const rev = await review(runId)
    await handleSlackInteraction({ dispatcher: d, slack, signingSecret: slackSecret, ...slackSigned({ type: 'block_actions', trigger_id: 'trig1', user: { id: 'U1' }, channel: { id: 'C1' }, message: { ts: '1.1' }, actions: [{ action_id: 'review_change', value: rev.id, block_id: `review:${T}` }] }) })
    const open = JSON.parse(f.seen.find((s) => s.url.endsWith('views.open'))!.body!)
    expect(open.trigger_id).toBe('trig1')
    expect(open.view.callback_id).toBe('review_change')
    const submit = slackSigned({ type: 'view_submission', user: { id: 'U1' }, view: { callback_id: 'review_change', private_metadata: open.view.private_metadata, state: { values: { changes: { v: { value: 'qty = 25\nplease double check' } }, comment: { v: { value: 'fixed' } } } } } })
    expect((await handleSlackInteraction({ dispatcher: d, slack, signingSecret: slackSecret, ...submit })).status).toBe(200)
    const out = await result(runId)
    expect(out.desk).toMatchObject({ decision: 'approved', data: { text: 'PO-9', qty: 25 }, comment: 'fixed please double check' })
    await p.close()
  })

  it('refuses a bad signature, an old timestamp, and someone not on the allowed list', async () => {
    const { p, start, review } = await setup()
    const f = slackFake()
    const slack = new SlackChannel(SlackChannel.http('t', { fetch: f.fetch }))
    const d = p.createReviewDispatcher({ channels: [slack], linkSecret: 's', baseUrl: 'https://x.test' })
    await d.setRoute(T, { name: 'strict', steps: [{ afterMinutes: 0, kind: 'ask', channel: 'slack', to: 'U_OK' }], allowedUsers: ['U_OK'] })
    const runId0 = await start()
    const rev = await review(runId0)
    const body = { type: 'block_actions', user: { id: 'U_BAD' }, actions: [{ action_id: 'review_approve', value: rev.id, block_id: `review:${T}` }] }
    expect((await handleSlackInteraction({ dispatcher: d, slack, signingSecret: 'wrong', ...slackSigned(body) })).status).toBe(401)
    expect((await handleSlackInteraction({ dispatcher: d, slack, signingSecret: slackSecret, ...slackSigned(body, Math.floor(Date.now() / 1000) - 600) })).status).toBe(401)
    await handleSlackInteraction({ dispatcher: d, slack, signingSecret: slackSecret, ...slackSigned(body) })
    await p.worker.drain()
    expect((await review(runId0)).status).toBe('asked') // U_BAD may not answer
    await p.close()
  })
})

describe('reminders and escalation', () => {
  it('sends the first message at once, a reminder later, then escalates to another person on another channel', async () => {
    const { p, start, review } = await setup()
    const slackF = slackFake()
    const waF = fakeFetch(() => ({ json: { messages: [{ id: 'wamid.1' }] } }))
    const sent: any[] = []
    const emailHttp = mailHttp({ mailer: { sendMail: async (m: any) => (sent.push(m), { messageId: '<m@x>' }) } as any, from: 'jiffy@x.test' })
    let now = new Date()
    const dd = new ReviewDispatcher({
      root: p.root, answer: (tn, r, an) => p.services.runs.answerReview(tn, r, an), now: () => now,
      channels: [new SlackChannel(SlackChannel.http('t', { fetch: slackF.fetch })), new EmailChannel(emailHttp), new WhatsAppChannel(WhatsAppChannel.http({ token: 'wa', phoneNumberId: '555' }, { fetch: waF.fetch }))],
      linkSecret: 's', baseUrl: 'https://api.jiffy.test',
    })
    await dd.setRoute(T, { name: 'orders', steps: [
      { afterMinutes: 0, kind: 'ask', channel: 'slack', to: 'U1' },
      { afterMinutes: 30, kind: 'remind', channel: 'email', to: 'lead@acme.test' },
      { afterMinutes: 120, kind: 'escalate', channel: 'whatsapp', to: '+15551234567' },
    ] })
    const runId = await start()
    const rev = await review(runId)
    const t0 = new Date(rev.askedAt!).getTime()
    now = new Date(t0 + 60_000)
    expect(await dd.tick(T)).toEqual({ sent: 1, failed: 0 })
    now = new Date(t0 + 31 * 60_000)
    expect(await dd.tick(T)).toEqual({ sent: 1, failed: 0 })
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toEqual('lead@acme.test')
    expect(sent[0].text).toMatch(/\/hr\/.+\/approve/)
    now = new Date(t0 + 3 * 3600_000)
    expect(await dd.tick(T)).toEqual({ sent: 1, failed: 0 })
    const wa = JSON.parse(waF.seen[0].body!)
    expect(wa.to).toBe('+15551234567')
    expect(wa.interactive.body.text).toMatch(/^Escalated/)
    expect((await dd.deliveries(T, rev.id)).map((x: any) => `${x.kind}:${x.channel}:${x.status}`)).toEqual(['ask:slack:sent', 'remind:email:sent', 'escalate:whatsapp:sent'])
    expect(await dd.tick(T)).toEqual({ sent: 0, failed: 0 })
    await p.close()
  })

  it('records a failed delivery and does not retry it in a loop', async () => {
    const { p, start } = await setup()
    const f = fakeFetch(() => ({ json: { ok: false, error: 'channel_not_found' } }))
    const d = p.createReviewDispatcher({ channels: [new SlackChannel(SlackChannel.http('t', { fetch: f.fetch }))], linkSecret: 's', baseUrl: 'https://x.test' })
    await d.setRoute(T, { name: 'r', steps: [{ afterMinutes: 0, kind: 'ask', channel: 'slack', to: '#nope' }] })
    await start()
    expect(await d.tick(T)).toEqual({ sent: 0, failed: 1 })
    expect(await d.tick(T)).toEqual({ sent: 0, failed: 0 })
    await p.close()
  })
})

describe('reviews by email', () => {
  it('sends signed links; opening a link changes nothing; the form answers; a stale or forged link does not', async () => {
    const { p, start, review, result } = await setup()
    const sent: any[] = []
    const mail = mailHttp({ mailer: { sendMail: async (m: any) => (sent.push(m), { messageId: '<m@x>' }) } as any, from: 'jiffy@x.test' })
    const d = p.createReviewDispatcher({ channels: [new EmailChannel(mail)], linkSecret: 'link-secret', baseUrl: 'https://api.jiffy.test' })
    await d.setRoute(T, { name: 'orders', steps: [{ afterMinutes: 0, kind: 'ask', channel: 'email', to: 'desk@acme.test' }] })
    const runId = await start('PO-5', 4)
    await d.tick(T)
    expect(sent[0].subject).toMatch(/Review needed/)
    const link = /(https:\/\/api\.jiffy\.test\/hr\/[^\s]+)\/change/.exec(sent[0].text)![1]
    const token = link.split('/hr/')[1]
    const page = await d.linkPage(token, 'change')
    expect(page.status).toBe(200)
    expect(page.html).toContain('<textarea name="changes"')
    expect((await review(runId)).status).toBe('asked') // a GET (a mail scanner) answered nothing
    const done = await d.linkSubmit(token, 'change', { by: 'sam@acme.test', changes: 'qty = 8', comment: 'typo' })
    expect(done.status).toBe(200)
    const out = await result(runId)
    expect(out.desk).toMatchObject({ decision: 'approved', by: 'email:sam@acme.test', data: { qty: 8 } })
    expect((await d.linkPage(token, 'approve')).html).toContain('Already answered')
    expect((await d.linkSubmit(token, 'reject', { by: 'x' })).html).toContain('Already answered')
    // forged and expired
    expect((await d.linkPage(token.slice(0, -2) + 'xx', 'approve')).status).toBe(403)
    const expired = signLink('link-secret', { t: T, r: 'x', e: 10 })
    expect((await d.linkPage(expired)).status).toBe(403)
    expect(verifyLink('other-secret', token)).toBeUndefined()
    await p.close()
  })
})

describe('reviews on WhatsApp', () => {
  const appSecret = 'meta-app-secret'
  const hook = (body: unknown) => {
    const rawBody = JSON.stringify(body)
    return { rawBody, signature: `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}` }
  }
  const tap = (from: string, id: string) => ({ entry: [{ changes: [{ value: { messages: [{ from, id: `wamid.${Math.random()}`, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title: 'x' } } }] } }] }] })
  const text = (from: string, body: string) => ({ entry: [{ changes: [{ value: { messages: [{ from, id: `wamid.${Math.random()}`, type: 'text', text: { body } }] } }] }] })

  it('sends a reply-button message within Meta limits; Approve answers; Change asks for text and the text answers', async () => {
    const { p, start, review, result } = await setup()
    const f = fakeFetch(() => ({ json: { messages: [{ id: 'wamid.out' }] } }))
    const http = WhatsAppChannel.http({ token: 'wa-token', phoneNumberId: '555', version: 'v21.0' }, { fetch: f.fetch })
    const d = p.createReviewDispatcher({ channels: [new WhatsAppChannel(http)], linkSecret: 's', baseUrl: 'https://x.test' })
    await d.setRoute(T, { name: 'wa', steps: [{ afterMinutes: 0, kind: 'ask', channel: 'whatsapp', to: '15551234567' }] })
    const r1 = await start('PO-1', 10)
    const r2 = await start('PO-2', 3)
    await d.tick(T)
    expect(f.seen[0].url).toBe('https://graph.facebook.com/v21.0/555/messages')
    expect(f.seen[0].headers.authorization).toBe('Bearer wa-token')
    const m = JSON.parse(f.seen[0].body!)
    const buttons = m.interactive.action.buttons
    expect(buttons).toHaveLength(3)
    for (const b of buttons) {
      expect(b.reply.title.length).toBeLessThanOrEqual(20)
      expect(b.reply.id.length).toBeLessThanOrEqual(256)
    }
    expect(m.interactive.body.text.length).toBeLessThanOrEqual(1024)

    const rev1 = await review(r1)
    const rev2 = await review(r2)
    const call = (b: any) => handleWhatsAppWebhook({ dispatcher: d, root: p.root, http, appSecret, ...hook(b) })
    expect((await handleWhatsAppWebhook({ dispatcher: d, root: p.root, http, appSecret, rawBody: '{}', signature: 'sha256=bad' })).status).toBe(401)
    expect((await call(tap('15551234567', `rv:reject:${rev1.id}`))).handled).toBe(1)
    expect((await result(r1)).desk).toMatchObject({ decision: 'rejected', by: 'whatsapp:15551234567' })
    // Change: the tap only asks for text
    await call(tap('15551234567', `rv:change:${rev2.id}`))
    expect((await review(r2)).status).toBe('asked')
    expect(JSON.parse(f.seen.at(-1)!.body!).text.body).toMatch(/corrections/)
    expect((await call(text('15551234567', 'qty = 7'))).handled).toBe(1)
    expect((await result(r2)).desk).toMatchObject({ decision: 'approved', data: { text: 'PO-2', qty: 7 } })
    // a text from someone who did not tap Change is ignored
    expect((await call(text('15550000000', 'qty = 1'))).handled).toBe(0)
    await p.close()
  })

  it('falls back to a template outside the 24 hour window, and verifies the webhook challenge', async () => {
    const { p, start } = await setup()
    let n = 0
    const f = fakeFetch((r) => {
      n++
      if (JSON.parse(r.body!).type === 'interactive') return { status: 400, json: { error: { code: 131047, message: 'Re-engagement message: more than 24 hours have passed' } } }
      return { json: { messages: [{ id: 'wamid.t' }] } }
    })
    const http = WhatsAppChannel.http({ token: 't', phoneNumberId: '1' }, { fetch: f.fetch })
    const d = p.createReviewDispatcher({ channels: [new WhatsAppChannel(http, { template: { name: 'review_needed', language: 'en' } })], linkSecret: 's', baseUrl: 'https://x.test' })
    await d.setRoute(T, { name: 'wa', steps: [{ afterMinutes: 0, kind: 'ask', channel: 'whatsapp', to: '1555' }] })
    await start()
    expect(await d.tick(T)).toEqual({ sent: 1, failed: 0 })
    expect(n).toBe(2)
    const t = JSON.parse(f.seen[1].body!)
    expect(t.template.name).toBe('review_needed')
    expect(t.template.components.filter((c: any) => c.type === 'button')).toHaveLength(3)
    expect(verifyWhatsAppChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': 'v', 'hub.challenge': '123' }, 'v')).toBe('123')
    expect(verifyWhatsAppChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': 'x', 'hub.challenge': '123' }, 'v')).toBeUndefined()
    void createRestHttp
    await p.close()
  })
})

describe('reading corrections', () => {
  it('reads JSON, field = value lines, and leftover text as a comment', () => {
    expect(parseChanges('{"qty": 5}')).toEqual({ changes: { qty: 5 } })
    expect(parseChanges('qty = 20\ncustomerName: Acme Ltd\nplease check')).toEqual({ changes: { qty: 20, customerName: 'Acme Ltd' }, comment: 'please check' })
    expect(parseChanges('   ')).toEqual({ changes: {} })
  })
})
