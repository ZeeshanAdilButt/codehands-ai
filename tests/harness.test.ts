import { describe, it, expect } from 'vitest'
import { basicLib, deploy, miniPlatform, runOnce, T } from './helpers.ts'

const wf = (name: string, extra: string, edges: string) => `
workflow: ${name}
nodes:
  start: { use: triggers/manual }
${extra}
edges:
${edges}
`

describe('harness: retries, limits, policy, scoped connections', () => {
  it('retries a box with feedback, then goes on', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('retry', '  f: { use: code/flaky, config: { failTimes: 1, tries: 2 }, in: { n: $.trigger.n } }', '  - start -> f'))
    const r = await runOnce(p, 'retry', { n: 5 })
    expect(r.run.status).toBe('finished')
    expect(r.events.filter((e) => e.type === 'node.retried')).toHaveLength(1)
    const f = r.nodes.find((n) => n.nodeId === 'f')!
    expect(f.attempt).toBe(2)
    expect(f.output.sawFeedback).toEqual(['boom 1'])
    await p.close()
  })

  it('stops the run when a box is still failing after its tries', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('giveup', '  f: { use: code/flaky, config: { failTimes: 5, tries: 2 }, in: { n: $.trigger.n } }', '  - start -> f'))
    const r = await runOnce(p, 'giveup', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/box "f" failed after 2 tries: boom 2/)
    expect(r.events.map((e) => e.type)).toContain('node.failed')
    expect(r.nodes.find((n) => n.nodeId === 'f')).toMatchObject({ status: 'failed', attempt: 2 })
    await p.close()
  })

  it('checks the output against the contract and retries', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('badout', '  b: { use: code/bad-output, in: { n: $.trigger.n } }', '  - start -> b'))
    const r = await runOnce(p, 'badout', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/did not match the required shape/)
    expect(r.events.filter((e) => e.type === 'node.retried')).toHaveLength(1)
    await p.close()
  })

  it('refuses an input that does not fit the contract, without retrying', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('badin', '  d: { use: code/double, in: { n: 7 } }', '  - start -> d'))
    const r = await runOnce(p, 'badin', { n: 'x' })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/input is not valid/)
    expect(r.nodes.map((n) => n.nodeId)).toEqual(['start'])
    await p.close()
  })

  it('stops a loop that comes back too often', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('loopy', '  fl: { use: routes/flip, max_visits: 3, in: { n: $.trigger.n } }', '  - start -> fl\n  - fl.again -> fl'))
    const r = await runOnce(p, 'loopy', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/ran 4 times, over its limit of 3/)
    await p.close()
  })

  it('applies the per-run budget on steps and writes a budget.exceeded event', async () => {
    const p = await miniPlatform(basicLib)
    await p.services.budgets.set(T, 'run', { maxSteps: 2 })
    await deploy(p, wf('steps', '  a: { use: code/double, in: { n: $.trigger.n } }\n  b: { use: code/double, in: { n: $.nodes.a.n } }', '  - start -> a\n  - a -> b'))
    const r = await runOnce(p, 'steps', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.events.find((e) => e.type === 'budget.exceeded')?.data.scope).toBe('run')
    await p.close()
  })

  it('applies the per-run budget on cost, with the price from the Models screen', async () => {
    const p = await miniPlatform(basicLib, { fakeModel: () => 'x'.repeat(400) })
    await p.services.admin.upsertModel(T, { name: 'fake-x', provider: 'fake', inputPerMTok: 1000, outputPerMTok: 1000 })
    await p.services.budgets.set(T, 'run', { maxCostUsd: 0.001 })
    await deploy(p, wf('cost', '  q: { use: agents/ask, in: { n: $.trigger.n } }', '  - start -> q'))
    const r = await runOnce(p, 'cost', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/over the run limit/)
    await p.close()
  })

  it('applies the tenant daily budget before the next model call', async () => {
    const p = await miniPlatform(basicLib, { fakeModel: () => 'ok' })
    await p.services.admin.upsertModel(T, { name: 'fake-x', provider: 'fake', inputPerMTok: 1000, outputPerMTok: 1000 })
    await p.services.budgets.set(T, 'tenant-day', { maxCostUsd: 0.01 })
    await deploy(p, wf('daily', '  q: { use: agents/ask, in: { n: $.trigger.n } }', '  - start -> q'))
    const first = await runOnce(p, 'daily', { n: 1 })
    expect(first.run.status).toBe('finished')
    expect((await p.services.budgets.usageToday(T)).costUsd).toBeGreaterThan(0.01)
    const second = await runOnce(p, 'daily', { n: 2 })
    expect(second.run.status).toBe('failed')
    expect(second.run.error).toMatch(/daily limit/)
    await p.close()
  })

  it('lets the policy engine block an Action above a limit, unless a person approved earlier', async () => {
    const p = await miniPlatform(basicLib)
    await p.services.policy.set(T, 'pol', { id: 'no-big-writes', component: 'actions/*', when: { path: 'n', gt: 100 }, then: 'block', message: 'too big to write' })
    await deploy(p, wf('pol', '  w: { use: actions/write, in: { n: $.trigger.n } }', '  - start -> w'))
    const ok = await runOnce(p, 'pol', { n: 5 })
    expect(ok.run.status).toBe('finished')
    const blocked = await runOnce(p, 'pol', { n: 500 })
    expect(blocked.run.status).toBe('failed')
    expect(blocked.run.error).toBe('too big to write')
    expect(blocked.events.some((e) => e.type === 'policy.blocked')).toBe(true)
    await p.close()
  })

  it('gives a box only the connections its component declares', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('scoped', '  s: { use: code/sneaky, in: { n: $.trigger.n } }', '  - start -> s'))
    const r = await runOnce(p, 'scoped', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/not allowed to use connection "secret-db"/)
    await p.close()
  })

  it('records every box and call so a run reads box by box', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('plain', '  a: { use: code/double, in: { n: $.trigger.n } }\n  b: { use: code/double, in: { n: $.nodes.a.n } }', '  - start -> a\n  - a -> b'))
    const r = await runOnce(p, 'plain', { n: 3 })
    expect(r.nodes.map((n) => [n.nodeId, n.output])).toEqual([['start', { n: 3, items: [] }], ['a', { n: 6 }], ['b', { n: 12 }]])
    expect(r.events.map((e) => e.type)).toEqual(['run.requested', 'run.started', 'node.started', 'node.finished', 'node.started', 'node.finished', 'node.started', 'node.finished', 'run.finished'])
    expect(r.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    await p.close()
  })
})

