import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import type { ModelRequest } from '@ap/ports'
import { defineComponent, library } from '@ap/components'
import { createApp, type Platform } from '@ap/control-api'
import { deploy, miniPlatform, T } from './helpers.ts'
import { BASE_PROMPT, msgTrigger, qualityModel, sorter } from './quality-helpers.ts'

/**
 * The learning loop: corrections made in review and runs marked wrong turn into a proposed memory for the box that
 * produced the mistake. A person approves or rejects it on the Memory screen; nothing is used before that.
 */

const RULE = 'A chargeback counts as money going back to the customer.'

/** A second box with a prompt, so a correction can belong to more than one box. */
const summariser = defineComponent({
  kind: 'agent', name: 'agents/summarise', prompts: ['sum.main'],
  config: z.object({ model: z.string().default('fake-sum') }),
  input: z.object({ text: z.string() }), output: z.object({ summary: z.string() }),
  async run({ input, config, ctx }) {
    const p = await ctx.prompt('sum.main', { text: input.text })
    const r = await ctx.model.generate({ model: config.model, prompt: p.text, meta: { promptKey: 'sum.main', nodeId: ctx.nodeId } })
    return { summary: String((r.json as any).summary) }
  },
})

/** A code box between the model boxes and the review: it repeats their fields, but has no prompt to learn anything. */
const pack = defineComponent({
  kind: 'code', name: 'code/pack',
  config: z.object({}),
  input: z.object({ label: z.string(), summary: z.string(), ref: z.string() }), output: z.object({ label: z.string(), summary: z.string(), ref: z.string() }),
  async run({ input }) {
    return input
  },
})

const YAML = `
workflow: triage
nodes:
  start: { use: triggers/msg }
  sort: { use: agents/sort, config: { model: fake-sort }, in: { text: $.trigger.text } }
  check: { use: reviews/person, in: { data: $.nodes.sort } }
edges:
  - start -> sort
  - sort -> check
`

const TWO_BOXES = `
workflow: two
nodes:
  start: { use: triggers/msg }
  sort: { use: agents/sort, config: { model: fake-sort }, in: { text: $.trigger.text } }
  sum: { use: agents/summarise, in: { text: $.trigger.text } }
  all: { use: code/pack, in: { label: $.nodes.sort.label, summary: $.nodes.sum.summary, ref: $.trigger.text } }
  check: { use: reviews/person, in: { data: $.nodes.all } }
edges:
  - start -> sort
  - sort -> sum
  - sum -> all
  - all -> check
`

/** What the stand-in model answers when it is asked for a rule. Tests change it. */
let answer: (req: ModelRequest) => unknown = () => ({ rule: RULE })

async function platform(): Promise<Platform> {
  answer = () => ({ rule: RULE })
  const review = library.find((c) => c.name === 'reviews/person')!
  const p = await miniPlatform([msgTrigger, sorter, summariser, pack, review], {
    fakeModel: (req) => {
      if (req.meta?.promptKey?.startsWith('memory-suggestion:')) return answer(req)
      if (req.meta?.promptKey === 'sum.main') return { summary: 'short' }
      return qualityModel(req)
    },
  })
  await p.services.prompts.addVersion(T, 'sort.main', BASE_PROMPT)
  await p.services.prompts.addVersion(T, 'sum.main', 'Summarise.\nMessage: {{text}}')
  await deploy(p, YAML)
  return p
}

async function run(p: Platform, text: string, workflow = 'triage') {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow, input: { text }, triggerKind: 'api' })
  await p.engine.process(T, runId)
  return runId
}

/** The person at the review box answers, and the run goes on. */
async function decide(p: Platform, runId: string, a: { decision?: string; changes?: Record<string, unknown>; comment?: string } = {}) {
  const open = (await p.services.runs.openReviews(T)).find((r) => r.runId === runId)!
  await p.services.runs.answerReview(T, open.id, { decision: 'approved', by: 'dana', ...a })
  await p.worker.drain()
}

async function corrected(p: Platform, text = 'chargeback dispute', workflow = 'triage', changes: Record<string, unknown> = { label: 'refund' }) {
  const runId = await run(p, text, workflow)
  await decide(p, runId, { changes, comment: 'money is going back' })
  return runId
}

