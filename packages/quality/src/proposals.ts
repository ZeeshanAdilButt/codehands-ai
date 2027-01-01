import { workingValue } from '@ap/ports'
import { NotFoundError, newId } from '@ap/core'
import type { Clock, DatabaseRoot, Model, Replayer } from '@ap/ports'
import { scoreRun, testRules, type BoxJudge, type DeploymentService, type FieldRule, type PromptService } from '@ap/services'
import type { JudgeService } from './judges.ts'
import { joinOrders, summarizePairs, type PairSummary } from './pairwise.ts'
import { QualityError, iso, parseModelJson, pickPath } from './util.ts'

/** The new texts of a box beside the old ones, for a field that a judge with questions scores. */
export interface TextComparison extends PairSummary {
  path: string
  judgeId: string
  /** Cases where the two texts could not be compared, such as a replay that did not finish. */
  notCompared: number
}

export interface CaseDelta {
  caseId: string
  name: string
  baseline: number
  candidate: number
  diff: number
}

export interface PromptProposal {
  id: string
  workflow: string
  promptKey: string
  bundleId: string | null
  status: 'pending' | 'approved' | 'rejected'
  baseText: string
  candidateText: string
  rationale: string | null
  cases: number
  baselineScore: number | null
  candidateScore: number | null
  scoreDiff: number | null
  details: CaseDelta[]
  /** Old against new text, asked in both orders. Empty when no judge with questions is among the scoring rules. */
  comparison: TextComparison[]
  createdVersion: number | null
  createdBy: string | null
  decidedBy: string | null
  createdAt: string
  decidedAt: string | null
}

export const PROPOSAL_LABEL = 'proposed'

const placeholders = (t: string) => new Set([...t.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)].map((m) => m[1]))

const SYSTEM =
  'You improve one prompt of an automated workflow. You get the current prompt, examples where the workflow went wrong, and what a person expected. ' +
  'Keep every {{placeholder}} of the current prompt exactly as written. Change only what the failures show. ' +
  'Answer with JSON: {"prompt": "the full new prompt", "rationale": "what you changed and why, in two sentences"}.'

/**
 * Prompt improvement proposals. From a workflow's test set and its recent failures the model (through the gateway)
 * proposes a better version of one prompt. The proposal is scored by replay: every test case is replayed on the live
 * bundle with the current prompt and again with the new text, and the score difference is stored with it.
 * A person approves or rejects. Approval adds a new prompt version under the label `proposed`; it never moves
 * draft, staging or live. Going live stays a separate step (and a separate bundle and score gate).
 */
export class ProposalService {
  constructor(
    private root: DatabaseRoot,
    private model: Model,
    private replayer: Replayer,
    private prompts: PromptService,
    private deployments: DeploymentService,
    private clock: Clock = { now: () => new Date() },
    private judge?: BoxJudge,
    private executionKey?: Buffer,
    private texts?: Pick<JudgeService, 'list' | 'compare'>,
  ) {}

  /** A better score says that more texts passed; this says whether the new ones read better, and whether they only got longer. */
  private async compareTexts(tenantId: string, workflow: string, rules: FieldRule[], cases: { id: string }[], before: Map<string, { runId?: string }>, after: Map<string, { runId?: string }>): Promise<TextComparison[]> {
    if (!this.texts) return []
    const withQuestions = new Set((await this.texts.list(tenantId, workflow)).filter((j) => j.kind === 'checklist').map((j) => j.id))
    const out: TextComparison[] = []
    for (const r of rules) {
      if (r.type !== 'judge' || !withQuestions.has(r.judgeId)) continue
      const pairs = []
      for (const c of cases) {
        const [a, b] = [before.get(c.id)?.runId, after.get(c.id)?.runId]
        const got = a && b ? await this.texts.compare(tenantId, r.judgeId, a, b).catch(() => undefined) : undefined
        // two answers with the same place: the order decided. Equal texts are not asked about and have no answers
        const order = got?.answers.length === 2 && joinOrders(got.answers[0]!.better, got.answers[1]!.better).order
        if (got) pairs.push({ result: got.result === 'tie' ? 'tie' as const : got.result === 'b' ? 'better' as const : 'worse' as const, oldLength: got.lengthA, newLength: got.lengthB, order })
      }
      out.push({ path: r.path, judgeId: r.judgeId, ...summarizePairs(pairs), notCompared: cases.length - pairs.length })
    }
    return out
  }

