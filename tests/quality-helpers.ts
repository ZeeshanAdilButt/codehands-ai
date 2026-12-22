import { z } from 'zod'
import type { ModelRequest } from '@ap/ports'
import { defineComponent, library } from '@ap/components'
import type { Platform } from '@ap/control-api'
import { deploy, miniPlatform, T } from './helpers.ts'

/** A small triage workflow: a message is sorted into `refund` or `other` by a (fake) model reading a stored prompt. */
export const msgTrigger = defineComponent({
  kind: 'trigger', name: 'triggers/msg', config: z.object({}),
  input: z.object({ text: z.string() }), output: z.object({ text: z.string() }),
  async run({ input }) {
    return input
  },
})

export const sorter = defineComponent({
  kind: 'agent', name: 'agents/sort', prompts: ['sort.main'],
  config: z.object({ model: z.string().default('fake-sort'), tries: z.number().default(1) }),
  input: z.object({ text: z.string() }), output: z.object({ label: z.string() }),
  async run({ input, config, ctx }) {
    if (/EXPLODE/.test(input.text)) throw new Error(`cannot read message ${input.text.replace(/\D/g, '')}`)
    if (/TIMEOUT/.test(input.text)) throw new Error('upstream timeout after 30 s')
    const p = await ctx.prompt('sort.main', { text: input.text })
    const r = await ctx.model.generate({ model: config.model, prompt: p.text, meta: { promptKey: 'sort.main', nodeId: ctx.nodeId } })
    return { label: String((r.json as any).label) }
  },
})

export const BASE_PROMPT = 'Classify the message as refund or other.\nMessage: {{text}}'
export const IMPROVED_PROMPT = 'Classify the message as refund or other. A chargeback is a refund.\nMessage: {{text}}'

export const TRIAGE_YAML = `
workflow: triage
nodes:
  start: { use: triggers/msg }
  sort: { use: agents/sort, config: { model: fake-sort }, in: { text: $.trigger.text } }
edges:
  - start -> sort
`

/** The fake model for every role in these tests: the sorter, the proposer and the judges. */
export function qualityModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey ?? ''
  if (key === 'sort.main') {
    const [head, text] = [req.prompt.split('Message:')[0], req.prompt.split('Message:')[1] ?? '']
    const refund = /refund/i.test(text) || (/chargeback/i.test(text) && /chargeback is a refund/i.test(head))
    return { label: refund ? 'refund' : 'other' }
  }
  if (key.startsWith('proposal:')) {
    const base = /Current prompt \([^)]*\):\n([\s\S]*?)\n\n(?:Where|No failures)/.exec(req.prompt)?.[1] ?? ''
    if (/return-same/.test(req.prompt)) return { prompt: base }
    return { prompt: base.replace('\nMessage:', ' A chargeback is a refund.\nMessage:'), rationale: 'chargeback messages were sorted as other' }
  }
  if (key.startsWith('judge:')) {
    const text = /"text":\s*"([^"]*)"/.exec(req.prompt)?.[1] ?? ''
    const label = /"label":\s*"([^"]*)"/.exec(req.prompt)?.[1] ?? ''
    if (/JUDGE-V2/.test(req.prompt)) {
      const shouldRefund = /refund|chargeback/i.test(text)
      return { verdict: shouldRefund === (label === 'refund') ? 'pass' : 'fail', reason: 'checked against the words in the message' }
    }
    return { verdict: label === 'refund' ? 'pass' : 'fail', reason: 'sloppy first judge' }
  }
  return {}
}

export async function triagePlatform(o: Parameters<typeof miniPlatform>[1] = {}): Promise<Platform> {
  const review = library.find((c) => c.name === 'reviews/person')!
  const p = await miniPlatform([msgTrigger, sorter, review], { fakeModel: qualityModel, ...o })
  await p.services.prompts.addVersion(T, 'sort.main', BASE_PROMPT)
  await deploy(p, TRIAGE_YAML)
  return p
}

export async function runMsg(p: Platform, text: string, customer?: string) {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'triage', input: { text }, triggerKind: 'api', customer })
  await p.engine.process(T, runId)
  return runId
}

/** A review row that a person has answered (or not), for runs that have no review box. */
export async function review(p: Platform, runId: string, answer: { decision: string; changes?: Record<string, unknown> } | null, o: { askedAt?: Date; node?: string } = {}) {
  await p.root.forTenant(T).query(
    `insert into reviews (id, tenant_id, run_id, node_id, workflow, status, question, answer, asked_at, answered_at) values ($1,$2,$3,$4,'triage',$5,'check',$6::jsonb,$7,$8)`,
    [`rev_${Math.random().toString(36).slice(2)}`, T, runId, o.node ?? 'sort', answer ? 'answered' : 'asked', answer ? JSON.stringify(answer) : null, (o.askedAt ?? new Date()).toISOString(), answer ? new Date().toISOString() : null],
  )
}

/** Six finished runs that people have looked at, plus how a good judge would see them. */
export async function reviewedRuns(p: Platform) {
  const r1 = await runMsg(p, 'refund please', 'acme')
  const r2 = await runMsg(p, 'hello there', 'acme')
  const r3 = await runMsg(p, 'chargeback dispute', 'globex')
  const r4 = await runMsg(p, 'i want a refund now', 'globex')
  const r5 = await runMsg(p, 'thanks', 'acme')
  const r6 = await runMsg(p, 'chargeback again', 'globex')
  await review(p, r1, { decision: 'approved' })
  await review(p, r2, { decision: 'approved' })
  await review(p, r3, { decision: 'rejected' })
  await review(p, r4, { decision: 'approved' })
  await p.quality.judges.setHumanLabel(T, r5, 'pass', { by: 'dana' })
  await review(p, r6, { decision: 'approved', changes: { label: 'refund' } })
  return { r1, r2, r3, r4, r5, r6 }
}
