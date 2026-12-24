import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { EnvVault, LayeredVault, MemoryMailer } from '@ap/adapters'
import { createApp, startTimers, type PlatformOptions } from '@ap/control-api'
import { defineComponent, library } from '@ap/components'
import type { HttpRequest, WritableVault } from '@ap/ports'
import { deploy, miniPlatform, T } from './helpers.ts'

const HOOK = 'https://hooks.slack.com/services/T000/B000/not-a-real-token'
const CONSOLE = 'https://console.example.test'

const textTrigger = defineComponent({ kind: 'trigger', name: 'triggers/text', config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), async run({ input }) { return input } })
const done = defineComponent({ kind: 'code', name: 'code/done', config: z.object({}), input: z.object({ data: z.any() }), output: z.object({ data: z.any() }), async run({ input }) { return { data: input.data } } })

const WF = `
workflow: approvals
nodes:
  start: { use: triggers/text }
  desk: { use: reviews/person, config: { who: order desk, question: Check this order }, in: { data: $.trigger } }
  ok: { use: code/done, in: { data: $.nodes.desk.data } }
edges:
  - start -> desk
  - desk.approved -> ok
`

class Secrets implements WritableVault {
  m = new Map<string, string>()
  async get(ref: string) { return this.m.get(ref) }
  async set(ref: string, v: string) { this.m.set(ref, v) }
  async delete(ref: string) { return this.m.delete(ref) }
  async names() { return [...this.m.keys()] }
}

/** A fake mail server and a fake Slack: nothing leaves the process. `refuse` makes chosen addresses or Slack fail. */
function senders() {
  const refuse = new Set<string>()
  const mail = new MemoryMailer()
  const send = mail.send.bind(mail)
  mail.send = async (m) => {
    if (refuse.has(m.to)) throw new Error('the mail server refused it')
    await send(m)
  }
  const posts: HttpRequest[] = []
  const http = {
    request: async (r: HttpRequest) => {
      if (refuse.has('slack')) throw new Error(`could not reach ${r.url}`)
      posts.push(r)
      return { status: 200, headers: {}, body: 'ok' }
    },
  }
  return { mail, http, posts, refuse }
}

async function setup(o: PlatformOptions = {}) {
  const s = senders()
  const vault = new Secrets()
  const clock = { at: new Date() }
  const p = await miniPlatform([...library, textTrigger, done], { mailer: s.mail, alertHttp: s.http, vault, consoleUrl: CONSOLE, clock: { now: () => clock.at }, ...o })
  await deploy(p, WF)
  const ask = async (tenant = T, text = 'Order for a private customer') => {
    const { runId } = await p.engine.createRun({ tenantId: tenant, workflow: 'approvals', input: { text }, triggerKind: 'api' })
    await p.engine.process(tenant, runId)
    return (await p.services.runs.get(tenant, runId))!.reviews[0]
  }
  const on = (tenant = T) => p.reviewNotices.save(tenant, { enabled: true, emails: ['desk@example.test', 'Lead@Example.test'], webhookUrl: HOOK })
  return { p, ask, on, vault, clock, ...s }
}