  /** What went wrong lately: test cases that miss on the baseline replay, and failed live runs. */
  private async evidence(tenantId: string, workflow: string, misses: { name: string; input: unknown; expected: unknown; score: number; misses: string[] }[], max: number) {
    const failed = await this.root.forTenant(tenantId).query(`select input, error from runs where workflow = $1 and mode = 'live' and status = 'failed' order by created_at desc limit $2`, [workflow, max])
    const out: string[] = []
    for (const m of misses) out.push(`Test case "${m.name}" scored ${m.score.toFixed(2)}. Input: ${JSON.stringify(m.input).slice(0, 600)}. Expected: ${JSON.stringify(m.expected).slice(0, 600)}. Wrong fields: ${JSON.stringify(m.misses).slice(0, 300)}`)
    for (const f of failed) out.push(`A live run failed with "${String(f.error).slice(0, 200)}". Input: ${JSON.stringify(f.input).slice(0, 400)}`)
    return out.slice(0, max)
  }

  /** Replays the test set on a bundle, with one prompt's text replaced when `candidate` is given. */
  private async scoreSet(tenantId: string, cases: any[], rules: FieldRule[], bundleId: string, key: string, candidate: string | undefined, pick?: string) {
    const db = this.root.forTenant(tenantId)
    const scores = new Map<string, { score: number; misses: string[]; runId?: string }>()
    for (const c of cases) {
      let r: { score: number; misses: string[]; runId?: string } = { score: 0, misses: ['replay did not finish'] }
      try {
        const rep = await this.replayer.replay({ tenantId, sourceRunId: c.source_run_id, bundleId, useBundlePrompts: true, promptTexts: candidate === undefined ? undefined : { [key]: candidate }, allowLiveModel: true })
        if (rep.status === 'finished') {
          const [row] = await db.query('select output, private_output from runs where id = $1', [rep.runId])
          const out = workingValue([tenantId, rep.runId, 'output'], row.output, row.private_output, this.executionKey)
          const expected = workingValue([tenantId, c.id, 'expected'], c.expected, c.private_expected, this.executionKey)
          const s = await scoreRun({ tenantId, runId: rep.runId, expected, actual: pickPath(out, pick), rules, judge: this.judge })
          r = { score: s.score, misses: s.misses, runId: rep.runId }
        } else r.misses = [`replay ended as ${rep.status}`]
      } catch (e) {
        r.misses = [String((e as Error).message)]
      }
      scores.set(c.id, r)
    }
    return scores
  }

  async propose(tenantId: string, o: { workflow: string; key: string; model: string; bundleId?: string; maxFailures?: number; pick?: string; by?: string }): Promise<PromptProposal> {
    const db = this.root.forTenant(tenantId)
    const bundleId = o.bundleId ?? (await this.deployments.labels(tenantId, o.workflow)).live?.bundleId
    if (!bundleId) throw new QualityError(400, `workflow ${o.workflow} has no live bundle to score against; pass bundleId`)
    const cases = await db.query(`select id, name, source_run_id, input, expected, private_expected from test_cases c where workflow = $1 and source_run_id is not null
       and not exists (select 1 from runs r where r.id = c.source_run_id and r.meta->>'purged' = 'true') order by created_at`, [o.workflow])
    if (!cases.length) throw new QualityError(400, `workflow ${o.workflow} has no test cases with a recorded run; mark some runs as correct first`)
    const versions = await this.prompts.versions(tenantId, o.key)
    if (!versions.length) throw new NotFoundError(`prompt ${o.key} not found`)
    const bundle = await this.deployments.get(tenantId, bundleId)
    const pinned = bundle?.tuning.prompts[o.key]
    const base = versions.find((v) => v.id === pinned) ?? versions.find((v) => v.labels.includes('live')) ?? versions[0]

    const rules = await testRules(db, o.workflow)
    const before = await this.scoreSet(tenantId, cases, rules, bundleId, o.key, undefined, o.pick)
    const missing = cases.filter((c) => (before.get(c.id)?.score ?? 0) < 1).map((c) => ({ name: c.name, input: c.input, expected: c.expected, score: before.get(c.id)!.score, misses: before.get(c.id)!.misses }))
    const ev = await this.evidence(tenantId, o.workflow, missing, o.maxFailures ?? 8)
    const res = await this.model.generate({
      model: o.model, system: SYSTEM, temperature: 0.2,
      prompt: [`Current prompt (${o.key}):`, base.text, '', ev.length ? 'Where it went wrong:' : 'No failures are recorded; only tighten the wording if you can see a clear gain.', ...ev.map((x, i) => `${i + 1}. ${x}`)].join('\n'),
      schema: { type: 'object', properties: { prompt: { type: 'string' }, rationale: { type: 'string' } }, required: ['prompt'] },
      meta: { promptKey: `proposal:${o.key}`, tenantId },
    })
    const parsed = parseModelJson(res)
    const candidate = typeof parsed?.prompt === 'string' ? parsed.prompt.trim() : ''
    if (!candidate) throw new QualityError(400, 'the model did not return a new prompt')
    if (candidate === base.text.trim()) throw new QualityError(400, 'the model returned the same prompt; nothing to propose')
    const dropped = [...placeholders(base.text)].filter((p) => !placeholders(candidate).has(p))
    if (dropped.length) throw new QualityError(400, `the proposed prompt drops placeholders the box fills in: ${dropped.map((d) => `{{${d}}}`).join(', ')}`)

    const after = await this.scoreSet(tenantId, cases, rules, bundleId, o.key, candidate, o.pick)
    const details: CaseDelta[] = cases.map((c) => ({ caseId: c.id, name: c.name, baseline: before.get(c.id)?.score ?? 0, candidate: after.get(c.id)?.score ?? 0, diff: (after.get(c.id)?.score ?? 0) - (before.get(c.id)?.score ?? 0) }))
    const comparison = await this.compareTexts(tenantId, o.workflow, rules, cases as { id: string }[], before, after)
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
    const baselineScore = mean(details.map((d) => d.baseline))
    const candidateScore = mean(details.map((d) => d.candidate))
    const id = newId('pp')
    await db.query(
      `insert into prompt_proposals (tenant_id, id, workflow, prompt_key, bundle_id, base_version_id, base_text, candidate_text, rationale, cases, baseline_score, candidate_score, score_diff, details, created_by, created_at, comparison)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17::jsonb)`,
      [tenantId, id, o.workflow, o.key, bundleId, base.id, base.text, candidate, typeof parsed?.rationale === 'string' ? parsed.rationale : null, cases.length, baselineScore, candidateScore, candidateScore - baselineScore, JSON.stringify(details), o.by ?? null, this.clock.now().toISOString(), JSON.stringify(comparison)],
    )
    return (await this.get(tenantId, id))!
  }

