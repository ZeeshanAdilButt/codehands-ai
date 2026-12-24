import { describe, expect, it } from 'vitest'
import { basicLib, miniPlatform, T } from './helpers.ts'

describe('daily housekeeping', () => {
  it('removes old finished work and keeps what a waiting run and fresh rows need', async () => {
    const p = await miniPlatform(basicLib)
    const q = (sql: string, params?: unknown[]) => p.root.query(sql, params)
    for (const [id, status] of [['done', 'finished'], ['wait', 'waiting']]) {
      await q(`insert into runs (id, tenant_id, workflow, status, trigger_kind) values ($1,$2,'w',$3,'api')`, [id, T, status])
      await q(`insert into checkpoints (tenant_id, thread_id, ns, checkpoint_id, type, checkpoint, metadata) values ($1,$2,'','c','json','e30=','e30=')`, [T, id])
      await q(`insert into checkpoint_writes (tenant_id, thread_id, ns, checkpoint_id, task_id, idx, channel, type, value) values ($1,$2,'','c','t',0,'x','json','e30=')`, [T, id])
    }
    const message = (id: string, run: string, status: string, days: number) =>
      q(`insert into queue_messages (id, tenant_id, queue, payload, status, created_at, locked_at) values ($1,$2,'runs',$3::jsonb,$4, now() - ($5 || ' days')::interval, now() - ($5 || ' days')::interval)`, [id, T, JSON.stringify({ type: 'start', runId: run }), status, String(days)])
    await message('old-done', 'done', 'done', 15)
    await message('old-gone', 'purged-long-ago', 'done', 15)
    await message('old-failed', 'done', 'failed', 31)
    await message('new-failed', 'done', 'failed', 15)
    await message('new-done', 'done', 'done', 13)
    await message('of-waiting', 'wait', 'done', 100)
    await message('old-ready', 'done', 'ready', 100)
    for (const [id, days] of [['old', 91], ['new', 89]] as const) await q(`insert into schedule_fires (tenant_id, id, schedule_id, scheduled_for, status, at) values ($1,$2,'s',now(),'started', now() - ($3 || ' days')::interval)`, [T, id, String(days)])
    await q(`insert into users (id, email) values ('u','a@example.com')`)
    for (const [id, days] of [['past', -1], ['live', 1]] as const) await q(`insert into sessions (id, token_hash, user_id, expires_at, absolute_expires_at) values ($1,$1,'u', now() + ($2 || ' days')::interval, now() + interval '90 days')`, [id, String(days)])
    for (const [id, days] of [['past', -31], ['live', -29]] as const) await q(`insert into password_resets (id, token_hash, user_id, expires_at) values ($1,$1,'u', now() + ($2 || ' days')::interval)`, [id, String(days)])

    await p.services.housekeeping.run()

    const ids = async (sql: string) => (await q(sql)).map((r) => r.id as string).sort()
    expect(await ids('select id from queue_messages')).toEqual(['new-done', 'new-failed', 'of-waiting', 'old-ready'])
    expect(await ids('select id from schedule_fires')).toEqual(['new'])
    expect(await ids('select id from sessions')).toEqual(['live'])
    expect(await ids('select id from password_resets')).toEqual(['live'])
    expect(await ids('select thread_id as id from checkpoints')).toEqual(['wait'])
    expect(await ids('select thread_id as id from checkpoint_writes')).toEqual(['wait'])
    await p.close()
  })

  it('takes more than one batch', async () => {
    const p = await miniPlatform(basicLib)
    await p.root.query(`insert into queue_messages (id, tenant_id, queue, payload, status, created_at) select 'm' || n, $1, 'runs', '{}'::jsonb, 'done', now() - interval '20 days' from generate_series(1, 2500) n`, [T])
    expect((await p.services.housekeeping.run()).messages).toBe(2500)
    await p.close()
  })
})
