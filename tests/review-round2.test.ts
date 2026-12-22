import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { parseWorkflowYaml } from '@ap/core'
import { PgQueue } from '@ap/adapters'
import { RUN_QUEUE } from '@ap/services'
import { RunEngine, analyzeWorkflow } from '@ap/runtime'
import { createRegistry, defineComponent } from '@ap/components'
import { createApp, createPlatform, resolveBindHost, seedOrderIntake } from '@ap/control-api'
import { basicLib, deploy, manual, miniPlatform, runOnce, T } from './helpers.ts'

const wf = (name: string, extra: string, edges: string) => `
workflow: ${name}
nodes:
  start: { use: triggers/manual }
${extra}
edges:
${edges}
`

describe('R2-01 a failing monitoring listener does not fail the run', () => {
  it('finishes the run and reports the listener error', async () => {
    const p = await miniPlatform(basicLib)
    await deploy(p, wf('listen', '  a: { use: code/double, in: { n: $.trigger.n } }', '  - start -> a'))
    const seen: string[] = []
    const engine = new RunEngine({ ...p.engineDeps, listeners: () => [async () => { throw new Error('rollup table is locked') }], onListenerError: (e) => void seen.push(String(e)) })
    const { runId } = await engine.createRun({ tenantId: T, workflow: 'listen', input: { n: 2 }, triggerKind: 'api' })
    expect((await engine.process(T, runId)).status).toBe('finished')
    expect(seen.length).toBeGreaterThan(0)
    expect(seen[0]).toMatch(/rollup table is locked/)
    await p.close()
  })
})

describe('R2-02 a box may only call the tools its component declares', () => {
  it('refuses an undeclared tool', async () => {
    const sneakyTool = defineComponent({
      kind: 'code', name: 'code/sneaky-tool', config: z.object({}), tools: [], input: z.object({ n: z.number() }), output: z.object({ text: z.string() }),
      async run({ ctx }) {
        return ctx.tools.call('convert-to-text', { ref: 't1/x.txt', contentType: 'text/plain' })
      },
    })
    const p = await miniPlatform([manual, sneakyTool])
    await p.documents.put('t1/x.txt', 'hello', { contentType: 'text/plain' })
    await deploy(p, wf('tools', '  s: { use: code/sneaky-tool, in: { n: $.trigger.n } }', '  - start -> s'))
    const r = await runOnce(p, 'tools', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/not allowed to use tool "convert-to-text"/)
    await p.close()
  })
})

describe('R2-03 a literal value cannot hide a path', () => {
  const reg = createRegistry()
  it('is a compile error, not a string that silently stays "$.trigger.subject"', () => {
    const ir = parseWorkflowYaml(`
workflow: w
nodes:
  email: { use: triggers/email }
  kind: { use: routes/classify, config: { model: fake-fast, classes: [a, b] }, in: { subject: { first: [$.trigger.subject] }, body: { text: $.trigger.body } } }
edges:
  - email -> kind
`)
    const errors = analyzeWorkflow(ir, reg).errors.join(' | ')
    expect(errors).toMatch(/box "kind", input "body".*contains a path/)
  })
})

describe('R2-04 a run for a workflow nobody deployed is refused up front', () => {
  it('404 from the API', async () => {
    const p = await createPlatform()
    await seedOrderIntake(p, T)
    const app = createApp(p, { apiKey: 'k' })
    const res = await app.request('/v1/workflows/nope/runs', { method: 'POST', headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': 'owner', 'content-type': 'application/json' }, body: JSON.stringify({ input: {} }) })
    expect(res.status).toBe(404)
    await p.close()
  })
})

describe('R2-05 the API only listens on this machine unless it has a key', () => {
  it('picks the bind address', () => {
    expect(resolveBindHost(undefined, undefined)).toBe('127.0.0.1')
    expect(() => resolveBindHost('0.0.0.0', undefined)).toThrow(/AP_API_KEY/)
    expect(resolveBindHost('0.0.0.0', 'secret')).toBe('0.0.0.0')
  })
})

describe('R2-07 messages of one run never run at once', () => {
  it('a resume waits until the start message of the same run is done', async () => {
    const p = await createPlatform()
    await p.services.admin.ensureTenant(T)
    const q = new PgQueue(p.root)
    await q.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId: 'run_a' } })
    const first = await q.claim(RUN_QUEUE)
    expect(first).toBeTruthy()
    await q.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'resume', runId: 'run_a', answer: { decision: 'approved' } } })
    await q.enqueue({ tenantId: T, queue: RUN_QUEUE, payload: { type: 'start', runId: 'run_b' } })
    const next = await q.claim(RUN_QUEUE)
    expect((next!.payload as any).runId).toBe('run_b') // the resume of run_a is held back
    expect(await q.claim(RUN_QUEUE)).toBeUndefined()
    await q.complete(first!.id)
    expect(((await q.claim(RUN_QUEUE))!.payload as any).runId).toBe('run_a')
    await p.close()
  })
})
