import { describe, it, expect, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { MemoryMailer } from '@ap/adapters'
import { createApp, type Platform } from '@ap/control-api'
import { verifySlackSignature } from '@ap/connectors'
import { defineComponent, library } from '@ap/components'
import { T, deploy, miniPlatform } from './helpers.ts'
import { fakeFetch } from './connectors-helpers.ts'

const SIGNING = 'slack-signing-secret'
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

async function setup(text = 'PO-9') {
  const slack = fakeFetch((r) => ({ json: { ok: true, channel: JSON.parse(r.body!).channel ?? 'C1', ts: '1.1' } }))
  const p = await miniPlatform([...library, textTrigger], {
    mailer: new MemoryMailer(), publicUrl: 'https://reviews.example.test', connectorFetch: slack.fetch, accountCost: { N: 1024, r: 8, p: 1 },
    env: { AP_NOTIFY_SLACK_BOT: 'xoxb-test', AP_NOTIFY_SLACK_SIGNING: SIGNING },
  })
  open.push(p)
  await deploy(p, WF)
  await p.accounts.createUser({ email: MEMBER, name: 'Desk', password: 'a long enough password', role: 'client-staff', tenantId: T }, { actor: 'test' })
  const slackButtons = { botEnv: 'AP_NOTIFY_SLACK_BOT', signingEnv: 'AP_NOTIFY_SLACK_SIGNING', channel: 'C0REVIEWS', users: [{ id: 'U0DESK', email: MEMBER }, { id: 'U0GONE', email: 'gone@example.test' }] }
  await p.reviewNotices.save(T, { slackButtons, enabled: true })
  const app = createApp(p)
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'approvals', input: { text }, triggerKind: 'api' })
  await p.engine.process(T, runId)
  const review = async () => (await p.services.runs.get(T, runId))!.reviews[0]
  const call = (payload: unknown, o: { secret?: string; ts?: string; workspace?: string } = {}) => {
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
    const ts = o.ts ?? String(Math.floor(Date.now() / 1000))
    const signature = `v0=${createHmac('sha256', o.secret ?? SIGNING).update(`v0:${ts}:${body}`).digest('hex')}`
    return app.request(`/hooks/slack/${o.workspace ?? T}`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': signature } })
  }
  const click = async (action: string, user = 'U0DESK', block = T) => ({ type: 'block_actions', user: { id: user }, trigger_id: 'trig', channel: { id: 'C0REVIEWS' }, message: { ts: '1.1' }, actions: [{ action_id: `review_${action}`, value: (await review()).id, block_id: `review:${block}` }] })
  const sent = (method: string) => slack.seen.filter((s) => s.url.endsWith(method)).map((s) => JSON.parse(s.body!))
  const audit = async (action: string) => (await p.services.admin.audit(T)).filter((a: any) => a.action === action)
  return { p, app, runId, review, call, click, sent, audit }
}

