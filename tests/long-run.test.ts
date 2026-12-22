import { describe, it, expect } from 'vitest'
import { renderTemplate } from '@ap/core'
import type { ModelRequest } from '@ap/ports'
import { MemoryDocuments } from '@ap/adapters'
import { LongRunConfig, LongRunner, DocumentStore, library, longRunPrompts, defineComponent } from '@ap/components'
import longRun from '../packages/components/src/agents/long-run.ts'
import { z } from 'zod'
import { miniPlatform, deploy, T } from './helpers.ts'

type Script = (req: ModelRequest, n: number, key: string) => unknown
const PATH = 't/longrun/r1/long'

/** A stand-in for what the harness gives a box: the real prompt texts, a scripted model, scripted tools, real storage. */
function rig(script: Script, o: { docs?: MemoryDocuments; tools?: Record<string, (input: any) => unknown>; costPerCall?: number; dryRun?: boolean } = {}) {
  const docs = o.docs ?? new MemoryDocuments()
  const calls: { key: string; prompt: string }[] = []
  const toolCalls: { name: string; input: any }[] = []
  let n = 0
  const ctx: any = {
    tenantId: 't', runId: 'r1', nodeId: 'long', attempt: 1, feedback: [], dryRun: !!o.dryRun, documents: docs,
    prompt: async (key: string, vars: Record<string, unknown>) => ({ key, text: renderTemplate(longRunPrompts[key], vars), template: '', versions: [], memoryIds: [] }),
    model: {
      generate: async (req: ModelRequest) => {
        n++
        const key = req.meta!.promptKey!
        calls.push({ key, prompt: req.prompt })
        const json = script(req, n, key)
        return { text: JSON.stringify(json), json, model: req.model, provider: 'fake', tokensIn: Math.ceil(req.prompt.length / 4), tokensOut: 20, costUsd: o.costPerCall ?? 0 }
      },
    },
    tools: {
      call: async (name: string, input: any) => {
        toolCalls.push({ name, input })
        if (!o.tools?.[name]) throw new Error(`no tool ${name}`)
        return o.tools[name](input)
      },
    },
    askHuman: async () => ({ decision: 'approved', by: 'tester' }),
  }
  const run = async (cfg: Record<string, unknown>, goal = 'write the report') => {
    const config = LongRunConfig.parse({ model: 'fake-x', ...cfg })
    const r: any = await longRun.run({ input: { goal }, config, ctx })
    return r.output as import('@ap/components').LongRunOutput & { }
  }
  const files = async (prefix = '') => (await docs.list(`${PATH}/${prefix}`)).map((k) => k.slice(PATH.length + 1)).sort()
  const read = async (name: string) => new TextDecoder().decode((await docs.get(`${PATH}/${name}`))!.data)
  return { ctx, docs, calls, toolCalls, run, files, read, callsOf: (k: string) => calls.filter((c) => c.key === k) }
}

const stepId = (prompt: string) => /CURRENT STEP\n([A-Za-z0-9_-]+):/.exec(prompt)?.[1] ?? '?'
const planOf = (ids: string[]) => ({ steps: ids.map((id) => ({ id, title: `Do ${id}`, instruction: `Carry out ${id}.` })) })

/** Plans s1 to s3, then finishes every step with a fact and a short result. */
const happy: Script = (req, _n, key) => {
  if (key === 'long-run.plan') return planOf(['s1', 's2', 's3'])
  if (key === 'long-run.step') return { action: 'finish', summary: `did ${stepId(req.prompt)}`, facts: { [stepId(req.prompt)]: true } }
  return { error: 'unexpected' }
}

