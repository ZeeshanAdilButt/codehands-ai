import { expect, it, vi } from 'vitest'
import { createApp } from '@ap/control-api'
import { openState, sealState, redactor, categories, recordingPolicy } from '@ap/ports'
import { scoreOutput } from '@ap/services'
import { Recorder } from '@ap/runtime'
import { T } from './helpers.ts'
import { review, runMsg, triagePlatform } from './quality-helpers.ts'

it('masks nested credentials even when every optional category is disabled', () => {
  const input = { people: [{ email: 'a@example.org', password: 'private', accessToken: 'private',
    refresh_token: 'private', 'X-API-Key': 'private', Authorization: 'Bearer private' }] }
  const safe = redactor({ disabled: [...categories] }).json(input)
  expect(safe).toContain('a@example.org')
  expect(safe).not.toContain('private')
  expect(input.people[0].password).toBe('private')
})

it('detects values inside messages and retains business fields', () => {
  const safe = redactor().json({ fullName: 'Alice Doe', order: 'PO-42', phone: '+1234567890',
    message: 'a@example.org 192.168.0.1 4111 1111 1111 1111 123-45-6789 Bearer private' })
  for (const k of ['NAME', 'PHONE', 'EMAIL', 'IP', 'CARD', 'NATIONAL_ID', 'SECRET']) expect(safe).toContain('[REDACTED_' + k + ']')
  expect(safe).toContain('PO-42')
})

it('handles normalized mail, Gmail headers and Slack events', () => {
  const safe = redactor().json([{ from: 'private', subject: 'PO-42', body: 'private@example.org' },
    { payload: { headers: [{ name: 'To', value: 'private' }] } },
    { event: { channel: 'C1', user_profile: { real_name: 'private' }, text: 'private@example.org' } }])
  expect(safe).not.toContain('private')
  expect(safe).toContain('C1')
})

it('protects resumable state and binds it to its tenant and run', () => {
  const state = sealState(['one', 'run'], 'private')
  expect(state).not.toContain('private')
  expect(openState(['one', 'run'], state)).toBe('private')
  expect(() => openState(['two', 'run'], state)).toThrow()
  expect(openState(['one', 'run'], 'legacy')).toBe('legacy')
})

it('filters secrets in URLs, headers, error strings and nested Gmail parts', () => {
  const safe = redactor().json({
    url: 'https://example.org/api?access_token=private&limit=10',
    headers: [{ name: 'Authorization', value: 'private' }],
    error: 'error: password=private==',
    threadId: '42', payload: { parts: [{ body: { size: 7, data: 'private' } }] },
  })
  expect(safe).not.toContain('private')
  expect(safe).toContain('limit=10')
})