describe('answering a review from Slack buttons', () => {
  it('posts the question with buttons to the channel, once', async () => {
    const s = await setup()
    expect(await s.p.reviewNotices.send(T)).toEqual({ sent: 1, failed: 0 })
    expect(await s.p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    const [post] = s.sent('chat.postMessage')
    expect(post.channel).toBe('C0REVIEWS')
    expect(JSON.stringify(post.blocks)).toContain('PO-9')
    expect(post.blocks.find((b: any) => b.type === 'actions')).toMatchObject({ block_id: `review:${T}`, elements: [{ action_id: 'review_approve' }, { action_id: 'review_change' }, { action_id: 'review_reject' }] })
  })

  it('posts the real value where the stored copy shows a marker', async () => {
    const s = await setup('Send it to buyer@acme.test')
    await s.p.reviewNotices.send(T)
    const post = JSON.stringify(s.sent('chat.postMessage')[0].blocks)
    expect(post).toContain('buyer@acme.test')
    expect(post).not.toContain('REDACTED')
  })

  it('long data stays inside Slack limits, and says that it was cut', async () => {
    const s = await setup('&<'.repeat(3000))
    expect(await s.p.reviewNotices.send(T)).toEqual({ sent: 1, failed: 0 })
    const sections = s.sent('chat.postMessage')[0].blocks.filter((b: any) => b.type === 'section').map((b: any) => b.text.text as string)
    for (const text of sections) expect(text.length).toBeLessThanOrEqual(3000)
    expect(sections.join()).toContain('cut here, open the console')
  })

  it('a listed member approves once, and the audit log says who', async () => {
    const s = await setup()
    expect((await s.call(await s.click('approve'))).status).toBe(200)
    await s.p.worker.drain()
    expect((await s.p.services.runs.get(T, s.runId))!.run.status).toBe('finished')
    expect(await s.audit('review.answered')).toEqual([expect.objectContaining({ actor: MEMBER, detail: expect.objectContaining({ via: 'slack', slackUser: 'U0DESK' }) })])
    await s.call(await s.click('reject'))
    expect(await s.audit('review.answered')).toHaveLength(1)
    expect(s.sent('chat.update').map((u) => u.text)).toEqual(['Approved by <@U0DESK>', 'Already answered.'])
  })

  it('takes corrections from the dialog', async () => {
    const s = await setup()
    await s.call(await s.click('change'))
    const [modal] = s.sent('views.open')
    const submit = { type: 'view_submission', user: { id: 'U0DESK' }, view: { callback_id: 'review_change', private_metadata: modal.view.private_metadata, state: { values: { changes: { v: { value: 'text = PO-10' } }, comment: { v: { value: null } } } } } }
    expect((await s.call(submit)).status).toBe(200)
    await s.p.worker.drain()
    expect((await s.p.services.runs.get(T, s.runId))!.nodes.find((n) => n.nodeId === 'desk')!.output).toMatchObject({ decision: 'approved', data: { text: 'PO-10' } })
  })

  it('changes nothing for a wrong signature, an old or unreadable time, another workspace or someone who may not', async () => {
    const s = await setup()
    const approve = await s.click('approve')
    expect((await s.call(approve, { secret: 'wrong' })).status).toBe(401)
    expect((await s.call(approve, { ts: String(Math.floor(Date.now() / 1000) - 600) })).status).toBe(401)
    expect((await s.call(approve, { ts: 'soon' })).status).toBe(401)
    expect((await s.call(approve, { workspace: 'another' })).status).toBe(401)
    expect((await s.call(await s.click('approve', 'U0DESK', 'another'))).status).toBe(200)
    for (const user of ['U0STRANGER', 'U0GONE']) expect((await s.call(await s.click('approve', user))).status).toBe(200)
    expect((await s.review()).status).toBe('asked')
    expect(s.sent('chat.postEphemeral')).toHaveLength(2)
    expect(s.sent('chat.update')).toHaveLength(0)
    expect(await s.audit('review.answer_refused')).toHaveLength(2)
    await s.p.reviewNotices.save(T, { slackButtons: null, emails: ['desk@example.test'] })
    expect((await s.call(approve)).status).toBe(401)
  })

  it('reads a time that is not a number as too old', () => {
    const body = 'x'
    const sig = `v0=${createHmac('sha256', SIGNING).update(`v0:soon:${body}`).digest('hex')}`
    expect(verifySlackSignature(SIGNING, { 'x-slack-request-timestamp': 'soon', 'x-slack-signature': sig }, body)).toBe(false)
  })

  it('refuses settings that name other variables', async () => {
    const s = await setup()
    await expect(s.p.reviewNotices.save(T, { slackButtons: { botEnv: 'ANTHROPIC_API_KEY', signingEnv: 'AP_NOTIFY_SLACK_SIGNING', channel: 'C1', users: [{ id: 'U0DESK', email: MEMBER }] } })).rejects.toThrow(/AP_NOTIFY_/)
  })
})
