import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { createLogger, maskSecrets } from '@ap/adapters'
import { createApp, startTimers, type Platform } from '@ap/control-api'
import { defineComponent } from '@ap/components'
import { T, deploy, manual, miniPlatform } from './helpers.ts'

const lines: string[] = []
const log = createLogger({ write: (l) => lines.push(l) })
const read = () => lines.map((l) => JSON.parse(l))
/** Without the one line every changing or refused call gets (tests/ops-request-id.test.ts). */
const said = () => read().filter((l) => l.event !== 'request')

const boom = defineComponent({
  kind: 'code',
  name: 'code/boom',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run() {
    throw new Error('the ERP said no\nBearer abc.def.ghi was refused')
  },
})
const WF = `
workflow: fails
nodes:
  start: { use: triggers/manual }
  bad: { use: code/boom, in: { n: $.trigger.n } }
edges:
  - start -> bad
`

let p: Platform | undefined
afterEach(async () => {
  lines.length = 0
  await p?.close()
  p = undefined
})

describe('log lines', () => {
  it('are one line of JSON with level, event, workspace, run id and the error message only', () => {
    const err = Object.assign(new Error('first line\nsecond line'), { body: { password: 'hunter2hunter2' } })
    log.error('request failed', { workspace: 't1', run: 'run_1', error: err })
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain('\n')
    expect(lines[0]).not.toContain('hunter2')
    expect(read()[0]).toMatchObject({ level: 'error', event: 'request failed', workspace: 't1', run: 'run_1', error: 'first line second line' })
    expect(Date.parse(read()[0].time)).toBeGreaterThan(0)
  })

  it('leaves out what it does not know, keeps long messages short, and takes anything thrown', () => {
    log.warn('odd', { error: 'x'.repeat(5000), workspace: undefined })
    log.info('plain')
    expect(Object.keys(read()[0])).toEqual(['time', 'level', 'event', 'error'])
    expect(read()[0].error.length).toBeLessThan(600)
    expect(read()[1]).toMatchObject({ level: 'info', event: 'plain' })
  })

  it('masks passwords, tokens, keys and the input a parse error quotes', () => {
    const secrets = [
      'Authorization: Bearer abcdefg.hijk-lmn',
      'session jfs_0123456789abcdef and invite jfi_0123456789abcdef and reset jfr_0123456789abcdef',
      'connect postgres://jiffy:s3cretpass@db:5432/jiffy failed',
      'bad link https://x.test/reset-password?token=abc123def&next=1',
      'login {"password":"hunter2hunter2"} refused',
      'api_key=sk-ant-REDACTED',
      'key sk-proj-abcdefghijklmnop rejected, xoxb-1111-2222-abcd too',
      'post https://hooks.slack.com/services/T000/B000/XXXXXXXX failed',
      `Unexpected token 'p', "pay 4000 to Ann" is not valid JSON`,
    ]
    const out = secrets.map(maskSecrets).join(' | ')
    for (const s of ['abcdefg.hijk', '0123456789abcdef', 's3cretpass', 'abc123def', 'hunter2', 'abcdefghijklmnop', 'xoxb-1111', 'XXXXXXXX', 'Ann']) expect(out).not.toContain(s)
    expect(maskSecrets('the ERP said no: customer 4711 is blocked')).toBe('the ERP said no: customer 4711 is blocked')
  })

  it('masks a quoted value to its closing quote, an address password to its last @, and Slack and Stripe secrets', () => {
    // put together here, so that no scanner takes these for real keys
    const stripe = ['sk_' + 'live_51Habcdefghijklmnop', 'rk_' + 'live_51Hqrstuvwxyzabcdef', 'sk_' + 'test_51Hzyxwvutsrqponm']
    const secrets = [
      'could not connect {"password":"correct horse battery staple"}',
      `bad login password='open sesame please' for the desk`,
      'body {"client_secret": "first \\"middle\\" final words", "n": 1}',
      'cut off {"token":"alpha bravo charlie',
      'nested {\\"password\\":\\"delta echo foxtrot\\"}',
      'post https://hooks.slack-gov.com/services/T000/B000/golfhotelindia failed',
      'post https://hooks.slack.com/triggers/T000/julietkilolima failed, then {"url":"https://hooks.slack.com/x","password":"mike november"}',
      'connect postgres://u:pa@ss@db.test:5432/x failed',
      'send smtps://ann@x.test:oscarpapa@mail.test:465 failed',
      `no such key ${stripe.join(' or ')}`,
    ]
    const out = secrets.map(maskSecrets)
    for (const s of ['horse', 'staple', 'sesame', 'please', 'middle', 'final', 'bravo', 'charlie', 'echo', 'foxtrot', 'golfhotel', 'julietkilo', 'november', 'pa@', 'ss@', 'oscarpapa', 'abcdefghij', 'qrstuvwx', 'zyxwvuts']) expect(out.join(' | ')).not.toContain(s)
    expect(out[0]).toBe('could not connect {"password":"***"}')
    expect(out[2]).toBe('body {"client_secret": "***", "n": 1}')
    expect(out[7]).toBe('connect postgres://***@db.test:5432/x failed')
    // nothing to hide: an @ after the path is not a password, and a quoted word with no key before it stays
    for (const plain of ['GET https://x.test/p?email=a@b.test failed', 'GET http://db.test:5432/users/a@b.test failed', `Unknown option 'password' in "the settings"`]) expect(maskSecrets(plain)).toBe(plain)
  })

  it('does not repeat what another system answered or a model said, which can quote what was sent', () => {
    const messages = [
      'erp create failed with 422: {"customer":"Ann Lee","total":4000}',
      'ERP answered 400: {"customer":"Ann Lee"}',
      'crm answered 409 for POST /contacts: {"email":"ann@x.test","name":"Ann Lee"}',
      'Anthropic answered 400: {"error":"prompt mentions Ann Lee"}',
      'whatsapp send failed: 400 "Ann Lee is not a valid recipient"',
      'mcp tool mail.send failed: could not deliver to Ann Lee',
      'label must be one of order, other, got "a letter from Ann Lee"',
    ]
    for (const m of messages) expect(maskSecrets(m)).not.toMatch(/Ann/)
    expect(maskSecrets(messages[0])).toBe('erp create failed with 422: [answer not logged]')
  })
})

