import { z } from 'zod'
import { modelRequestTarget } from '@ap/core'
import { stableHash } from '@ap/core'
import type { ComponentContext } from '@ap/ports'
import { evalRule, parseRule } from '../decisions/rules.ts'
import { buildPack, estimateTokens, renderEntries } from './context.ts'
import type { LongRunStore } from './store.ts'
import { StepSpec, freshState, type CheckSpec, type Entry, type LongRunConfig, type LongRunInput, type LongRunOutput, type LongRunState } from './types.ts'

/** Thrown inside the runner to end the task for a stated reason. The state is saved, so a later run can continue. */
class Stop extends Error {
  constructor(readonly reason: string, readonly detail: string) {
    super(`${reason}: ${detail}`)
  }
}

const Action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('tool'), tool: z.string(), input: z.any().optional() }),
  z.object({ action: z.literal('delegate'), task: z.string() }),
  z.object({ action: z.literal('finish'), summary: z.string(), facts: z.record(z.string(), z.any()).optional() }),
  z.object({ action: z.literal('blocked'), reason: z.string() }),
])
const SubAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('tool'), tool: z.string(), input: z.any().optional() }),
  z.object({ action: z.literal('finish'), summary: z.string() }),
])
const Plan = z.object({ steps: z.array(z.object({ id: z.string().optional(), title: z.string(), instruction: z.string() })).min(1) })
const Summary = z.object({ summary: z.string() })

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + '...' : s)

/**
 * Runs one long task. It owns no memory: everything it knows is in the store (plan, facts, progress, checkpoints),
 * so a crash, a deploy or a fresh agent can pick the task up at the last checkpoint.
 *
 * The loop: write a plan (or take the given one), then for each step ask the model what to do (call a tool, hand a
 * piece to a sub-agent, finish, or say it is blocked), check the step, save a checkpoint. When the plan is done, check
 * the definition of done. Budgets are checked before every model call.
 */
export class LongRunner {
  private sessionStart = Date.now()
  private secondsAtStart = 0

  constructor(private o: { ctx: ComponentContext; config: LongRunConfig; input: LongRunInput; store: LongRunStore; now?: () => number }) {}

  private get cfg() {
    return this.o.config
  }
  private now() {
    return this.o.now ? this.o.now() : Date.now()
  }

  async go(): Promise<LongRunOutput> {
    const { store, input } = this.o
    let st = (await store.load()) ?? freshState(input)
    this.secondsAtStart = st.usage.seconds
    this.sessionStart = this.now()
    if (st.status === 'done') return this.output(st)
    // a stopped task is continued when it is run again: a person raised the budget, or the cause was fixed
    if (st.status === 'stopped') {
      await this.note(st, 'note', `continuing after: ${st.stop?.reason}: ${st.stop?.detail}`)
      st.stop = undefined
      st.noProgress = 0
      st.repeats = 0
      st.status = st.plan.length ? 'running' : 'planning'
    }
    try {
      if (!st.plan.length) await this.makePlan(st)
      st.status = 'running'
      await this.work(st)
      await this.finish(st)
    } catch (e) {
      if (!(e instanceof Stop)) throw e
      st.status = 'stopped'
      st.stop = { reason: e.reason, detail: e.detail }
      await this.note(st, 'stop', `${e.reason}: ${e.detail}`)
      await this.checkpoint(st)
    }
    return this.output(st)
  }

  // ---- planning ----

  private async makePlan(st: LongRunState) {
    const given = this.cfg.steps
    if (given?.length) {
      st.plan = given.map((s) => ({ ...s, status: 'pending' as const, attempts: 0 }))
    } else {
      const r = await this.call(st, this.cfg.planPrompt, { pack: buildPack(st, { definitionOfDone: this.doneList(), entries: [] }), maxSteps: this.cfg.maxPlanSteps }, Plan)
      st.plan = this.uniqueSteps(r.steps.slice(0, this.cfg.maxPlanSteps), [])
    }
    await this.note(st, 'plan', st.plan.map((s) => `${s.id}: ${s.title}`).join(' | '))
    await this.checkpoint(st)
  }