  private toProposal(r: any): PromptProposal {
    return {
      id: r.id, workflow: r.workflow, promptKey: r.prompt_key, bundleId: r.bundle_id, status: r.status, baseText: r.base_text, candidateText: r.candidate_text, rationale: r.rationale,
      cases: r.cases, baselineScore: r.baseline_score, candidateScore: r.candidate_score, scoreDiff: r.score_diff, details: r.details, comparison: r.comparison ?? [], createdVersion: r.created_version,
      createdBy: r.created_by, decidedBy: r.decided_by, createdAt: iso(r.created_at)!, decidedAt: iso(r.decided_at),
    }
  }

  async get(tenantId: string, id: string): Promise<PromptProposal | undefined> {
    const r = (await this.root.forTenant(tenantId).query('select * from prompt_proposals where id = $1', [id]))[0]
    return r && this.toProposal(r)
  }

  async list(tenantId: string, f: { workflow?: string; status?: string } = {}): Promise<PromptProposal[]> {
    const rows = await this.root.forTenant(tenantId).query('select * from prompt_proposals where ($1::text is null or workflow = $1) and ($2::text is null or status = $2) order by created_at desc', [f.workflow ?? null, f.status ?? null])
    return rows.map((r) => this.toProposal(r))
  }

  /** Creates a new prompt version under the label `proposed`. No other label moves. */
  async approve(tenantId: string, id: string, by: string, note?: string): Promise<{ version: number; versionId: string; label: string }> {
    const p = await this.get(tenantId, id)
    if (!p) throw new NotFoundError(`proposal ${id} not found`)
    if (p.status !== 'pending') throw new QualityError(409, `proposal ${id} was already decided (${p.status})`)
    const v = await this.prompts.addVersion(tenantId, p.promptKey, p.candidateText, { by, label: PROPOSAL_LABEL, note: note ?? `from proposal ${id}: ${p.rationale ?? 'no rationale'}`.slice(0, 300) })
    await this.root.forTenant(tenantId).query(`update prompt_proposals set status = 'approved', decided_by = $2, decided_at = $3, created_version = $4 where id = $1`, [id, by, this.clock.now().toISOString(), v.version])
    return { version: v.version, versionId: v.id, label: PROPOSAL_LABEL }
  }

  async reject(tenantId: string, id: string, by: string): Promise<void> {
    const p = await this.get(tenantId, id)
    if (!p) throw new NotFoundError(`proposal ${id} not found`)
    if (p.status !== 'pending') throw new QualityError(409, `proposal ${id} was already decided (${p.status})`)
    await this.root.forTenant(tenantId).query(`update prompt_proposals set status = 'rejected', decided_by = $2, decided_at = $3 where id = $1`, [id, by, this.clock.now().toISOString()])
  }
}