it('isolates policies, sanitizes records before insert and refuses incomplete replay', async () => {
  const p = await triagePlatform()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const app = createApp(p, { apiKey: 'k' })
    const put = (body: object, role = 'owner') => app.request('/v1/recording-policy', {
      method: 'PUT', headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': role, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect((await put({}, 'client-staff')).status).toBe(403)
    expect((await put({ tenantId: 'other', disabled: ['email'] })).status).toBe(400)
    expect((await put({ disabled: ['secret'] })).status).toBe(400)
    expect((await put({ fields: ['customerCode'] })).status).toBe(200)
    const db = p.root.forTenant(T)
    await expect(db.query("insert into recording_policies values ('other','{}')")).rejects.toThrow()
    expect(await recordingPolicy(p.root.forTenant('other'), 'other')).toEqual({})
    const runId = await runMsg(p, 'refund a@example.org')
    const recorder = new Recorder(db).onEvent(async () => { throw new Error('listener timeout for private@example.org') })
    await recorder.write({ tenantId: T, runId, type: 'runner.event', data: { customerCode: 'customer-sentinel-97', password: 'credential-sentinel-97' } })
    expect(JSON.stringify(warn.mock.calls)).toContain('listener timeout for [REDACTED_EMAIL]')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private')
    const [run] = await db.query('select * from runs where id = $1', [runId])
    expect(run.status).toBe('finished')
    expect(run.active_state).toBeNull()
    expect(run.output.nodes.sort.label).toBe('refund')
    const rows = [run, ...await db.query('select * from events'), ...await db.query('select * from node_runs')]
    expect(JSON.stringify(rows)).not.toMatch(/customer-sentinel-97|credential-sentinel-97|a@example/)
    expect(JSON.stringify(rows)).toContain('[REDACTED_CUSTOM]')
    expect((await p.engine.replay({ tenantId: T, sourceRunId: runId })).status).toBe('finished')
    const hidden = await runMsg(p, 'password=private')
    await expect(p.engine.replay({ tenantId: T, sourceRunId: hidden })).rejects.toThrow(/redacted/)
    const plain = await runMsg(p, 'hello')
    expect((await p.engine.replay({ tenantId: T, sourceRunId: plain })).status).toBe('finished')
  } finally {
    warn.mockRestore()
    await p.close()
  }
})

it('distinguishes business fields, arrays and timestamps from personal data', () => {
  const safe = redactor()
  const ordinary = { order: 'SAP purchase order 4500012345', time: '1700000000', max_token: 4000,
    sendEmail: true, automobile: 'Corolla', message: 'max_token: 4000' }
  expect(JSON.parse(safe.json(ordinary))).toEqual(ordinary)
  expect(JSON.parse(safe.json({ emails: [{ quantity: 4, email: 'a@b.test' }, 'a@b.test'] }))).toEqual({
    emails: [{ quantity: 4, email: '[REDACTED_EMAIL]' }, '[REDACTED_EMAIL]'],
  })
  expect(safe.text('Call 415-555-0123.')).toBe('Call [REDACTED_PHONE].')
  expect(safe.text('03001234567')).toBe('[REDACTED_PHONE]')
  expect(safe.text('Client IP:10.1.2.3')).toBe('Client IP:[REDACTED_IP]')
  expect(safe.text('IPv6 2001:db8::1')).toBe('IPv6 [REDACTED_IP]')
  expect(scoreOutput('[REDACTED_EMAIL]', '[REDACTED_EMAIL]').score).toBe(0)
})

it('preserves actors, pre-upgrade mail identities and distinct case expectations', async () => {
  const p = await triagePlatform()
  try {
    const db = p.root.forTenant(T)
    const actor = 'owner@example.org'
    const text = 'refund a@example.org 03001234567 SAP purchase order 4500012345'
    const runId = await runMsg(p, text)
    const dedupeKey = 'email:orders:<m1@example.org>'
    await db.query('update runs set dedupe_key = $1 where id = $2', [dedupeKey, runId])
    const request = { tenantId: T, workflow: 'triage', triggerKind: 'email', dedupeKey, input: { text } }
    const fresh = { ...request, dedupeKey: 'email:orders:<m2@example.org>' }
    const created = await p.engine.createRun(fresh)
    expect(created.deduped).toBe(false)
    for (const disabled of [['email'], []]) {
      await db.query('insert into recording_policies values ($1,$2::jsonb) on conflict (tenant_id) do update set policy = excluded.policy', [T, JSON.stringify({ disabled })])
      expect(await p.engine.createRun(request)).toEqual({ runId, deduped: true })
      expect(await p.engine.createRun(fresh)).toEqual({ runId: created.runId, deduped: true })
    }
    await p.services.admin.writeAudit(T, actor, 'promote', runId, { email: actor })
    const [audit] = await db.query("select actor, detail from audit_log where action = 'promote'")
    expect(audit).toEqual({ actor, detail: { email: '[REDACTED_EMAIL]' } })
    await review(p, runId, null)
    const [row] = await db.query('select id from reviews where run_id = $1', [runId])
    await p.services.runs.answerReview(T, row.id, { decision: 'approved', by: actor })
    expect((await db.query('select answered_by from reviews where id = $1', [row.id]))[0].answered_by).toBe(actor)
    const [run] = await db.query('select bundle_id from runs where id = $1', [runId])
    const tests = p.services.tests
    await tests.createCaseFromRun(T, runId, { name: 'same' })
    await tests.createCaseFromRun(T, runId, { name: 'different', expected: { nodes: { start: { text: text.replace('a@', 'b@') } } } })
    const result = await tests.scoreBundle(T, 'triage', run.bundle_id)
    expect(Object.fromEntries(result.results.map(r => [r.name, r.score]))).toEqual({ same: 1, different: 0 })
    expect(JSON.stringify(await tests.matrix(T, 'triage'))).not.toContain('@example.org')
  } finally {
    await p.close()
  }
})