describe('telling reviewers that a run waits', () => {
  it('sends nothing until the owner turns it on', async () => {
    const { p, ask, mail, posts } = await setup()
    await ask()
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    await p.reviewNotices.save(T, { emails: ['desk@example.test'], webhookUrl: HOOK })
    await ask()
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    expect(mail.sent).toHaveLength(0)
    expect(posts).toHaveLength(0)
    await p.close()
  })

  it('tries a notice again when the server stopped in the middle of sending it, within the same number of tries', async () => {
    const { p, ask, on, mail, clock } = await setup()
    await on()
    await ask()
    await p.reviewNotices.send(T)
    mail.sent.length = 0
    // what a process killed during the send leaves behind
    const stopped = (attempts: number) => p.root.query(`update review_notices set status = 'sending', attempts = $1, updated_at = $2`, [attempts, clock.at.toISOString()])
    await stopped(1)
    clock.at = new Date(clock.at.getTime() + 5 * 60_000)
    expect(await p.reviewNotices.send(T), 'it may still be on its way').toEqual({ sent: 0, failed: 0 })
    clock.at = new Date(clock.at.getTime() + 15 * 60_000)
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 3, failed: 0 })
    expect(mail.sent).toHaveLength(2)
    await stopped(5)
    clock.at = new Date(clock.at.getTime() + 20 * 60_000)
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    await p.close()
  })

  it('tells each address and Slack once, with a sign-in link and none of the run data', async () => {
    const { p, ask, on, mail, posts } = await setup()
    await on()
    const r = await ask()
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 3, failed: 0 })
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    const link = `${CONSOLE}/#/review/${r.id}?workspace=${T}`
    expect(mail.sent.map((m) => m.to).sort()).toEqual(['desk@example.test', 'lead@example.test'])
    for (const m of mail.sent) {
      expect(m.text).toContain(link)
      expect(m.text).toContain('approvals')
      expect(m.text + m.subject).not.toContain('private customer')
      expect(m.text).not.toContain('/hr/')
    }
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe(HOOK)
    expect(JSON.stringify(posts[0].body)).toContain(link)
    expect(JSON.stringify(posts[0].body)).not.toContain('private customer')
    await p.close()
  })

  it('leaves out reviews that were already waiting when it was turned on, and reviews already answered', async () => {
    const { p, ask, on, mail } = await setup()
    await ask()
    await on()
    const answered = await ask()
    await p.services.runs.answerReview(T, answered.id, { decision: 'approved', by: 'someone' })
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    expect(mail.sent).toHaveLength(0)
    await p.close()
  })

  it('does not announce a test run: a draft, staging, or a test from the console on any deployment', async () => {
    const { p, on, mail, posts } = await setup()
    const { live } = await p.services.deployments.labels(T, 'approvals')
    for (const label of ['draft', 'staging'] as const) await p.services.deployments.setLabel(T, 'approvals', label, live.bundleId, { by: 'test' })
    await on()
    // as the console starts them: through the ingress, with its label and request id
    const start = async (label: string, requestId?: string) => {
      const { runId } = await p.services.ingress.api(T, 'approvals', { text: 'sample' }, { label, requestId })
      await p.worker.drain()
      const review = (await p.services.runs.get(T, runId))!.reviews[0]
      expect(review.status).toBe('asked')
      return review
    }
    await start('draft', 'console-1700000000000-abcd')
    await start('staging', 'order-4710')
    await start('live', 'console-test-1700000000000-abcd')
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    expect(mail.sent).toHaveLength(0)
    expect(posts).toHaveLength(0)
    await start('live', 'order-4711')
    await start('live')
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 6, failed: 0 })
    await p.close()
  })

  it('does not send again from a second process on the same database', async () => {
    const { p, ask, on } = await setup()
    await on()
    await ask()
    await p.reviewNotices.send(T)
    const other = senders()
    const p2 = await miniPlatform([...library, textTrigger, done], { database: p.root, mailer: other.mail, alertHttp: other.http, vault: p.vault })
    expect(await p2.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    expect(other.mail.sent).toHaveLength(0)
    await p2.close()
    await p.close()
  })

  it('tries a failed send again later, only for the one that failed, and gives up after five tries', async () => {
    const { p, ask, on, mail, posts, refuse, clock } = await setup()
    await on()
    await ask()
    refuse.add('lead@example.test')
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 2, failed: 1 })
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 }) // not at once
    expect((await p.reviewNotices.failures(T)).map((f) => [f.recipient, f.attempts])).toEqual([['lead@example.test', 1]])
    for (let i = 0; i < 8; i++) {
      clock.at = new Date(clock.at.getTime() + 10 * 60_000)
      await p.reviewNotices.send(T)
    }
    expect((await p.reviewNotices.failures(T))[0].attempts).toBe(5)
    expect(mail.sent.map((m) => m.to)).toEqual(['desk@example.test'])
    expect(posts).toHaveLength(1)
    await p.close()
  })

  it('waits for a mail server instead of using up its tries', async () => {
    const { p, ask, on, mail } = await setup()
    await on()
    await ask()
    Object.defineProperty(mail, 'configured', { value: false, configurable: true })
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 1, failed: 0 }) // Slack only
    Object.defineProperty(mail, 'configured', { value: true })
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 2, failed: 0 })
    await p.close()
  })

  it('keeps workspaces apart', async () => {
    const { p, ask, on, mail, posts } = await setup()
    await p.services.admin.ensureTenant('t2')
    await deploy(p, WF, 't2')
    await on()
    await ask('t2')
    expect(await p.reviewNotices.send('t2')).toEqual({ sent: 0, failed: 0 })
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 0, failed: 0 })
    expect((await p.reviewNotices.settings('t2')).emails).toEqual([])
    expect(mail.sent).toHaveLength(0)
    expect(posts).toHaveLength(0)
    await p.close()
  })

  it('keeps the webhook address in the secret store only', async () => {
    const { p, ask, on, vault, refuse } = await setup()
    await on()
    await ask()
    refuse.add('slack')
    await p.reviewNotices.send(T)
    const rows = JSON.stringify([await p.root.query('select * from review_notice_settings'), await p.root.query('select * from review_notices')])
    expect(rows).not.toContain('not-a-real-token')
    expect(JSON.stringify(await p.reviewNotices.settings(T))).not.toContain('not-a-real-token')
    expect(JSON.stringify(await p.reviewNotices.failures(T))).not.toContain('not-a-real-token')
    expect(JSON.stringify(await p.reviewNotices.test(T))).not.toContain('not-a-real-token')
    expect([...vault.m.values()]).toEqual([HOOK])
    await p.reviewNotices.save(T, { webhookUrl: null })
    expect(vault.m.size).toBe(0)
    expect((await p.reviewNotices.settings(T)).slack.configured).toBe(false)
    await p.close()
  })

  it('refuses what is not a Slack webhook, a bad address, and turning on with nobody to tell', async () => {
    const { p } = await setup()
    for (const url of ['http://hooks.slack.com/services/x', 'https://example.test/hook', 'https://hooks.slack.com.example.test/x', 'nonsense']) {
      await expect(p.reviewNotices.save(T, { webhookUrl: url })).rejects.toThrow(/Slack incoming webhook/)
    }
    await expect(p.reviewNotices.save(T, { emails: ['nope'] })).rejects.toThrow(/not an email address/)
    await expect(p.reviewNotices.save(T, { enabled: true })).rejects.toThrow(/nobody to tell/)
    await expect(p.reviewNotices.save(T, { webhookEnv: 'ANTHROPIC_API_KEY' })).rejects.toThrow(/AP_NOTIFY_/)
    await p.close()
  })

  it('takes the webhook from the server settings where secrets cannot be typed in', async () => {
    const { p, ask, posts } = await setup({ vault: new EnvVault({ AP_NOTIFY_SLACK_WEBHOOK: HOOK }) })
    expect((await p.reviewNotices.settings(T)).canStoreSecret).toBe(false)
    await expect(p.reviewNotices.save(T, { webhookUrl: HOOK })).rejects.toThrow(/AP_NOTIFY_/)
    await p.reviewNotices.save(T, { enabled: true, webhookEnv: 'AP_NOTIFY_SLACK_WEBHOOK' })
    await ask()
    expect(await p.reviewNotices.send(T)).toEqual({ sent: 1, failed: 0 })
    expect(posts[0].url).toBe(HOOK)
    await p.close()
  })

  it('stores a typed webhook through a layered vault, as the console has it', async () => {
    const saved = new Secrets()
    const { p } = await setup({ vault: new LayeredVault([new EnvVault({}), saved]) })
    await p.reviewNotices.save(T, { webhookUrl: HOOK })
    expect([...saved.m.values()]).toEqual([HOOK])
    await p.close()
  })

  it('sends a test message and says what each one did', async () => {
    const { p, on, mail, posts, refuse } = await setup()
    await expect(p.reviewNotices.test(T)).rejects.toThrow(/nobody to tell/)
    await on()
    refuse.add('lead@example.test')
    expect(await p.reviewNotices.test(T)).toEqual([
      { channel: 'email', to: 'desk@example.test', ok: true },
      { channel: 'email', to: 'lead@example.test', ok: false, error: 'the mail server refused it' },
      { channel: 'slack', to: 'the Slack webhook', ok: true },
    ])
    expect(mail.sent[0].subject).toContain('Test')
    expect(posts).toHaveLength(1)
    await p.close()
  })

  it('is run by the timers every process starts, together with alerts and schedules', async () => {
    const { p, ask, on, mail } = await setup()
    await on()
    await ask()
    const timers = startTimers(p, { noticeMs: 20 })
    try {
      await vi.waitFor(() => expect(mail.sent).toHaveLength(2), { timeout: 5000 })
    } finally {
      await timers.stop()
    }
    await p.close()
  })
})

