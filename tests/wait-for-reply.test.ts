import { afterEach, describe, expect, it } from 'vitest'
import { FakeHttp, FakeMailbox } from '@ap/adapters'
import { createApp, startTimers, type Platform } from '@ap/control-api'
import { parseMime } from '@ap/connectors'
import { ComponentRegistry, parseWorkflowYaml } from '@ap/core'
import { analyzeWorkflow } from '@ap/runtime'
import { defineComponent } from '@ap/components'
import type { RawEmail } from '@ap/ports'
import { z } from 'zod'
import wait from '../packages/components/src/flow/wait.ts'
import email from '../packages/components/src/triggers/email.ts'
import sendEmail from '../packages/components/src/actions/send-email.ts'
import { deploy, miniPlatform, T } from './helpers.ts'

const DAY = 86_400_000
const note = defineComponent({ kind: 'code', name: 'code/note', config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), run: async ({ input }) => input })
const gate = defineComponent({ kind: 'code', name: 'code/gate', config: z.object({}), input: z.object({}), output: z.object({}), run: async () => { await hold?.(); return {} } })
const YAML = `workflow: orders
nodes:
  start: { use: triggers/email }
  ask: { use: actions/send-email, in: { to: $.trigger.from, subject: $.trigger.subject, text: $.trigger.body } }
  between: { use: code/gate }
  reply: { use: flow/wait, config: { for: 3d }, in: { sent: $.nodes.ask.messageId } }
  answered: { use: code/note, in: { text: $.nodes.reply.body } }
  silent: { use: code/note, in: { text: $.trigger.subject } }
edges:
  - start -> ask
  - ask -> between
  - between -> reply
  - reply.message -> answered
  - reply.expired -> silent
`

let p: Platform
let now = 0
let mailbox: FakeMailbox
let http: FakeHttp
let hold: (() => Promise<unknown>) | undefined
afterEach(async () => { hold = undefined; await p?.close(); p = undefined as never })

async function setUp() {
  now = Date.now()
  mailbox = new FakeMailbox()
  http = new FakeHttp().on('POST', '/send', (r) => ({ status: 200, headers: {}, body: { messageId: `<sent-${http.requests.length}@shop.example>`, threadId: `thread-${http.requests.length}`, to: (r.body as any).to } }))
  p = await miniPlatform([email, sendEmail, wait, note, gate], { clock: { now: () => new Date(now) } })
  p.registerHttp('mail-main', http)
  await p.services.connections.upsert(T, { name: 'mail', env: 'live', kind: 'fake', settings: { instance: 'mail-main' }, readOnly: false })
  await p.services.ingress.defineSource(T, { name: 'inbox', kind: 'email', workflow: 'orders', settings: {} })
  await deploy(p, YAML)
}
let n = 0
const mail = (o: Partial<RawEmail> = {}): RawEmail => ({ messageId: `<m${++n}@customer.example>`, from: 'Dana <dana@customer.example>', to: 'orders@shop.example', subject: 'Order 7', body: 'Two boxes please', ...o })
/** One pass of the mail timer and of the workers. */
async function come(...mails: RawEmail[]) {
  mailbox.deliver(...mails)
  await p.services.ingress.pollMailbox(T, 'inbox', mailbox)
  await p.worker.drain()
}
const db = () => p.root.forTenant(T)
const runs = () => db().query('select id, status from runs order by created_at, id')
const messages = () => db().query('select * from run_messages order by created_at, message_key')
const view = async (id: string) => (await p.services.runs.get(T, id))!
/** A run that asked and waits: its id. */
async function asked() {
  await come(mail())
  return (await runs())[0].id as string
}

