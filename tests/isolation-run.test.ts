/** A client's box run in its own process behaves as it does inside the server. */
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { Database, Http, Tool } from '@ap/ports'
import type { ComponentDef } from '@ap/core'
import * as coreNs from '@ap/core'
import * as portsNs from '@ap/ports'
import * as componentsNs from '@ap/components'
import * as zodNs from 'zod'
import { closeBoxes, esbuildImporter, registerHostModules } from '@ap/builder'
import { analyzeWorkflow } from '@ap/runtime'
import { parseWorkflowYaml, ComponentRegistry } from '@ap/core'
import { clientFolder } from '../packages/builder/test/box-fixture.ts'
import { deploy, manual, miniPlatform, runOnce, T } from './helpers.ts'
import { removeDir, tempDir } from './tmp.ts'

registerHostModules({ zod: zodNs, '@ap/core': coreNs, '@ap/ports': portsNs, '@ap/components': componentsNs })
const f = clientFolder()
const here = esbuildImporter({ cacheDir: `${f.base}/in-process` })
const apart = f.importer()
afterAll(closeBoxes)

/** The same file, once imported into this process and once as a stand-in. */
async function both(name: string, source: string): Promise<[ComponentDef, ComponentDef]> {
  const file = f.write(`components/${name}/component.ts`, source)
  return [(await here(file)).default as ComponentDef, (await apart(file)).default as ComponentDef]
}

const sizes = `
import { defineComponent, exit } from '@ap/core'
import { z } from 'zod'
export default defineComponent({
  kind: 'route', name: 'routes/size', ports: ['big', 'small'],
  config: z.object({ limit: z.number().default(10) }),
  input: z.object({ n: z.number(), note: z.string().optional(), lines: z.array(z.object({ qty: z.number().default(1) })).default([]) }),
  output: z.object({ n: z.number(), count: z.number(), note: z.string().optional() }),
  async run({ input, config }: any) { return exit(input.n > config.limit ? 'big' : 'small', { n: input.n, count: input.lines.length, note: input.note }) },
})
`
const twice = `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({
  kind: 'code', name: 'code/twice', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
  async run({ input }: any) { return { n: input.n * 2 } },
})
`
const yaml = `workflow: sizes
version: 1
nodes:
  start: { use: triggers/manual }
  size: { use: routes/size, in: { n: $.trigger.n, note: $.trigger.missing } }
  big: { use: code/twice, in: { n: $.nodes.size.n } }
  small: { use: code/twice, in: { n: $.nodes.size.count, typo: $.trigger.n } }
edges:
  - start -> size
  - size.big -> big
  - size.small -> small
`
const outputs = (events: any[]) => events.map((e) => [e.type, e.nodeId ?? null, e.data?.port ?? null, e.data?.output ?? null])

describe('a box run apart from the server', () => {
  it('gives the compiler the same errors and warnings, and a run the same events', async () => {
    const [sizeHere, sizeApart] = await both('routes/size', sizes)
    const [twiceHere, twiceApart] = await both('code/twice', twice)
    const registry = (defs: ComponentDef[]) => defs.reduce((r, d) => r.register(d), new ComponentRegistry().register(manual))
    const inProcess = analyzeWorkflow(parseWorkflowYaml(yaml), registry([sizeHere, twiceHere]))
    const isolated = analyzeWorkflow(parseWorkflowYaml(yaml), registry([sizeApart, twiceApart]))
    expect([isolated.errors, isolated.warnings]).toEqual([inProcess.errors, inProcess.warnings])

    const good = yaml.replace(', note: $.trigger.missing', '').replace(', typo: $.trigger.n', '')
    const runs = []
    for (const comps of [[sizeHere, twiceHere], [sizeApart, twiceApart]]) {
      const p = await miniPlatform([manual, ...comps])
      await deploy(p, good)
      runs.push([await runOnce(p, 'sizes', { n: 50 }), await runOnce(p, 'sizes', { n: 3 })])
      await p.close()
    }
    for (const [a, b] of [[runs[0][0], runs[1][0]], [runs[0][1], runs[1][1]]]) {
      expect([b.run.status, b.run.error]).toEqual(['finished', null])
      expect(outputs(b.events)).toEqual(outputs(a.events))
    }
  })

  it('refuses a bad input once, with the same words, whatever on_fail says', async () => {
    const [a, b] = await both('code/twice', twice)
    const bad = `workflow: bad\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  t: { use: code/twice, in: { n: $.trigger.word }, config: { tries: 3, on_fail: skip } }\nedges:\n  - start -> t\n`
    const ran = []
    for (const comp of [a, b]) {
      const loose = { ...manual, output: zodNs.any(), input: zodNs.any() } as ComponentDef
      const p = await miniPlatform([loose, comp])
      await deploy(p, bad)
      ran.push(await runOnce(p, 'bad', { word: 'x' }))
      await p.close()
    }
    expect([ran[1].run.status, ran[1].run.error]).toEqual([ran[0].run.status, ran[0].run.error])
    expect(ran[1].run.error).toContain('input is not valid')
    expect(outputs(ran[1].events)).toEqual(outputs(ran[0].events))
  })
})

