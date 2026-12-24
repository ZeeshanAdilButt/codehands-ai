import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { createApp, type Platform } from '@ap/control-api'
import { HeartbeatService } from '@ap/services'
import { T, manual, miniPlatform } from './helpers.ts'

let p: Platform | undefined
afterEach(async () => {
  await p?.close()
  p = undefined
})

const scrape = (app: ReturnType<typeof createApp>, token?: string) => app.request('/metrics', token ? { headers: { authorization: `Bearer ${token}` } } : {})

describe('GET /metrics', () => {
  it('is closed without AP_METRICS_TOKEN, and opens only for that token', async () => {
    p = await miniPlatform([manual])
    expect((await scrape(createApp(p, { metricsToken: '' }), 'anything')).status).toBe(404)
    const app = createApp(p, { apiKey: 'svc-key', metricsToken: 'scrape-me' })
    expect((await scrape(app)).status).toBe(401)
    expect((await scrape(app, 'svc-key')).status).toBe(401)
    const ok = await scrape(app, 'scrape-me')
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8')
  })

  it('counts the queue, live runs and model calls, with no run id', async () => {
    p = await miniPlatform([manual])
    const job = (id: string, runAt: string) => p!.root.query(`insert into queue_messages (id, tenant_id, queue, payload, status, run_at) values ($1,$2,'runs','{}','ready', now() + $3::interval)`, [id, T, runAt])
    await job('old', '-120 seconds')
    await job('later', '1 hour')
    for (const [id, status, mode] of [['run_a', 'finished', 'live'], ['run_b', 'failed', 'live'], ['run_c', 'failed', 'test']]) {
      await p.root.query(`insert into runs (id, tenant_id, workflow, status, mode, finished_at) values ($1,$2,'w',$3,$4,now())`, [id, T, status, mode])
    }
    await p.root.query(`insert into events (tenant_id, run_id, seq, type, ts, data) values ($1,'run_b',1,'call.model',now(),$2::jsonb)`, [T, JSON.stringify({ name: 'claude "x"\\y', error: 'no credit' })])
    await new HeartbeatService(p.root).beat('timer:alerts', 'host:1', { failures: 2 })
    await new HeartbeatService(p.root).beat('worker', 'host:2', { pool: { total: 3, idle: 1, waiting: 0, max: 10 } })
    const res = await scrape(createApp(p, { metricsToken: 'k' }), 'k')
    const text = await res.text()
    const lines = text.split('\n').filter((l) => l && !l.startsWith('#'))
    expect(lines).toContain('ap_database_up 1')
    expect(lines).toContain('ap_queue_jobs{status="ready"} 2')
    expect(lines).toContain('ap_queue_jobs{status="active"} 0')
    expect(Number(lines.find((l) => l.startsWith('ap_queue_oldest_waiting_seconds '))!.split(' ')[1])).toBeGreaterThanOrEqual(120)
    expect(lines).toContain('ap_workers 1')
    expect(lines).toContain('ap_timer_failures{timer="alerts"} 2')
    expect(lines).toContain('ap_runs_recent{result="finished"} 1')
    expect(lines).toContain('ap_runs_recent{result="failed"} 1')
    expect(lines).toContain('ap_model_calls_recent{model="claude \\"x\\"\\\\y",result="error"} 1')
    expect(lines).toContain('ap_db_pool_connections{process="worker",instance="host:2",state="idle"} 1')
    for (const l of lines) expect(l).toMatch(/^[a-z_]+(\{([a-z_]+="(\\.|[^"\\])*",?)+\})? -?[0-9.e+]+$/)
    expect(text).not.toMatch(/run_[abc]/)
  })

  it('answers in time, saying the database is down, when a query never ends', async () => {
    p = await miniPlatform([manual])
    const app = createApp(p, { metricsToken: 'k', metricsTimeoutMs: 100 })
    let asked = 0
    const query = p.root.query
    p.root.query = (() => {
      asked++
      return new Promise(() => {})
    }) as typeof query
    const [a, b] = await Promise.all([scrape(app, 'k'), scrape(app, 'k')])
    const first = asked
    await scrape(app, 'k')
    p.root.query = query
    for (const res of [a, b]) expect(await res.text()).toContain('ap_database_up 0')
    // the read in flight is shared, so an exhausted pool gets no further waiters
    expect(asked).toBe(first)
    expect(first).toBe(1)
  })

  it('is not passed on by the front door', () => {
    expect(readFileSync(new URL('../deploy/Caddyfile', import.meta.url), 'utf8')).toMatch(/handle \/metrics \{\s+respond 404/)
  })
})