describe('a run that waits for a reply', () => {
  it('goes on with the reply, in the shape of an email that starts a run', async () => {
    await setUp()
    const id = await asked()
    const waiting = await view(id)
    expect(waiting.waitingFor).toMatchObject({ nodeId: 'reply', kind: 'message', who: '[REDACTED_EMAIL]' })
    await come(mail({ inReplyTo: '<sent-1@shop.example>', body: 'Make it three' }))
    const v = await view(id)
    expect(v.run.status).toBe('finished')
    expect((v.run.output as any).nodes.answered).toEqual({ text: 'Make it three' })
    expect((v.run.output as any).nodes.reply).toMatchObject({ from: '[REDACTED_GMAIL]', fromDomain: 'customer.example', subject: 'Order 7', attachments: [] })
    expect(v.messages.map((m) => m.outcome)).toEqual(['sent', 'woke'])
    expect(await runs()).toHaveLength(1)
    expect(http.requests).toHaveLength(1)
  })

  it('knows the reply by the older ids it names and by its conversation too', async () => {
    await setUp()
    const id = await asked()
    await come(mail({ inReplyTo: '<unknown@x.example>', references: ['<sent-1@shop.example>', '<unknown@x.example>'] }))
    expect((await view(id)).run.status).toBe('finished')
    await come(mail({ from: 'eve@customer.example' }))
    const second = (await runs())[1].id
    await come(mail({ from: 'eve@customer.example', threadId: 'thread-2' }))
    expect((await view(second)).run.status).toBe('finished')
  })

  it('never guesses: the same subject and sender start a run of their own', async () => {
    await setUp()
    const id = await asked()
    await come(mail({ subject: 'Re: Order 7' }))
    expect((await runs()).map((r) => r.status)).toEqual(['waiting', 'waiting'])
    expect((await view(id)).messages).toHaveLength(1)
  })

  it('keeps an automatic reply with the run and goes on waiting', async () => {
    await setUp()
    const id = await asked()
    await come(mail({ inReplyTo: '<sent-1@shop.example>', automatic: true, body: 'I am away' }))
    const v = await view(id)
    expect([v.run.status, v.messages.at(-1)!.outcome]).toEqual(['waiting', 'automatic'])
    await come(mail({ inReplyTo: '<sent-1@shop.example>', body: 'Back again' }))
    expect((await view(id)).run.status).toBe('finished')
    expect(await runs()).toHaveLength(1)
  })

  it('gives a late reply and one from somebody else a run of their own, linked both ways', async () => {
    await setUp()
    const id = await asked()
    await come(mail({ inReplyTo: '<sent-1@shop.example>', from: 'mallory@other.example' }))
    const other = (await view(id)).messages.at(-1)!
    expect(other).toMatchObject({ outcome: 'other sender' })
    expect((await view(other.startedRunId!)).replyToRunId).toBe(id)
    expect((await view(id)).run.status).toBe('waiting')
    now += 3 * DAY + 1000
    await p.services.waits.expire(T)
    await p.worker.drain()
    expect((await view(id)).run.output).toMatchObject({ nodes: { silent: { text: 'Order 7' } } })
    await come(mail({ inReplyTo: '<sent-1@shop.example>', body: 'Sorry, late' }))
    const late = (await view(id)).messages.at(-1)!
    expect(late.outcome).toBe('late')
    expect(late.startedRunId).toBeTruthy()
    expect((await messages()).every((m) => m.intake === null)).toBe(true)
  })

  it('takes a reply that came before the run waited', async () => {
    await setUp()
    hold = async () => {
      hold = undefined
      mailbox.deliver(mail({ inReplyTo: '<sent-1@shop.example>', body: 'Fast' }))
      await p.services.ingress.pollMailbox(T, 'inbox', mailbox)
    }
    const id = await asked()
    const v = await view(id)
    expect(v.run.status).toBe('finished')
    expect(v.messages.at(-1)).toMatchObject({ outcome: 'woke', body: 'Fast' })
    expect(await runs()).toHaveLength(1)
  })

  it('counts the same reply once, however often it is delivered and wherever it stopped', async () => {
    await setUp()
    mailbox = new FakeMailbox(true)
    const id = await asked()
    const answer = mail({ inReplyTo: '<sent-1@shop.example>', body: 'Three' })
    mailbox.deliver(answer)
    // it stopped after the row was written and before the knock: the next delivery knocks
    await p.services.ingress.pollMailbox(T, 'inbox', mailbox)
    await db().query('delete from queue_messages')
    await p.services.ingress.pollMailbox(T, 'inbox', mailbox)
    await p.worker.drain()
    expect((await view(id)).run.status).toBe('finished')
    expect(await runs()).toHaveLength(1)
    expect(await messages()).toHaveLength(2)
    expect(http.requests).toHaveLength(1)
  })

  it('is found by the sweep when the knock is lost and nobody delivers it again', async () => {
    await setUp()
    const id = await asked()
    mailbox.deliver(mail({ inReplyTo: '<sent-1@shop.example>', body: 'Three' }))
    await p.services.ingress.pollMailbox(T, 'inbox', mailbox)
    await db().query('delete from queue_messages')
    await db().query(`update run_waits set ended_at = now() - interval '10 minutes'`)
    expect(await p.services.recovery.sweep(T)).toEqual({ requeued: 1, failed: 0 })
    await p.worker.drain()
    expect((await view(id)).run.status).toBe('finished')
  })

  it('of a reply and the deadline in the same moment, one ends the wait', async () => {
    await setUp()
    const id = await asked()
    now += 3 * DAY + 1000
    mailbox.deliver(mail({ inReplyTo: '<sent-1@shop.example>' }))
    await Promise.all([p.services.waits.expire(T), p.services.ingress.pollMailbox(T, 'inbox', mailbox)])
    await p.worker.drain()
    const v = await view(id)
    const last = v.messages.at(-1)!
    expect(v.run.status).toBe('finished')
    const ended = (v.run.output as any).nodes
    expect(last.outcome === 'woke' ? ended.answered : ended.silent).toBeTruthy()
    expect(last.outcome === 'woke' ? ended.silent : ended.answered).toBeFalsy()
  })

  it('starts the run of a late reply that a stop left behind', async () => {
    await setUp()
    const id = await asked()
    await p.services.runs.cancel(T, id)
    await come(mail({ inReplyTo: '<sent-1@shop.example>', body: 'Late' }))
    const [m] = (await messages()).slice(-1)
    const started = m.started_run_id as string
    await db().query(`update run_messages set started_run_id = null, intake = $2::jsonb, created_at = now() - interval '5 minutes' where message_key = $1`, [m.message_key, JSON.stringify({ workflow: 'orders', kind: 'email', dedupeKey: 'left-behind' })])
    expect(await p.services.ingress.startUntaken(T)).toEqual({ started: 1 })
    expect(await p.services.ingress.startUntaken(T)).toEqual({ started: 0 })
    expect((await messages()).at(-1)!.started_run_id).not.toBe(started)
  })

  it('sends nothing and asks nobody in a replay', async () => {
    await setUp()
    const id = await asked()
    await come(mail({ inReplyTo: '<sent-1@shop.example>', body: 'Three' }))
    const { runId } = await p.engine.replay({ tenantId: T, sourceRunId: id })
    await p.engine.process(T, runId)
    const v = await view(runId)
    expect(v.run.status).toBe('finished')
    expect((v.run.output as any).nodes.answered).toEqual({ text: 'Three' })
    expect(v.messages).toEqual([])
    expect(http.requests).toHaveLength(1)
  })

  it('is looked after by the timer for waits', async () => {
    await setUp()
    const seen: string[] = []
    p.services.ingress.startUntaken = async (t) => { seen.push(t); return { started: 0 } }
    const timers = startTimers(p, { waitMs: 10 })
    await expect.poll(() => seen).toContain(T)
    await timers.stop()
  })
})