const everything = `
import { defineComponent, RetryWithFeedback } from '@ap/core'
import { z } from 'zod'
export default defineComponent({
  kind: 'agent', name: 'agents/all', config: z.object({ tries: z.number().default(2) }), input: z.object({ n: z.number() }),
  output: z.object({}).passthrough(), tools: ['echo'], connections: ['shop', 'web'], prompts: ['ask'],
  async run({ input, ctx }: any) {
    if (ctx.attempt === 1) throw new RetryWithFeedback('say which row')
    const prompt = await ctx.prompt('ask', { n: input.n })
    const [model, tool] = await Promise.all([ctx.model.generate({ model: 'fake-x', prompt: prompt.text }), ctx.tools.call('echo', { at: input.n })])
    const db = await ctx.connections.database('shop')
    const rows = await db.query('select price from items where id = $1', [input.n])
    const web = await ctx.connections.http('web')
    const reply = await web.request({ method: 'GET', url: '/stock' })
    const key = ctx.tenantId + '/box/a.bin'
    await ctx.documents.put(key, new Uint8Array([1, 2, 3]))
    const file = await ctx.documents.get(key)
    let undeclared = 'opened'
    try { await ctx.connections.database('other') } catch (e: any) { undeclared = e.message }
    const person = await ctx.askHuman({ question: 'ok?', data: { n: input.n } })
    return {
      prompt: prompt.text, model: model.text, when: tool.when instanceof Date, bytes: Array.from(file.data ?? file),
      rows, reply: reply.body, undeclared, feedback: ctx.feedback, decision: person.decision, key: ctx.idempotencyKey.length,
    }
  },
})
`