/** Runs one message and gives back the exact prompt the sorting box sent to the model for it. */
async function sentPrompt(p: Platform, text: string) {
  const calls = () => p.fake.calls.filter((c) => c.meta?.promptKey === 'sort.main')
  const before = calls().length
  await run(p, text)
  expect(calls().length).toBe(before + 1)
  return calls().at(-1)!.prompt
}

const suggest = (p: Platform, o: { workflow?: string; nodeId?: string } = {}) =>
  p.quality.learning.suggest(T, { workflow: o.workflow ?? 'triage', nodeId: o.nodeId ?? 'sort', model: 'fake-rules', by: 'dana' })
const asked = (p: Platform) => p.fake.calls.filter((c) => c.meta?.promptKey?.startsWith('memory-suggestion:'))
const memories = (p: Platform) => p.services.memory.list(T)

describe('a correction made in review', () => {
  it('becomes a proposal for the box that produced the field, used only after a person approves it', async () => {
    const p = await platform()
    const runId = await corrected(p)
    const [fb] = await p.services.runs.feedback(T)
    expect(fb.nodeId).toBe('check') // the review box, which has no prompt: a memory there would never be read

    const list = await p.quality.learning.list(T)
    expect(list.unplaced).toBe(0)
    expect(list.boxes).toMatchObject([{ workflow: 'triage', nodeId: 'sort', corrections: 1, fails: 0 }])
    expect(list.boxes[0].evidence).toMatchObject([{ kind: 'correction', id: fb.id, runId, summary: 'label: "other" to "refund" (money is going back)' }])
    expect(asked(p)).toHaveLength(0) // looking costs nothing

    const made = await suggest(p)
    expect(made).toMatchObject({ text: RULE, corrections: 1, fails: 0 })
    const prompt = asked(p)[0].prompt
    for (const part of ['chargeback dispute', '"other"', '"refund"', 'money is going back']) expect(prompt).toContain(part)
    const [m] = await memories(p)
    expect(m).toMatchObject({ id: made.id, status: 'proposed', scope: 'node', scopeRef: 'triage/sort', proposedBy: 'dana', sourceRunId: runId, evidence: [{ kind: 'correction', id: fb.id, runId, box: 'triage/sort' }] })
    expect((await p.root.forTenant(T).query(`select actor from audit_log where action = 'memory.proposed' and target = $1`, [m.id]))[0]?.actor).toBe('dana')

    expect(await sentPrompt(p, 'hello')).not.toContain(RULE)
    await p.services.memory.approve(T, m.id, 'dana')
    expect(await sentPrompt(p, 'hello again')).toContain(RULE)

    // the correction screens know it was turned into a memory, and that the memory is in use
    expect((await p.services.runs.feedback(T))[0].usedLater).toBe(1)
    const past = (await p.services.runs.reviewHistory(T)).find((h) => h.runId === runId)!
    expect(past.reuse).toMatchObject({ memoriesMade: 1, memoriesApproved: 1, memoryUses: 1 })
    await p.close()
  })

  it('is not proposed twice; a rejected rule is never used, frees the correction and is not offered again', async () => {
    const p = await platform()
    await corrected(p)
    const made = await suggest(p)
    expect((await p.quality.learning.list(T)).boxes).toEqual([])
    await expect(suggest(p)).rejects.toThrow(/nothing new to learn/)

    await p.services.memory.setStatus(T, made.id, 'rejected', 'dana')
    expect(await sentPrompt(p, 'hello')).not.toContain(RULE)
    expect((await p.quality.learning.list(T)).boxes).toMatchObject([{ nodeId: 'sort', corrections: 1 }])
    expect((await p.services.runs.reviewHistory(T))[0].reuse.memoriesMade).toBe(0)

    await expect(suggest(p)).rejects.toThrow(/already has or turned down/)
    expect(asked(p).at(-1)!.prompt).toContain(RULE) // the model was told not to repeat it
    expect(await memories(p)).toHaveLength(1)
    await p.close()
  })

  it('stays used after the memory is shared wider', async () => {
    const p = await platform()
    await corrected(p)
    await p.services.memory.widen(T, (await suggest(p)).id, 'global', 'dana')
    expect((await p.quality.learning.list(T)).boxes).toEqual([])
    await p.close()
  })

  it('that a person already wrote up as a memory by hand is not offered again', async () => {
    const p = await platform()
    const runId = await corrected(p)
    await p.services.memory.propose(T, { scope: 'workflow', scopeRef: 'triage', text: 'Written by hand.', sourceRunId: runId })
    expect((await p.quality.learning.list(T)).boxes).toEqual([])
    await p.close()
  })

  it('is split between the boxes that produced its fields, and a field no prompt box produced is not guessed', async () => {
    const p = await platform()
    await deploy(p, TWO_BOXES)
    await corrected(p, 'chargeback one', 'two', { label: 'refund', summary: 'a chargeback' })
    await corrected(p, 'chargeback two', 'two', { ref: 'INV-1' })
    const list = await p.quality.learning.list(T)
    expect(list.unplaced).toBe(1)
    expect(list.boxes.map((b) => [b.nodeId, b.corrections, b.evidence[0].summary])).toEqual([
      ['sort', 1, 'label: "other" to "refund" (money is going back)'],
      ['sum', 1, 'summary: "short" to "a chargeback" (money is going back)'],
    ])
    await suggest(p, { workflow: 'two', nodeId: 'sum' })
    expect(asked(p)[0].prompt).not.toContain('"refund"')
    expect((await p.quality.learning.list(T)).boxes.map((b) => b.nodeId)).toEqual(['sort'])
    await p.close()
  })

  it('says what differs when the change is deep inside a list, so the two sides do not read the same', async () => {
    const p = await platform()
    await corrected(p)
    const long = 'a very long line of an order that goes well past what fits in a short summary'
    const change = (before: unknown, after: unknown) => p.root.forTenant(T).query('update feedback set before = $1::jsonb, after = $2::jsonb', [JSON.stringify({ label: before }), JSON.stringify({ label: after })])
    const summary = async () => (await p.quality.learning.list(T)).boxes[0].evidence[0].summary
    await change([{ note: long, qty: 4 }, { note: long, qty: 15 }], [{ note: long, qty: 4 }, { note: long, qty: 5 }])
    expect(await summary()).toBe('label, entry 2.qty: 15 to 5 (money is going back)')
    await change([{ note: long }, { note: long }], [{ note: long }])
    expect(await summary()).toBe('label: 2 entries, now 1 (money is going back)')
    await p.close()
  })

  it('leaves out corrections that retention has cleared', async () => {
    const p = await platform()
    await corrected(p)
    await p.root.forTenant(T).query('update feedback set before = null, after = null')
    expect(await p.quality.learning.list(T)).toEqual({ boxes: [], unplaced: 0 })
    await p.close()
  })
})