describe('review notices over the API', () => {
  it('is set up by the owner alone, and answering still needs a sign-in', async () => {
    const { p, ask, on, mail } = await setup()
    const app = createApp(p, { apiKey: 'test-key' })
    const call = async (method: string, path: string, role?: string, body?: unknown) => {
      const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...(role ? { authorization: 'Bearer test-key', 'x-role': role, 'x-tenant-id': T } : { 'x-tenant-id': T }) }, body: body === undefined ? undefined : JSON.stringify(body) })
      const text = await res.text()
      return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text }
    }
    for (const role of ['agency-builder', 'client-admin', 'client-staff']) {
      expect((await call('GET', '/v1/review-notices', role)).status).toBe(403)
      expect((await call('PUT', '/v1/review-notices', role, { enabled: false })).status).toBe(403)
      expect((await call('POST', '/v1/review-notices/test', role)).status).toBe(403)
    }
    expect((await call('PUT', '/v1/review-notices', 'agency-owner', { emails: ['nope'] })).status).toBe(400)
    const put = await call('PUT', '/v1/review-notices', 'agency-owner', { enabled: true, emails: ['desk@example.test'], webhookUrl: HOOK })
    expect([put.status, put.body.enabled, put.body.slack.configured]).toEqual([200, true, true])
    const get = await call('GET', '/v1/review-notices', 'agency-owner')
    expect(get.body).toMatchObject({ mailConfigured: true, linkBase: CONSOLE, linkLocalOnly: false, failures: [] })
    expect(JSON.stringify(get.body)).not.toContain('not-a-real-token')
    const test = await call('POST', '/v1/review-notices/test', 'agency-owner')
    expect(test.body.results.map((r: any) => r.ok)).toEqual([true, true])

    const r = await ask()
    await p.reviewNotices.send(T)
    expect(mail.sent.at(-1)!.text).toContain(r.id)
    expect((await call('POST', `/v1/reviews/${r.id}/answer`, undefined, { decision: 'approved' })).status).toBe(401)
    expect((await call('GET', `/v1/reviews/${r.id}`)).status).toBe(401)
    expect((await call('GET', '/hr/anything')).status).toBe(403) // no link was given: email answering is off until the owner turns it on
    await on()
    await p.close()
  })
})