describe('long-running agent: plan, steps, checkpoints, done', () => {
  it('writes a plan, works it in small steps, saves a checkpoint for each, and is done when the definition of done passes', async () => {
    const r = rig(happy, { tools: { suite: () => ({ passed: true }) } })
    const out = await r.run({ done: [{ name: 'tests pass', tool: 'suite', rule: 'result.passed == true' }] })
    expect(out.status).toBe('done')
    expect(out.steps.map((s) => `${s.id}:${s.status}`)).toEqual(['s1:done', 's2:done', 's3:done'])
    expect(out.facts).toEqual({ s1: true, s2: true, s3: true })
    expect(out.doneChecks).toEqual([{ name: 'tests pass', ok: true, detail: 'result.passed == true' }])
    expect(out.usage.turns).toBe(4) // the plan and one call per step
    // one checkpoint after the plan, one after each step, one when done
    expect((await r.files('checkpoints/')).length).toBe(5)
    expect(await r.files()).toEqual(expect.arrayContaining(['HANDOFF.md', 'progress.log', 'state.json']))
    const state = JSON.parse(await r.read('state.json'))
    expect(state.status).toBe('done')
    expect(state.plan).toHaveLength(3)
  })

  it('takes a plan written in the workflow and does not ask the model for one', async () => {
    const r = rig(happy)
    const out = await r.run({ steps: [{ id: 'a', title: 'First', instruction: 'x' }, { id: 'b', title: 'Second', instruction: 'y' }] })
    expect(out.status).toBe('done')
    expect(r.callsOf('long-run.plan')).toHaveLength(0)
  })

  it('keeps a progress log and a handoff note in words', async () => {
    const r = rig(happy)
    await r.run({})
    const log = (await r.read('progress.log')).trim().split('\n').map((l) => JSON.parse(l))
    expect(log.map((e: any) => e.n)).toEqual(log.map((_: any, i: number) => i + 1))
    expect(log.some((e: any) => e.kind === 'plan')).toBe(true)
    const handoff = await r.read('HANDOFF.md')
    expect(handoff).toMatch(/## Goal\nwrite the report/)
    expect(handoff).toMatch(/\[x\] s1: Do s1/)
  })

  it('runs in memory during replay and never touches the real saved state', async () => {
    const r = rig(happy, { dryRun: true })
    const out = await r.run({})
    expect(out.status).toBe('done')
    expect(await r.docs.list('t/longrun/')).toEqual([])
  })
})

describe('long-running agent: a fresh agent continues from the progress, nothing is in memory', () => {
  it('stops on the budget, and a new agent with a bigger budget carries on without redoing finished steps', async () => {
    const docs = new MemoryDocuments()
    const first = rig(happy, { docs })
    const a = await first.run({ budget: { maxTurns: 3 } })
    expect(a.status).toBe('stopped')
    expect(a.reason).toBe('budget:turns')
    expect(a.steps.map((s) => s.status)).toEqual(['done', 'done', 'pending'])

    // a different agent, no shared memory, only the same storage
    const second = rig(happy, { docs })
    const b = await second.run({ budget: { maxTurns: 20 } })
    expect(b.status).toBe('done')
    expect(second.callsOf('long-run.plan')).toHaveLength(0)
    expect(second.callsOf('long-run.step')).toHaveLength(1) // only s3 was left
    const pack = second.callsOf('long-run.step')[0].prompt
    expect(pack).toMatch(/\[x\] s1: Do s1\n\s+result: did s1/)
    expect(pack).toMatch(/\[x\] s2: Do s2/)
    expect(pack).toContain('   <- current')
    expect(pack).toMatch(/s1: true/)
    expect(pack).toMatch(/CURRENT STEP\ns3:/)
    expect(b.usage.turns).toBe(4) // usage carries across agents
  })

  it('a task that is already done answers again without work', async () => {
    const docs = new MemoryDocuments()
    await rig(happy, { docs }).run({})
    const again = rig(happy, { docs })
    const out = await again.run({})
    expect(out.status).toBe('done')
    expect(again.calls).toHaveLength(0)
  })

  it('a crash in the middle of a step loses nothing that was checkpointed', async () => {
    const docs = new MemoryDocuments()
    let boom = true
    const crashing: Script = (req, n, key) => {
      if (key === 'long-run.step' && stepId(req.prompt) === 's2' && boom) {
        boom = false
        throw new Error('the model provider fell over')
      }
      return happy(req, n, key)
    }
    const r = rig(crashing, { docs })
    await expect(r.run({})).rejects.toThrow(/fell over/)
    const saved = JSON.parse(await r.read('state.json'))
    expect(saved.plan.map((s: any) => s.status)).toEqual(['done', 'pending', 'pending'])
    // the harness runs the box again; it continues at s2
    const again = rig(crashing, { docs })
    const out = await again.run({})
    expect(out.status).toBe('done')
    expect(again.callsOf('long-run.step').map((c) => stepId(c.prompt))).toEqual(['s2', 's3'])
  })
})

describe('long-running agent: small steps that are checked', () => {
  it('a step is done only when its check passes; the model is told why it failed and tries again', async () => {
    let lint = 0
    const r = rig(happy, { tools: { lint: () => ({ clean: ++lint > 1 }) } })
    const out = await r.run({ stepChecks: { s2: { name: 'lint is clean', tool: 'lint', rule: 'result.clean == true' } } })
    expect(out.status).toBe('done')
    const s2 = r.callsOf('long-run.step').filter((c) => stepId(c.prompt) === 's2')
    expect(s2).toHaveLength(2)
    expect(s2[1].prompt).toMatch(/WHY THE LAST TRY DID NOT COUNT\ncheck "lint is clean" failed: result.clean == true was false/)
  })

  it('stops with step-failed when a step never passes its check, and says which', async () => {
    const r = rig(happy, { tools: { lint: () => ({ clean: false }) } })
    const out = await r.run({ budget: { maxTriesPerStep: 2 }, stepChecks: { s2: { name: 'lint is clean', tool: 'lint', rule: 'result.clean == true' } } })
    expect(out.status).toBe('stopped')
    expect(out.reason).toBe('step-failed')
    expect(out.detail).toMatch(/step s2/)
    expect(out.steps.map((s) => s.status)).toEqual(['done', 'failed', 'pending'])
  })

  it('replans once when the plan is finished but the definition of done still fails', async () => {
    let fixed = false
    const script: Script = (req, n, key) => {
      if (key === 'long-run.replan') return planOf(['fix'])
      if (key === 'long-run.step' && stepId(req.prompt) === 'fix') fixed = true
      return happy(req, n, key)
    }
    const r = rig(script, { tools: { report: () => ({ exists: fixed }) } })
    const out = await r.run({ done: [{ name: 'report exists', tool: 'report', rule: 'result.exists == true' }] })
    expect(out.status).toBe('done')
    expect(out.usage.replans).toBe(1)
    expect(out.steps.map((s) => s.id)).toEqual(['s1', 's2', 's3', 'fix'])
  })

  it('is not done, and says so, when the replans are used up', async () => {
    const r = rig(happy, { tools: { report: () => ({ exists: false }) } })
    const out = await r.run({ budget: { maxReplans: 0 }, done: [{ name: 'report exists', tool: 'report', rule: 'result.exists == true' }] })
    expect(out.status).toBe('stopped')
    expect(out.reason).toBe('not-done')
    expect(out.detail).toMatch(/report exists/)
    expect(out.doneChecks[0].ok).toBe(false)
  })

  it('a check on the agent\'s own notes can be the definition of done', async () => {
    const r = rig(happy)
    const out = await r.run({ done: [{ name: 'all facts gathered', kind: 'state', rule: 'state.facts.s3 == true' }] })
    expect(out.status).toBe('done')
  })
})

describe('long-running agent: sub-agents with a fresh context', () => {
  const SECRET = 'SECRET-DETAIL-FROM-SEARCH'
  const script: Script = (req, n, key) => {
    if (key === 'long-run.plan') return planOf(['s1'])
    if (key === 'long-run.subagent') return /search ->/.test(req.prompt) ? { action: 'finish', summary: 'The answer is 42. ' + 'x'.repeat(900) } : { action: 'tool', tool: 'search', input: { q: 'meaning' } }
    if (key === 'long-run.step') return /sub-agent #1 returned/.test(req.prompt) ? { action: 'finish', summary: 'used the sub-agent answer', facts: { answer: 42 } } : { action: 'delegate', task: 'find the answer' }
    return { error: 'unexpected' }
  }

  it('gives the sub-agent only its task, and takes back only a short summary', async () => {
    const r = rig(script, { tools: { search: () => ({ hits: [SECRET] }) } })
    const out = await r.run({ subagentSummaryChars: 120, tools: ['search'] })
    expect(out.status).toBe('done')
    expect(out.usage.subagents).toBe(1)
    const sub = r.callsOf('long-run.subagent')
    expect(sub[0].prompt).toContain('Your task: find the answer')
    expect(sub[0].prompt).toContain('Goal of the larger task: write the report')
    // fresh context: nothing of the parent's plan, facts or progress
    expect(sub[0].prompt).not.toMatch(/PLAN|RECENT PROGRESS|FACTS|CURRENT STEP/)
    // the parent sees the summary, clipped, and not what the sub-agent saw
    const parentAfter = r.callsOf('long-run.step')[1].prompt
    const returned = /sub-agent #1 returned: (.*)/.exec(parentAfter)?.[1] ?? ''
    expect(returned).toMatch(/^The answer is 42./)
    expect(returned.length).toBeLessThanOrEqual(120)
    expect(parentAfter).not.toContain(SECRET)
    // the whole transcript is kept for a person to read
    const transcript = await r.read('subagents/0001.json')
    expect(transcript).toContain(SECRET)
  })

  it('refuses more sub-agents than the budget allows and tells the agent', async () => {
    const r = rig(script, { tools: { search: () => ({ hits: [] }) } })
    const out = await r.run({ budget: { maxSubagents: 0 } })
    expect(r.callsOf('long-run.subagent')).toHaveLength(0)
    expect(out.status).toBe('stopped') // the scripted agent keeps asking and gets stuck, which is also a stop
    expect(['stuck']).toContain(out.reason)
  })
})

describe('long-running agent: compaction keeps the plan and the progress', () => {
  it('summarises old progress when the context grows, never the plan or the facts, and never deletes the log', async () => {
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6']
    const script: Script = (req, _n, key) => {
      if (key === 'long-run.plan') return planOf(ids)
      if (key === 'long-run.compact') return { summary: 'SUMMARY-OF-EARLIER: steps one to three went well' }
      if (key === 'long-run.step') return { action: 'finish', summary: `did ${stepId(req.prompt)}. ${'detail '.repeat(40)}`, facts: { [stepId(req.prompt)]: 1 } }
      return { error: 'unexpected' }
    }
    const r = rig(script)
    const out = await r.run({ context: { maxTokens: 500, keepRecent: 3, summaryChars: 200 }, budget: { maxTurns: 60 } })
    expect(out.status).toBe('done')
    expect(out.usage.compactions).toBeGreaterThanOrEqual(1)
    const steps = r.callsOf('long-run.step')
    const compacted = steps.filter((c) => c.prompt.includes('EARLIER WORK (summary)'))
    expect(compacted.length).toBeGreaterThan(0)
    expect(compacted[0].prompt).toContain('SUMMARY-OF-EARLIER')
    // the whole plan is in every pack, with every fact learned so far
    for (const c of steps) for (const id of ids) expect(c.prompt).toContain(`${id}: Do ${id}`)
    const last = steps[steps.length - 1].prompt
    for (const id of ids.slice(0, 5)) expect(last).toContain(`${id}: 1`)
    // old entries left the context but not the log
    const state = JSON.parse(await r.read('state.json'))
    expect(state.compacted.upTo).toBeGreaterThan(0)
    const log = (await r.read('progress.log')).trim().split('\n')
    expect(log.length).toBeGreaterThan(state.compacted.upTo)
    const firstTurn = log.map((l) => JSON.parse(l)).find((e: any) => e.kind === 'turn' && e.stepId === 's1')
    expect(firstTurn.text).toMatch(/^did s1/)
  })
})

describe('long-running agent: budget and stop conditions', () => {
  it('stops on cost, before the call that would go over', async () => {
    const r = rig(happy, { costPerCall: 0.4 })
    const out = await r.run({ budget: { maxCostUsd: 1 } })
    expect(out.reason).toBe('budget:cost')
    expect(r.calls).toHaveLength(3)
  })

  it('stops on tokens', async () => {
    const r = rig(happy)
    const out = await r.run({ budget: { maxTokens: 300 } })
    expect(out.reason).toBe('budget:tokens')
  })

  it('stops on time worked, counted across sessions', async () => {
    const docs = new MemoryDocuments()
    let clock = 0
    const mk = () => rig(happy, { docs })
    const a = mk()
    const cfg = LongRunConfig.parse({ model: 'fake-x', budget: { maxSeconds: 25 } })
    const tick = async (req: ModelRequest, gen: (r: ModelRequest) => Promise<any>) => {
      clock += 10_000
      return gen(req)
    }
    const original = a.ctx.model.generate
    a.ctx.model.generate = (req: ModelRequest) => tick(req, original)
    const store = new DocumentStore(docs, PATH)
    const out1 = await new LongRunner({ ctx: a.ctx, config: cfg, input: { goal: 'g' }, store, now: () => clock }).go()
    expect(out1.reason).toBe('budget:seconds')
    expect(out1.usage.seconds).toBeGreaterThanOrEqual(25)
    // a new session starts with the seconds already worked
    const b = mk()
    const out2 = await new LongRunner({ ctx: b.ctx, config: cfg, input: { goal: 'g' }, store, now: () => clock }).go()
    expect(out2.reason).toBe('budget:seconds')
    expect(b.calls).toHaveLength(0)
  })

  it('stops as stuck when the agent keeps calling tools and learns nothing', async () => {
    let i = 0
    const r = rig((_req, _n, key) => (key === 'long-run.plan' ? planOf(['s1']) : { action: 'tool', tool: 'look', input: { i: ++i } }), { tools: { look: () => ({ nothing: true }) } })
    const out = await r.run({ tools: ['look'], budget: { maxNoProgress: 3 } })
    expect(out.reason).toBe('stuck')
    expect(out.detail).toMatch(/3 model calls in a row/)
  })

  it('stops as stuck when the agent repeats itself', async () => {
    const r = rig((_req, _n, key) => (key === 'long-run.plan' ? planOf(['s1']) : { action: 'tool', tool: 'look', input: {} }), { tools: { look: () => ({}) } })
    const out = await r.run({ tools: ['look'], budget: { maxNoProgress: 10 } })
    expect(out.reason).toBe('stuck')
    expect(out.detail).toMatch(/same answer three times/)
  })

  it('stops when the agent says it is blocked, with its reason', async () => {
    const r = rig((_req, _n, key) => (key === 'long-run.plan' ? planOf(['s1']) : { action: 'blocked', reason: 'I need the client\'s login' }))
    const out = await r.run({})
    expect(out.reason).toBe('blocked')
    expect(out.detail).toBe('I need the client\'s login')
  })

  it('will not call a tool it was not given', async () => {
    let said = 0
    const script: Script = (req, _n, key) => {
      if (key === 'long-run.plan') return planOf(['s1'])
      if (++said === 1) return { action: 'tool', tool: 'rm-rf', input: {} }
      expect(req.prompt).toMatch(/tool "rm-rf" is not allowed here/)
      return { action: 'finish', summary: 'ok' }
    }
    const r = rig(script, { tools: { 'rm-rf': () => 'boom' } })
    const out = await r.run({ tools: ['look'] })
    expect(out.status).toBe('done')
    expect(r.toolCalls).toEqual([])
  })

  it('does not accept an answer that is not an action, and says what was wrong', async () => {
    let said = 0
    const r = rig((req, _n, key) => (key === 'long-run.plan' ? planOf(['s1']) : ++said === 1 ? { oops: true } : (expect(req.prompt).toMatch(/not one of the allowed actions/), { action: 'finish', summary: 'ok' })))
    expect((await r.run({})).status).toBe('done')
  })

  it('a stopped task is continued when it is run again with a bigger budget, and says what it continued after', async () => {
    const docs = new MemoryDocuments()
    await rig(happy, { docs }).run({ budget: { maxTurns: 2 } })
    const r = rig(happy, { docs })
    const out = await r.run({})
    expect(out.status).toBe('done')
    expect((await r.read('progress.log'))).toMatch(/continuing after: budget:turns/)
  })
})

// ---- through the engine: the harness, the event log, a review, a stopped exit ----

const task = defineComponent({
  kind: 'trigger',
  name: 'triggers/task',
  config: z.object({}),
  input: z.object({ goal: z.string() }),
  output: z.object({ goal: z.string() }),
  async run({ input }) {
    return input
  },
}) as any
const finish = defineComponent({
  kind: 'code',
  name: 'code/finish',
  config: z.object({}),
  input: z.object({ summary: z.string() }),
  output: z.object({ ok: z.boolean() }),
  async run() {
    return { ok: true }
  },
}) as any

describe('long-running agent inside a workflow', () => {
  async function platform(script: Script) {
    const reviewPerson = library.find((c) => c.name === 'reviews/person')!
    const p = await miniPlatform([task, longRun, finish, reviewPerson], { fakeModel: (req) => script(req, 0, req.meta?.promptKey ?? '') as any, tools: [{ name: 'suite', call: async () => ({ passed: true }) }] })
    for (const [k, v] of Object.entries(longRunPrompts)) await p.services.prompts.addVersion(T, k, v, { by: 't', note: 'seed', label: 'live' })
    return p
  }
  const yaml = `
workflow: long-job
nodes:
  t: { use: triggers/task }
  work:
    use: agents/long-run
    config:
      model: fake-x
      tools: [suite]
      budget: { maxTurns: 10 }
      done:
        - { name: tests pass, tool: suite, rule: result.passed == true }
        - { name: a person approves, kind: approval, question: Is the report good enough? }
    in: { goal: $.trigger.goal }
  ship: { use: code/finish, in: { summary: $.nodes.work.summary } }
  desk: { use: reviews/person, in: { data: $.nodes.work } }
edges:
  - t -> work
  - work.done -> ship
  - work.stopped -> desk
`

  it('pauses for the approval in the definition of done, then finishes on the same saved plan', async () => {
    const p = await platform(happy)
    await deploy(p, yaml)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'long-job', input: { goal: 'write the report' }, triggerKind: 'api' })
    expect((await p.engine.process(T, runId)).status).toBe('waiting')
    const open = (await p.services.runs.openReviews(T))[0]
    expect(open.question).toBe('Is the report good enough?')
    expect(open.data.steps.map((s: any) => s.status)).toEqual(['done', 'done', 'done'])
    await p.services.runs.answerReview(T, open.id, { decision: 'approved', by: 'owner' })
    await p.worker.drain()
    const view = (await p.services.runs.get(T, runId))!
    expect(view.run.status).toBe('finished')
    expect(view.nodes.map((n) => n.nodeId)).toEqual(['t', 'work', 'ship'])
    expect(view.nodes.find((n) => n.nodeId === 'work')!.port).toBe('done')
    // the model calls of the long task are in the event log like any others, and the plan was written once
    expect(view.events.filter((e) => e.type === 'call.model' && e.data.name === 'fake-x').length).toBe(4)
    await p.close()
  })

  it('leaves through "stopped" when the budget runs out, and the saved state is there for the next agent', async () => {
    const p = await platform(happy)
    await deploy(p, yaml.replace('maxTurns: 10', 'maxTurns: 2'))
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'long-job', input: { goal: 'write the report' }, triggerKind: 'api' })
    expect((await p.engine.process(T, runId)).status).toBe('waiting')
    const view = (await p.services.runs.get(T, runId))!
    expect(view.nodes.find((n) => n.nodeId === 'work')!.port).toBe('stopped')
    expect(view.nodes.find((n) => n.nodeId === 'work')!.output.reason).toBe('budget:turns')
    expect((await p.documents.list(`${T}/longrun/${runId}/work/`)).length).toBeGreaterThan(3)
    await p.close()
  })

  it('does not touch the saved state when the run is replayed', async () => {
    const p = await platform(happy)
    await deploy(p, yaml.split('\n').filter((l) => !l.includes('a person approves')).join('\n'))
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'long-job', input: { goal: 'write the report' }, triggerKind: 'api' })
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    const before = await p.documents.get(`${T}/longrun/${runId}/work/state.json`)
    const re = await p.engine.replay({ tenantId: T, sourceRunId: runId })
    expect(re.status).toBe('finished')
    const after = await p.documents.get(`${T}/longrun/${runId}/work/state.json`)
    expect(new TextDecoder().decode(after!.data)).toBe(new TextDecoder().decode(before!.data))
    expect((await p.documents.list(`${T}/longrun/${re.runId}/`)).length).toBe(0)
    await p.close()
  })
})