describe('what a box run apart may do', () => {
  it('is what it may do inside the server: every ctx member, a pause for a person across a restart, a replay', async () => {
    const [inside, apartDef] = await both('agents/all', everything)
    const seen: any[] = []
    for (const comp of [inside, apartDef]) {
      const calls = { db: 0, http: 0, tool: 0, model: 0 }
      const tool: Tool = { name: 'echo', async call() { calls.tool++; return { when: new Date(0) } } }
      const db: Database = { query: async () => (calls.db++, [{ price: 7 }] as any), exec: async () => {}, transaction: async () => { throw new Error('no') } }
      const http: Http = { request: async () => (calls.http++, { status: 200, headers: {}, body: { stock: 3 } }) }
      const dir = tempDir('iso-run-')
      const open = () => miniPlatform([manual, comp], {
        dataDir: join(dir, 'db'), documentsDir: join(dir, 'files'), tools: [tool],
        drivers: { database: { stand: async () => db }, http: { stand: async () => http } },
        fakeModel: () => (calls.model++, { text: 'fine' }),
      })
      let p = await open()
      await p.services.prompts.addVersion(T, 'ask', 'row {{n}}', { by: 'test' })
      for (const name of ['shop', 'web']) await p.services.connections.upsert(T, { name, env: 'live', kind: 'stand', settings: {}, readOnly: false } as any)
      await deploy(p, `workflow: all\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  a: { use: agents/all, in: { n: $.trigger.n } }\nedges:\n  - start -> a\n`)
      const paused = await runOnce(p, 'all', { n: 4 })
      expect([paused.run.status, paused.run.error]).toEqual(['waiting', null])
      await p.close()
      p = await open()
      const [review] = await p.root.forTenant(T).query(`select id from reviews where status = 'asked'`)
      await p.services.runs.answerReview(T, review.id, { decision: 'approved', by: 'ann' })
      await p.worker.drain()
      const done = (await p.services.runs.get(T, paused.run.id))!
      expect([done.run.status, done.run.error]).toEqual(['finished', null])
      const before = { ...calls }
      const again = await p.engine.replay({ tenantId: T, sourceRunId: paused.run.id })
      const replayed = (await p.services.runs.get(T, again.runId))!
      expect([replayed.run.status, replayed.run.error]).toEqual(['finished', null])
      expect(calls).toEqual(before)
      expect(replayed.events.filter((e) => e.type.startsWith('replay.'))).toEqual([])
      // sorted: the model and the tool are asked at once, and either may be written down first
      seen.push({ out: done.events.find((e) => e.type === 'node.finished' && e.nodeId === 'a')!.data.output, types: done.events.map((e) => e.type).sort(), calls })
      await p.close()
      await removeDir(dir)
    }
    expect(seen[1].out).toMatchObject({ prompt: 'row 4', model: '{"text":"fine"}', when: true, bytes: [1, 2, 3], rows: [{ price: 7 }], reply: { stock: 3 }, feedback: ['say which row'], decision: 'approved' })
    expect(seen[1].out.undeclared).toContain('is not allowed to use connection "other"')
    expect(seen[1]).toEqual(seen[0])
  })

  it('has its open model call stopped, and recorded as stopped, when its try is over', async () => {
    const [, box] = await both('agents/slow', `
      import { defineComponent } from '@ap/core'
      import { z } from 'zod'
      export default defineComponent({ kind: 'agent', name: 'agents/slow', config: z.object({}), input: z.object({}), output: z.object({}),
        async run({ ctx }: any) { await ctx.model.generate({ model: 'fake-x', prompt: 'q' }); return {} } })
    `)
    let stopped = false
    const p = await miniPlatform([manual, box], {
      fakeModel: (req) => new Promise<never>((_, reject) => req.signal!.addEventListener('abort', () => ((stopped = true), reject(req.signal!.reason)), { once: true })),
    })
    await deploy(p, `workflow: slow\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  a: { use: agents/slow, config: { timeout: 4, tries: 1 } }\nedges:\n  - start -> a\n`)
    const r = await runOnce(p, 'slow', {})
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toContain('took longer than 4s')
    expect(stopped).toBe(true)
    expect(r.events.find((e) => e.type === 'call.model')!.data.error).toContain('took longer than')
    await p.close()
  })

  /** Runs a box that takes 1.5 seconds once for each of `items`, all at once as far as the loop goes. */
  async function many(box: ComponentDef, items: number, timeout: number) {
    const p = await miniPlatform([manual, box, componentsNs.library.find((c) => c.name === 'flow/for-each')!])
    await deploy(p, `workflow: many\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  loop: { use: flow/for-each, over: $.trigger.items, config: { parallel: ${items} } }\n  work: { use: code/span, in: { n: $.item }, config: { timeout: ${timeout} } }\nedges:\n  - start -> loop\n  - loop -> work\n`)
    const r = await runOnce(p, 'many', { items: Array.from({ length: items }, (_, i) => i + 1) })
    await p.close()
    return r
  }
  const span = `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({
  kind: 'code', name: 'code/span', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number(), from: z.number(), to: z.number() }),
  async run({ input }: any) { const from = Date.now(); await new Promise((r) => setTimeout(r, 1500)); return { n: input.n * 2, from, to: Date.now() } },
})
`
  const spans = (r: Awaited<ReturnType<typeof many>>) => r.events.filter((e) => e.type === 'node.finished' && e.nodeId === 'work').map((e) => e.data.output as { n: number; from: number; to: number })

  it('takes a setting that the box turns into another value, as it does inside the server', async () => {
    const [here, box] = await both('code/coerce', `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({
  kind: 'code', name: 'code/coerce', config: z.object({ limit: z.coerce.number(), day: z.preprocess(String, z.string()), name: z.string().default('x') }), input: z.object({}), output: z.object({ got: z.any() }),
  async run({ config }: any) { return { got: [config.limit, config.day, config.name] } },
})
`)
    const flow = `workflow: coerce\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  work: { use: code/coerce, config: { limit: '5', day: 5 } }\nedges:\n  - start -> work\n`
    for (const comp of [here, box]) {
      const p = await miniPlatform([manual, comp])
      await deploy(p, flow)
      const r = await runOnce(p, 'coerce', {})
      expect([r.run.status, r.run.error]).toEqual(['finished', null])
      expect(r.events.find((e) => e.type === 'node.finished' && e.nodeId === 'work')!.data.output.got).toEqual([5, '5', 'x'])
      await p.close()
    }
    const wrong = analyzeWorkflow(parseWorkflowYaml(flow.replace("limit: '5'", "limit: '5', name: 7, typo: 1")), new ComponentRegistry().register(manual).register(box))
    expect(wrong.errors.join(' ')).toMatch(/unknown setting "typo"/)
    expect(wrong.errors.join(' ')).toMatch(/name/)
  })

  it('runs as many at once as a for-each asks for', async () => {
    const [, box] = await both('code/span', span)
    const r = await many(box, 4, 60)
    expect([r.run.status, r.run.error]).toEqual(['finished', null])
    expect(r.events.find((e) => e.type === 'node.finished' && e.nodeId === 'loop')!.data.count).toBe(4)
    const done = spans(r)
    expect(done.map((s) => s.n).sort((a, b) => a - b)).toEqual([2, 4, 6, 8])
    expect(Math.max(...done.map((s) => done.filter((o) => o.from <= s.from && s.from < o.to).length))).toBeGreaterThan(1)
  })

  it('counts the time of a box from when it gets its process, not from when it asked for one', async () => {
    const file = f.write('components/queued/span/component.ts', span)
    const box = (await f.importer({ limits: { memoryMb: 256, processes: 1 } })(file)).default as ComponentDef
    const r = await many(box, 4, 4)
    expect([r.run.status, r.run.error]).toEqual(['finished', null])
  })
})