describe('alerts and the same senders', () => {
  it('posts to the saved Slack webhook when a rule names Slack without an address', async () => {
    const { p, ask, on, posts } = await setup({ qualityClock: { now: () => new Date(Date.now() + 2 * 3600_000) } })
    await on()
    await ask()
    await p.quality.alerts.createRule(T, { type: 'review_waiting', params: { hours: 1 }, channels: [{ kind: 'slack' }] })
    const fired = await p.quality.alerts.evaluate(T)
    expect(fired[0].delivery).toEqual([{ channel: 'slack', ok: true }])
    expect(posts.at(-1)!.url).toBe(HOOK)
    expect((await p.quality.alerts.rules(T))[0].channels).toEqual([{ kind: 'slack' }])
    await p.close()
  })

  it('does not say an alert was emailed when there is no mail server', async () => {
    const { p, ask } = await setup({ mailer: undefined, env: {}, qualityClock: { now: () => new Date(Date.now() + 2 * 3600_000) } })
    await ask()
    await p.quality.alerts.createRule(T, { type: 'review_waiting', params: { hours: 1 }, channels: [{ kind: 'email', to: ['ops@example.test'] }, { kind: 'slack' }] })
    const [fired] = await p.quality.alerts.evaluate(T)
    expect(fired.delivery).toEqual([
      { channel: 'email', ok: false, error: expect.stringContaining('no mail server is set up') },
      { channel: 'slack', ok: false, error: expect.stringContaining('no Slack webhook is saved') },
    ])
    await p.close()
  })
})