describe('step retries after a crash', () => {
  it('continues from the last checkpoint; the box that was cut off runs again with the same idempotency key', async () => {
    const { RunEngine } = await import('@ap/runtime')
    const { defineComponent } = await import('@ap/components')
    const { z } = await import('zod')
    const calls: Record<string, string[]> = { a: [], b: [], c: [] }
    const mk = (id: string) => defineComponent({
      kind: 'action', name: `actions/step-${id}`, config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
      async run({ input, ctx }) { calls[id].push(ctx.idempotencyKey); return input },
    })
    const p = await miniPlatform([...basicLib, mk('a'), mk('b'), mk('c')])
    await deploy(p, wf('crash', '  a: { use: actions/step-a, in: { n: $.trigger.n } }\n  b: { use: actions/step-b, in: { n: $.nodes.a.n } }\n  c: { use: actions/step-c, in: { n: $.nodes.b.n } }', '  - start -> a\n  - a -> b\n  - b -> c'))
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'crash', input: { n: 1 }, triggerKind: 'api' })
    // the database goes away once, right after box b has run and been recorded, before its checkpoint is saved
    let crashed = false
    const flakyRoot = {
      ...p.root,
      forTenant: (id: string) => {
        const db = p.root.forTenant(id)
        return { ...db, query: async (sql: string, params?: unknown[]) => { if (!crashed && sql.includes('insert into node_runs') && params?.[3] === 'b' && params?.[6] === 'ok') { crashed = true; throw new Error('connection lost') } return db.query(sql, params) } }
      },
    }
    const dying = new RunEngine({ ...p.engineDeps, root: flakyRoot as any })
    await expect(dying.process(T, runId)).rejects.toThrow('connection lost')
    expect((await p.services.runs.get(T, runId))!.run.status).toBe('running')
    expect(calls.a).toHaveLength(1)
    // another worker takes the message again
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    expect(calls.a).toHaveLength(1) // finished before the crash: not run again
    expect(calls.b).toHaveLength(2) // cut off: run again
    expect(calls.b[0]).toBe(calls.b[1]) // same key, so the outside system can ignore the repeat
    expect(calls.c).toHaveLength(1)
    expect(new Set([calls.a[0], calls.b[0], calls.c[0]]).size).toBe(3)
    const r = (await p.services.runs.get(T, runId))!
    expect(r.events.filter((e) => e.type === 'node.finished' && e.nodeId === 'b')).toHaveLength(1)
    await p.close()
  })
})