describe('what the server logs', () => {
  it('a failed run: the workspace, the run id and the message', async () => {
    p = await miniPlatform([manual, boom], { log })
    await deploy(p, WF)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'fails', input: { n: 1 }, triggerKind: 'api' })
    await p.engine.process(T, runId)
    const failed = read().filter((l) => l.event === 'run failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ level: 'error', workspace: T, run: runId })
    expect(failed[0].error).toContain('the ERP said no')
    expect(lines.join()).not.toContain('abc.def.ghi')
  })

  it('a queued job that throws, and a queue that cannot be read (once, not twice a second)', async () => {
    p = await miniPlatform([manual, boom], { log })
    await p.queue.enqueue({ tenantId: T, queue: 'runs', payload: { type: 'start', runId: 'run_missing' } })
    await p.worker.tick()
    expect(read().find((l) => l.event === 'run job failed')).toMatchObject({ level: 'warn', workspace: T, run: 'run_missing' })

    lines.length = 0
    const claim = p.queue.claim.bind(p.queue)
    p.queue.claim = async () => {
      throw new Error('database is gone')
    }
    for (let i = 0; i < 20; i++) expect(await p.worker.safeTick()).toBe(false)
    p.queue.claim = claim
    expect(read()).toEqual([expect.objectContaining({ level: 'error', event: 'worker could not take a job', error: 'database is gone' })])
  })

  it('an API request that breaks: the route, not the address, and nothing from the body', async () => {
    p = await miniPlatform([manual], { log })
    const app = createApp(p, { apiKey: 'svc-key' })
    p.services.runs.get = async () => {
      throw new Error('disk is full')
    }
    const res = await app.request('/v1/runs/run_42?token=abc123def', { headers: { authorization: 'Bearer svc-key', 'x-tenant-id': T, 'x-role': 'agency-owner' } })
    expect(res.status).toBe(500)
    expect(read()).toEqual([expect.objectContaining({ level: 'error', event: 'request failed', workspace: T, run: 'run_42', route: 'GET /v1/runs/:id', status: 500, error: 'disk is full' })])
    expect(lines.join()).not.toContain('abc123def')

    lines.length = 0
    let status = 0
    for (let i = 0; i < 9; i++) status = (await app.request('/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ann@x.test', password: 'a very secret guess' }) })).status
    expect(status).toBe(429)
    expect(said()).toEqual([expect.objectContaining({ level: 'warn', event: 'sign-in refused', route: 'POST /v1/auth/login', status: 429 })])
    expect(lines.join()).not.toMatch(/secret guess|ann@x\.test/)
  })

  it('a timer pass that fails, with the workspace', async () => {
    p = await miniPlatform([manual], { log })
    p.quality.alerts.evaluate = async () => {
      throw new Error('mail relay down')
    }
    const timers = startTimers(p, { alertMs: 20 })
    await new Promise((r) => setTimeout(r, 300))
    await timers.stop()
    expect(read().find((l) => l.event === 'alert check failed')).toMatchObject({ level: 'error', workspace: T, error: 'mail relay down' })
  })

  it('an alert and a review notice that were not delivered: the workspace and the kind of channel, never an address', async () => {
    const refuse = async () => {
      throw new Error('550 no such mailbox <desk@example.test>')
    }
    p = await miniPlatform([manual], { log, alertMailer: { send: refuse } })
    await p.quality.alerts.createRule(T, { type: 'review_waiting', params: { hours: 1 }, channels: [{ kind: 'email', to: ['desk@example.test'] }] })
    await p.root.query(`insert into reviews (id, tenant_id, run_id, node_id, workflow, status, asked_at) values ('rv_1',$1,'run_1','n','w','asked', now() - interval '2 days')`, [T])
    p.reviewNotices.send = async () => ({ sent: 0, failed: 2 })
    const timers = startTimers(p, { alertMs: 20, noticeMs: 20 })
    await new Promise((r) => setTimeout(r, 400))
    await timers.stop()
    expect(read().find((l) => l.event === 'alert not delivered')).toMatchObject({ level: 'warn', workspace: T, channel: 'email' })
    expect(read().find((l) => l.event === 'review notices not sent')).toMatchObject({ level: 'warn', workspace: T, count: 2 })
    expect(lines.join()).not.toContain('desk@example.test')
  })

  it('a hosted process that waits for the migrations says so in the same shape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-wait-'))
    const env = { ...process.env, AP_DATA_DIR: dir, DATABASE_URL: '' }
    const child = spawn(process.execPath, ['--import', 'tsx', 'apps/cli/src/ops.ts', 'worker'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env })
    let text = ''
    const said = new Promise<string>((resolve) => {
      const take = (chunk: Buffer) => {
        text += chunk.toString('utf8')
        const line = text.split('\n').slice(0, -1).find((l) => l.includes('waiting for database migrations'))
        if (line) resolve(line)
      }
      child.stdout.on('data', take)
      child.stderr.on('data', take)
      child.on('exit', () => resolve(text))
    })
    try {
      expect(JSON.parse(await said)).toMatchObject({ level: 'info', event: 'waiting for database migrations' })
    } finally {
      child.removeAllListeners('exit')
      const gone = new Promise((r) => (child.exitCode === null ? child.once('exit', r) : r(null)))
      child.kill()
      await gone
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }, 90_000)
})