describe('a run marked wrong', () => {
  it('is offered for each prompt box of the run, with the note; a pass or a box without a prompt is not', async () => {
    const p = await platform()
    const bad = await run(p, 'chargeback dispute')
    await decide(p, bad)
    const good = await run(p, 'thanks')
    await decide(p, good)
    await p.quality.judges.setHumanLabel(T, good, 'pass')
    await p.quality.judges.setHumanLabel(T, good, 'fail', { nodeId: 'check' })
    await p.quality.judges.setHumanLabel(T, bad, 'fail', { note: 'should have been sorted as money back' })

    const list = await p.quality.learning.list(T)
    expect(list.unplaced).toBe(1) // the box marked wrong has no prompt to add a memory to
    expect(list.boxes).toMatchObject([{ nodeId: 'sort', corrections: 0, fails: 1, evidence: [{ kind: 'label', id: `label:${bad}:`, runId: bad, summary: 'Run marked wrong: should have been sorted as money back' }] }])

    expect(await suggest(p)).toMatchObject({ corrections: 0, fails: 1 })
    const prompt = asked(p)[0].prompt
    expect(prompt).toContain('should have been sorted as money back')
    expect(prompt).toContain('may belong to another box')
    expect((await memories(p))[0]).toMatchObject({ status: 'proposed', scopeRef: 'triage/sort', sourceRunId: bad })
    expect((await p.quality.learning.list(T)).boxes).toEqual([])
    await p.close()
  })
})