describe('the practice route', () => {
  const app = () => createApp(p, { apiKey: 'k' })
  const post = async (id: string, body: unknown, role = 'agency-owner') => {
    const r = await app().request(`/v1/runs/${id}/practice`, { method: 'POST', headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': role, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: r.status, body: (await r.json()) as any }
  }

  it('answers as the customer and lets the time pass', async () => {
    await setUp()
    const id = await asked()
    expect((await post(id, { do: 'reply', automatic: true, body: 'Away' })).body).toEqual({ runId: id })
    expect((await view(id)).run.status).toBe('waiting')
    expect((await post(id, { do: 'time' })).status).toBe(200)
    await p.worker.drain()
    expect((await view(id)).run.output).toMatchObject({ nodes: { silent: {} } })
    expect((await post(id, { do: 'time' })).status).toBe(409)
    const late = await post(id, { do: 'reply', body: 'Too late' })
    expect(late.body.runId).not.toBe(id)
  })

  it('is refused as soon as one system is real, and to people who do not build', async () => {
    await setUp()
    const id = await asked()
    expect((await post(id, { do: 'time' }, 'client-staff')).status).toBe(403)
    await p.services.connections.upsert(T, { name: 'mail', env: 'live', kind: 'gmail', settings: {}, readOnly: false })
    expect((await post(id, { do: 'time' })).status).toBe(409)
    expect((await view(id)).run.status).toBe('waiting')
  })
})

describe('the settings', () => {
  const registry = new ComponentRegistry()
  for (const c of [email, sendEmail, wait, note, gate]) registry.register(c)
  const errors = (yaml: string) => analyzeWorkflow(parseWorkflowYaml(yaml), registry).errors.join('\n')

  it('are checked before a workflow is deployed', () => {
    expect(errors(YAML)).toBe('')
    expect(errors(YAML.replace('$.nodes.ask.messageId', '$.nodes.ask.sent'))).toContain('names the box that sent the email')
    expect(errors(YAML.replace('config: { for: 3d }, ', ''))).toContain('either the setting "for"')
    expect(errors(YAML.replace('  - reply.expired -> silent\n', ''))).toContain('its exit "expired" has to lead somewhere')
    expect(errors(YAML.replace('in: { sent: $.nodes.ask.messageId }', 'in: {}'))).toContain('has no exit "message"')
  })
})

describe('an email written by a program', () => {
  const raw = (header: string) => parseMime(Buffer.from(`From: a@b.example\r\nTo: c@d.example\r\nSubject: x\r\nMessage-ID: <1@b.example>\r\n${header}\r\n\r\nhi\r\n`), 'gmail-1')
  it('is told by its headers', async () => {
    expect((await raw('Auto-Submitted: auto-replied')).automatic).toBe(true)
    expect((await raw('X-Autoreply: yes')).automatic).toBe(true)
    expect((await raw('Content-Type: multipart/report; report-type=delivery-status; boundary=b')).automatic).toBe(true)
    expect((await raw('Auto-Submitted: no')).automatic).toBeUndefined()
    expect((await raw('X-Mailer: hand')).automatic).toBeUndefined()
  })
})
