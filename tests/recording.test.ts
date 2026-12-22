import { expect, it, vi } from 'vitest'
import { createApp } from '@ap/control-api'
import { openState, sealState, redactor, categories, recordingPolicy } from '@ap/ports'
import { Recorder } from '@ap/runtime'
import { T } from './helpers.ts'
import { runMsg, triagePlatform } from './quality-helpers.ts'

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
    const recorder = new Recorder(db).onEvent(async () => { throw new Error('private') })
    await recorder.write({ tenantId: T, runId, type: 'runner.event', data: { customerCode: 'private', password: 'private' } })
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private')
    const [run] = await db.query('select * from runs where id = $1', [runId])
    expect(run.status).toBe('finished')
    expect(run.active_state).toBeNull()
    expect(run.output.nodes.sort.label).toBe('refund')
    const rows = [run, ...await db.query('select * from events'), ...await db.query('select * from node_runs')]
    expect(JSON.stringify(rows)).not.toMatch(/private|a@example/)
    expect(JSON.stringify(rows)).toContain('[REDACTED_CUSTOM]')
    await expect(p.engine.replay({ tenantId: T, sourceRunId: runId })).rejects.toThrow(/redacted/)
    const plain = await runMsg(p, 'hello')
    expect((await p.engine.replay({ tenantId: T, sourceRunId: plain })).status).toBe('finished')
  } finally {
    warn.mockRestore()
    await p.close()
  }
})