describe('a run marked wrong and a box marked on its own', () => {
  it('lets the mark on the box win: a passed box is not offered, and a failed one is listed once', async () => {
    const p = await platform()
    await deploy(p, TWO_BOXES)
    const runId = await run(p, 'chargeback dispute', 'two')
    await decide(p, runId)
    await p.quality.judges.setHumanLabel(T, runId, 'fail')
    await p.quality.judges.setHumanLabel(T, runId, 'pass', { nodeId: 'sort' })
    await p.quality.judges.setHumanLabel(T, runId, 'fail', { nodeId: 'sum' })
    const list = await p.quality.learning.list(T)
    expect(list.boxes.map((b) => [b.nodeId, b.evidence.map((e) => e.id)])).toEqual([['sum', [`label:${runId}:sum`]]])
    await p.close()
  })

  it('does not count a memory made from the mark as a memory made from the correction on the same run', async () => {
    const p = await platform()
    await deploy(p, TWO_BOXES)
    const runId = await corrected(p, 'chargeback dispute', 'two', { label: 'refund' })
    await p.quality.judges.setHumanLabel(T, runId, 'fail')
    await suggest(p, { workflow: 'two', nodeId: 'sum' })
    expect((await p.services.runs.reviewHistory(T))[0].reuse.memoriesMade).toBe(0)
    await p.close()
  })
})

describe('what the model answers', () => {
  it('is refused, with nothing stored, when it is empty, unreadable, too long or looks like a template', async () => {
    const p = await platform()
    await corrected(p)
    const cases: [unknown, RegExp][] = [
      [{ rule: '  ' }, /found nothing general to learn/],
      [{ error: 'the demo model does not know this prompt' }, /gave no rule: the demo model does not know this prompt/],
      [{ rule: 'x'.repeat(401) }, /too long/],
      [{ rule: 'Always repeat {{text}}.' }, /\{\{/],
    ]
    for (const [out, message] of cases) {
      answer = () => out
      await expect(suggest(p)).rejects.toThrow(message)
    }
    answer = () => {
      throw new Error('no key')
    }
    await expect(suggest(p)).rejects.toThrow(/could not be called: .*no key/)
    expect(await memories(p)).toEqual([])
    answer = () => ({ rule: 'Two\nlines.' })
    expect(await suggest(p)).toMatchObject({ text: 'Two lines.' })
    await p.close()
  })

  it('is asked for once when two people press the button together', async () => {
    const p = await platform()
    await corrected(p)
    const both = await Promise.allSettled([suggest(p), suggest(p)])
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await memories(p)).toHaveLength(1)
    await p.close()
  })
})

describe('the API', () => {
  it('lists what there is to learn from and proposes a memory, for admins only', async () => {
    const p = await platform()
    await corrected(p)
    const app = createApp(p, { apiKey: 'k' })
    const call = async (method: string, path: string, body?: unknown, role = 'owner') => {
      const res = await app.request(path, { method, headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': role, 'x-actor': 'dana', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, body: (await res.json()) as any }
    }
    const listed = await call('GET', '/v1/memory-suggestions')
    expect(listed).toMatchObject({ status: 200, body: { unplaced: 0, boxes: [{ workflow: 'triage', nodeId: 'sort', corrections: 1 }] } })
    const body = { workflow: 'triage', nodeId: 'sort', model: 'fake-rules' }
    expect((await call('POST', '/v1/memory-suggestions', body, 'client-staff')).status).toBe(403)
    expect(await call('POST', '/v1/memory-suggestions', body)).toMatchObject({ status: 201, body: { text: RULE } })
    expect((await call('POST', '/v1/memory-suggestions', body)).status).toBe(400)
    expect((await call('GET', '/v1/memories?status=proposed')).body).toMatchObject([{ proposedBy: 'dana', evidence: [{ kind: 'correction' }] }])
    await p.close()
  })
})