  private uniqueSteps(raw: { id?: string; title: string; instruction: string }[], existing: { id: string }[]) {
    const used = new Set(existing.map((s) => s.id))
    return raw.map((s, i) => {
      let id = StepSpec.shape.id.safeParse(s.id).success ? (s.id as string) : `s${existing.length + i + 1}`
      while (used.has(id)) id += '_'
      used.add(id)
      return { id, title: s.title, instruction: s.instruction, status: 'pending' as const, attempts: 0 }
    })
  }

  // ---- the steps ----

  private async work(st: LongRunState) {
    for (;;) {
      const step = st.plan.find((s) => s.status === 'pending')
      if (!step) return
      await this.doStep(st, step)
    }
  }

  private async doStep(st: LongRunState, step: LongRunState['plan'][number]) {
    const b = this.cfg.budget
    await this.note(st, 'step', `start: ${step.title}`, step.id)
    const feedback: string[] = []
    let turns = 0
    let pending: string[] = [] // what came back from tools and sub-agents during this try
    for (;;) {
      if (step.attempts >= b.maxTriesPerStep) {
        step.status = 'failed'
        await this.checkpoint(st)
        throw new Stop('step-failed', `step ${step.id} (${step.title}) did not pass its check in ${b.maxTriesPerStep} tries`)
      }
      if (turns >= b.maxTurnsPerStep) {
        step.attempts++
        turns = 0
        feedback.push(`you used ${b.maxTurnsPerStep} turns on this step without finishing it; finish it or say why you are blocked`)
        await this.note(st, 'note', `step ${step.id}: turn limit for one try reached`, step.id)
        this.noProgress(st)
        continue
      }
      turns++
      const pack = await this.packFor(st, step.id, [...feedback, ...pending])
      const raw = await this.call(st, this.cfg.prompt, { pack, tools: this.cfg.tools }, z.any())
      const parsed = Action.safeParse(raw)
      if (!parsed.success) {
        step.attempts++
        feedback.push(`your answer was not one of the allowed actions: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'answer'} ${i.message}`).join('; ')}`)
        this.noProgress(st)
        continue
      }
      const a = parsed.data
      this.repeatCheck(st, a)
      if (a.action === 'blocked') {
        await this.note(st, 'turn', `blocked: ${a.reason}`, step.id)
        throw new Stop('blocked', a.reason)
      }
      if (a.action === 'tool') {
        pending.push(await this.useTool(st, step.id, a.tool, a.input))
        this.noProgress(st)
        continue
      }
      if (a.action === 'delegate') {
        pending.push(await this.delegate(st, step.id, a.task))
        this.noProgress(st)
        continue
      }
      // finish: the model says the step is done. The check decides.
      const newFacts = Object.entries(a.facts ?? {}).filter(([k, v]) => JSON.stringify(st.facts[k]) !== JSON.stringify(v))
      for (const [k, v] of newFacts) st.facts[k] = v
      await this.note(st, 'turn', clip(a.summary, 400), step.id)
      const check = this.cfg.stepChecks[step.id]
      const res = check ? await this.runCheck(st, check) : { ok: true, detail: 'no check for this step' }
      if (check) await this.note(st, 'check', `${check.name}: ${res.ok ? 'passed' : 'failed'} (${res.detail})`, step.id)
      if (res.ok) {
        step.status = 'done'
        step.summary = clip(a.summary, 300)
        st.noProgress = 0
        st.repeats = 0
        await this.checkpoint(st)
        return
      }
      step.attempts++
      pending = []
      feedback.push(`check "${check!.name}" failed: ${res.detail}`)
      if (newFacts.length) st.noProgress = 0
      else this.noProgress(st)
      await this.save(st)
    }
  }

  private noProgress(st: LongRunState) {
    st.noProgress++
    if (st.noProgress >= this.cfg.budget.maxNoProgress) throw new Stop('stuck', `${st.noProgress} model calls in a row finished no step and learned nothing new`)
  }

  private repeatCheck(st: LongRunState, a: unknown) {
    const digest = stableHash(a)
    st.repeats = digest === st.lastDigest ? st.repeats + 1 : 0
    st.lastDigest = digest
    if (st.repeats >= 2) throw new Stop('stuck', 'the agent gave the same answer three times in a row')
  }

  private async useTool(st: LongRunState, stepId: string, tool: string, input: unknown): Promise<string> {
    if (!this.cfg.tools.includes(tool)) {
      const msg = `tool "${tool}" is not allowed here; allowed: ${this.cfg.tools.join(', ') || 'none'}`
      await this.note(st, 'tool', msg, stepId)
      return msg
    }
    let out: string
    try {
      out = clip(JSON.stringify(await this.o.ctx.tools.call(tool, input)), 1000)
    } catch (e) {
      out = `the tool failed: ${(e as Error).message}`
    }
    await this.note(st, 'tool', `${tool} -> ${out}`, stepId)
    return `tool ${tool} answered: ${out}`
  }

  // ---- sub-agents ----

  /** A sub-agent starts with a fresh context (only its task and a one-line goal), works, and hands back one summary. */
  private async delegate(st: LongRunState, stepId: string, task: string): Promise<string> {
    if (st.usage.subagents >= this.cfg.budget.maxSubagents) {
      const msg = `no sub-agents left (limit ${this.cfg.budget.maxSubagents}); do this yourself or finish`
      await this.note(st, 'subagent', msg, stepId)
      return msg
    }
    st.usage.subagents++
    const n = st.usage.subagents
    const transcript: { turn: number; prompt: string; answer: unknown }[] = []
    let seen = ''
    let summary = ''
    for (let t = 1; t <= 4; t++) {
      const prompt = { task, goal: clip(st.goal, 200), tools: this.cfg.tools, seen: seen || '(nothing yet)' }
      const raw = await this.call(st, this.cfg.subagentPrompt, prompt, z.any())
      transcript.push({ turn: t, prompt: JSON.stringify(prompt), answer: raw })
      const a = SubAction.safeParse(raw)
      if (!a.success) {
        seen += `\nyour answer was not an allowed action; give {"action":"finish","summary":...}`
        continue
      }
      if (a.data.action === 'finish') {
        summary = a.data.summary
        break
      }
      if (!this.cfg.tools.includes(a.data.tool)) {
        seen += `\ntool "${a.data.tool}" is not allowed`
        continue
      }
      try {
        seen += `\n${a.data.tool} -> ${clip(JSON.stringify(await this.o.ctx.tools.call(a.data.tool, a.data.input)), 1000)}`
      } catch (e) {
        seen += `\n${a.data.tool} failed: ${(e as Error).message}`
      }
    }
    if (!summary) summary = `(the sub-agent did not finish; it saw: ${clip(seen.trim(), 200)})`
    await this.o.store.writeSubagent(n, { task, transcript, summary })
    const kept = clip(summary, this.cfg.subagentSummaryChars)
    await this.note(st, 'subagent', `#${n} "${clip(task, 100)}" returned: ${kept}`, stepId)
    return `sub-agent #${n} returned: ${kept}`
  }

  // ---- context ----

  private definition(): string[] {
    return this.cfg.done.map((d) => (d.kind === 'approval' ? `${d.name} (a person approves)` : d.name))
  }
  private doneList() {
    return this.definition()
  }

  /** Builds the pack for a model call, summarising old progress first when it has grown past the limit. */
  private async packFor(st: LongRunState, currentId: string, feedback: string[]): Promise<string> {
    const c = this.cfg.context
    const build = (entries: Entry[]) => buildPack(st, { currentId, definitionOfDone: this.doneList(), entries, feedback })
    let entries = await this.o.store.entries()
    let pack = build(entries)
    if (estimateTokens(pack) > c.maxTokens) {
      const open = entries.filter((e) => e.n > st.compacted.upTo)
      const older = open.slice(0, Math.max(0, open.length - c.keepRecent))
      if (older.length) {
        const prev = st.compacted.text
        let text: string
        try {
          const r = await this.call(st, this.cfg.compactPrompt, { previous: prev || '(none)', entries: renderEntries(older), limit: c.summaryChars }, Summary)
          text = r.summary
        } catch (e) {
          if (e instanceof Stop) throw e
          text = `${prev}\n${renderEntries(older)}`.trim()
        }
        st.compacted = { upTo: older[older.length - 1].n, text: clip(text, c.summaryChars) }
        st.usage.compactions++
        await this.note(st, 'compact', `summarised progress up to #${st.compacted.upTo}`)
        await this.save(st)
        entries = await this.o.store.entries()
        pack = build(entries)
      }
    }
    return pack
  }

  // ---- budget and one model call ----

  private seconds(st: LongRunState) {
    return this.secondsAtStart + (this.now() - this.sessionStart) / 1000
  }

  private checkBudget(st: LongRunState) {
    const b = this.cfg.budget
    const u = st.usage
    u.seconds = this.seconds(st)
    if (u.turns >= b.maxTurns) throw new Stop('budget:turns', `${u.turns} model calls used, the limit is ${b.maxTurns}`)
    if (b.maxCostUsd !== undefined && u.costUsd >= b.maxCostUsd) throw new Stop('budget:cost', `${u.costUsd.toFixed(4)} USD spent, the limit is ${b.maxCostUsd}`)
    if (b.maxTokens !== undefined && u.tokens >= b.maxTokens) throw new Stop('budget:tokens', `${u.tokens} tokens used, the limit is ${b.maxTokens}`)
    if (b.maxSeconds !== undefined && u.seconds >= b.maxSeconds) throw new Stop('budget:seconds', `${Math.round(u.seconds)} seconds worked, the limit is ${b.maxSeconds}`)
  }

  private modelForPrompt(promptKey: string) {
    const m = this.cfg.models
    if (!m) return this.cfg.model
    if (promptKey === this.cfg.planPrompt && m.plan) return m.plan
    if (promptKey === this.cfg.subagentPrompt && m.subagent) return m.subagent
    if (promptKey === this.cfg.compactPrompt && m.compact) return m.compact
    if (promptKey === this.cfg.replanPrompt && m.replan) return m.replan
    if (promptKey === this.cfg.prompt && m.step) return m.step
    return this.cfg.model
  }

  /** One model call: budget check first, usage counted after, state saved so a crash loses nothing. */
  private async call<T>(st: LongRunState, promptKey: string, vars: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    this.checkBudget(st)
    const p = await this.o.ctx.prompt(promptKey, vars)
    const spec = this.modelForPrompt(promptKey)
    const res = await this.o.ctx.model.generate({ ...modelRequestTarget(spec), prompt: p.text, meta: { promptKey } })
    st.usage.turns++
    st.usage.tokens += res.tokensIn + res.tokensOut
    st.usage.costUsd += res.costUsd
    st.usage.seconds = this.seconds(st)
    await this.save(st)
    const j = schema.safeParse(res.json)
    if (!j.success) {
      throw new Error(`the answer to "${promptKey}" was not valid: ${j.error.issues.map((i) => `${i.path.join('.') || 'answer'} ${i.message}`).join('; ')}`)
    }
    return j.data
  }

  // ---- checks, finishing ----

  private async runCheck(st: LongRunState, c: CheckSpec): Promise<{ ok: boolean; detail: string }> {
    const ctx = this.o.ctx
    if (c.kind === 'approval') {
      await this.save(st)
      const a = await ctx.askHuman({ question: c.question ?? c.name, data: { goal: st.goal, steps: st.plan.map((s) => ({ id: s.id, title: s.title, status: s.status, summary: s.summary })), facts: st.facts }, options: ['approved', 'rejected'] })
      return { ok: a.decision === 'approved', detail: a.decision === 'approved' ? `approved${a.by ? ` by ${a.by}` : ''}` : `rejected${a.comment ? `: ${a.comment}` : ''}` }
    }
    let root: unknown
    if (c.kind === 'state') root = { data: { state: { facts: st.facts, steps: Object.fromEntries(st.plan.map((s) => [s.id, s.status])) } } }
    else {
      try {
        root = { data: { result: await ctx.tools.call(c.tool!, c.input ?? {}) } }
      } catch (e) {
        return { ok: false, detail: `the check could not run: ${(e as Error).message}` }
      }
    }
    if (!c.rule) return { ok: true, detail: 'ran' }
    const rule = parseRule(c.rule.replace(/^(result|state)\./, 'data.$1.'))!
    const r = evalRule(rule, root)
    return { ok: r.ok, detail: `${c.rule}${r.ok ? '' : ` was ${JSON.stringify(r.actual)}`}` }
  }

  private async finish(st: LongRunState) {
    for (;;) {
      const results: LongRunState['doneChecks'] = []
      for (const d of this.cfg.done) {
        const r = await this.runCheck(st, d)
        results.push({ name: d.name, ok: r.ok, detail: r.detail })
      }
      st.doneChecks = results
      await this.note(st, 'check', `definition of done: ${results.filter((r) => r.ok).length} of ${results.length} pass`)
      if (results.every((r) => r.ok)) {
        st.status = 'done'
        await this.note(st, 'done', 'all steps done and the definition of done passes')
        await this.checkpoint(st)
        return
      }
      if (st.usage.replans >= this.cfg.budget.maxReplans) {
        throw new Stop('not-done', `the plan is finished but these still fail: ${results.filter((r) => !r.ok).map((r) => `${r.name} (${r.detail})`).join('; ')}`)
      }
      st.usage.replans++
      const failing = results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`)
      const r = await this.call(st, this.cfg.replanPrompt, { pack: buildPack(st, { definitionOfDone: this.doneList(), entries: await this.o.store.entries(), feedback: failing }), failing, maxSteps: this.cfg.maxPlanSteps }, Plan)
      const added = this.uniqueSteps(r.steps.slice(0, this.cfg.maxPlanSteps), st.plan)
      st.plan.push(...added)
      await this.note(st, 'replan', `added ${added.map((s) => s.id).join(', ')} because: ${failing.join('; ')}`)
      await this.checkpoint(st)
      await this.work(st)
    }
  }

  // ---- saving and output ----

  private async note(st: LongRunState, kind: Entry['kind'], text: string, stepId?: string) {
    await this.o.store.append({ n: st.nextEntry++, ts: new Date(this.now()).toISOString(), kind, stepId, text })
  }
  private async save(st: LongRunState) {
    st.usage.seconds = this.seconds(st)
    await this.o.store.save(st, { checkpoint: false })
  }
  private async checkpoint(st: LongRunState) {
    st.usage.seconds = this.seconds(st)
    await this.note(st, 'checkpoint', `checkpoint ${st.checkpoint + 1}: ${st.plan.filter((s) => s.status === 'done').length} of ${st.plan.length} steps done`)
    await this.o.store.save(st, { checkpoint: true })
  }

  private output(st: LongRunState): LongRunOutput {
    const done = st.plan.filter((s) => s.status === 'done').length
    return {
      status: st.status === 'done' ? 'done' : 'stopped',
      reason: st.stop?.reason,
      detail: st.stop?.detail,
      summary: `${done} of ${st.plan.length} steps done${st.status === 'done' ? '' : `, stopped: ${st.stop?.reason ?? 'not finished'}`}`,
      steps: st.plan.map((s) => ({ id: s.id, title: s.title, status: s.status, summary: s.summary })),
      facts: st.facts,
      doneChecks: st.doneChecks,
      usage: st.usage,
      statePath: this.o.store.path,
    }
  }
}
