import { describe, it, expect, afterEach } from 'vitest'
import { z } from 'zod'
import { createLogger, maskSecrets } from '@ap/adapters'
import { createApp, startTimers, type Platform } from '@ap/control-api'
import { defineComponent } from '@ap/components'
import { T, deploy, manual, miniPlatform } from './helpers.ts'

const lines: string[] = []
const log = createLogger({ write: (l) => lines.push(l) })
const read = () => lines.map((l) => JSON.parse(l))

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
    expect(read()).toEqual([expect.objectContaining({ level: 'warn', event: 'sign-in refused', route: 'POST /v1/auth/login', status: 429 })])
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
})
