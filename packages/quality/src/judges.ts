import { NotFoundError, newId, renderTemplate } from '@ap/core'
import type { Clock, DatabaseRoot, Model } from '@ap/ports'
import { QualityError, iso, parseModelJson } from './util.ts'

export type Verdict = 'pass' | 'fail'

export interface Confusion {
  /** Rows are what the person said, columns what the judge said. */
  pass_pass: number
  pass_fail: number
  fail_pass: number
  fail_fail: number
}

export interface Calibration {
  id: string
  judgeId: string
  version: number
  samples: number
  agreement: number | null
  kappa: number | null
  confusion: Confusion
  warning: boolean
  disagreements: { runId: string; human: Verdict; judge: Verdict; reason: string | null }[]
  createdAt: string
}

const APPROVED = new Set(['approved', 'approve', 'accepted', 'accept', 'ok', 'yes', 'pass'])

/** What a review answer says about the run: no change and an approving decision is a pass, anything else a fail. */
export function labelFromReview(answer: { decision?: string; changes?: Record<string, unknown> } | null): Verdict | undefined {
  if (!answer || typeof answer.decision !== 'string') return undefined
  const changed = answer.changes && Object.keys(answer.changes).length > 0
  return APPROVED.has(answer.decision.toLowerCase()) && !changed ? 'pass' : 'fail'
}

export function confusionStats(c: Confusion): { samples: number; agreement: number | null; kappa: number | null } {
  const n = c.pass_pass + c.pass_fail + c.fail_pass + c.fail_fail
  if (!n) return { samples: 0, agreement: null, kappa: null }
  const agreement = (c.pass_pass + c.fail_fail) / n
  const humanPass = (c.pass_pass + c.pass_fail) / n
  const judgePass = (c.pass_pass + c.fail_pass) / n
  const chance = humanPass * judgePass + (1 - humanPass) * (1 - judgePass)
  const kappa = chance === 1 ? 1 : (agreement - chance) / (1 - chance)
  return { samples: n, agreement, kappa }
}

export const DEFAULT_JUDGE_SYSTEM =
  'You are a strict reviewer of one step of an automated workflow. Decide whether the step output is correct for its input. ' +
  'Answer with JSON: {"verdict": "pass" or "fail", "reason": "one short sentence"}.'

/**
 * AI judges: a model-graded check on one box. Each judge has its own versioned prompt (a new text is a new
 * version, old verdicts stay tied to the version that gave them). A judge is only trusted as far as it agrees with
 * people, so `calibrate` compares its verdicts to reviewed runs (a review answer or a hand label), stores the
 * agreement rate and confusion table, and raises a warning when agreement falls below the judge's minimum.
 * The model is the gateway port; tests use the fake provider.
 */
export class JudgeService {
  constructor(private root: DatabaseRoot, private model: Model, private clock: Clock = { now: () => new Date() }) {}

  async create(tenantId: string, j: { workflow: string; nodeId: string; name: string; model: string; prompt: string; minAgreement?: number; minSamples?: number; by?: string }): Promise<string> {
    if (!/\{\{\s*(output|input)/.test(j.prompt)) throw new QualityError(400, 'the judge prompt must show the judge the box output ({{output}}) and usually the input ({{input}})')
    const id = newId('judge')
    const db = this.root.forTenant(tenantId)
    await db.transaction(async (tx) => {
      await tx.query('insert into judges (tenant_id, id, workflow, node_id, name, model, min_agreement, min_samples, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [tenantId, id, j.workflow, j.nodeId, j.name, j.model, j.minAgreement ?? 0.8, j.minSamples ?? 5, j.by ?? null])
      await tx.query('insert into judge_versions (tenant_id, judge_id, version, prompt, created_by) values ($1,$2,1,$3,$4)', [tenantId, id, j.prompt, j.by ?? null])
    })
    return id
  }

  /** A changed prompt is a new version. Calibration of the earlier version is kept as history. */
  async addVersion(tenantId: string, judgeId: string, prompt: string, by?: string): Promise<number> {
    const db = this.root.forTenant(tenantId)
    return db.transaction(async (tx) => {
      const j = (await tx.query('select current_version from judges where id = $1', [judgeId]))[0]
      if (!j) throw new NotFoundError(`judge ${judgeId} not found`)
      const v = (await tx.query('select coalesce(max(version),0)::int + 1 as v from judge_versions where judge_id = $1', [judgeId]))[0].v as number
      await tx.query('insert into judge_versions (tenant_id, judge_id, version, prompt, created_by) values ($1,$2,$3,$4,$5)', [tenantId, judgeId, v, prompt, by ?? null])
      await tx.query('update judges set current_version = $2 where id = $1', [judgeId, v])
      return v
    })
  }

  async list(tenantId: string, workflow?: string) {
    const rows = await this.root.forTenant(tenantId).query('select * from judges where ($1::text is null or workflow = $1) order by created_at', [workflow ?? null])
    return Promise.all(rows.map(async (r) => ({ ...this.toJudge(r), latest: await this.latestCalibration(tenantId, r.id) })))
  }

  async get(tenantId: string, judgeId: string) {
    const db = this.root.forTenant(tenantId)
    const r = (await db.query('select * from judges where id = $1', [judgeId]))[0]
    if (!r) throw new NotFoundError(`judge ${judgeId} not found`)
    const versions = await db.query('select version, prompt, created_by, created_at from judge_versions where judge_id = $1 order by version desc', [judgeId])
    return {
      ...this.toJudge(r),
      versions: versions.map((v) => ({ version: v.version as number, prompt: v.prompt as string, createdBy: v.created_by as string | null, createdAt: iso(v.created_at)! })),
      latest: await this.latestCalibration(tenantId, judgeId),
    }
  }

  private toJudge(r: any) {
    return { id: r.id as string, workflow: r.workflow as string, nodeId: r.node_id as string, name: r.name as string, model: r.model as string, minAgreement: r.min_agreement as number, minSamples: r.min_samples as number, currentVersion: r.current_version as number, active: r.active as boolean }
  }

  /** Hand label for a run, or for one box of a run. Beats the label derived from a review answer. */
  async setHumanLabel(tenantId: string, runId: string, label: Verdict, o: { nodeId?: string; by?: string; note?: string } = {}): Promise<void> {
    if (label !== 'pass' && label !== 'fail') throw new QualityError(400, 'label must be pass or fail')
    const db = this.root.forTenant(tenantId)
    if (!(await db.query('select 1 from runs where id = $1', [runId])).length) throw new NotFoundError(`run ${runId} not found`)
    await db.query(
      `insert into human_labels (tenant_id, run_id, node_id, label, by, note) values ($1,$2,$3,$4,$5,$6)
       on conflict (tenant_id, run_id, node_id) do update set label = excluded.label, by = excluded.by, note = excluded.note, created_at = now()`,
      [tenantId, runId, o.nodeId ?? '', label, o.by ?? null, o.note ?? null],
    )
  }

  /** The saved hand label for a whole run. All three fields are null when nobody has rated it yet. */
  async getHumanLabel(tenantId: string, runId: string): Promise<{ label: Verdict | null; note: string | null; savedAt: string | null }> {
    const db = this.root.forTenant(tenantId)
    if (!(await db.query('select 1 from runs where id = $1', [runId])).length) throw new NotFoundError(`run ${runId} not found`)
    const row = (await db.query(`select label, note, created_at from human_labels where run_id = $1 and node_id = ''`, [runId]))[0]
    return { label: row?.label ?? null, note: row?.note ?? null, savedAt: row?.created_at ? new Date(row.created_at).toISOString() : null }
  }

  /** Run one judge version on one run. The verdict is stored once per judge version and run. */
  async grade(tenantId: string, judgeId: string, runId: string, o: { version?: number; force?: boolean } = {}): Promise<{ verdict: Verdict; reason: string | null; cached: boolean; version: number }> {
    const db = this.root.forTenant(tenantId)
    const judge = (await db.query('select * from judges where id = $1', [judgeId]))[0]
    if (!judge) throw new NotFoundError(`judge ${judgeId} not found`)
    const version = o.version ?? judge.current_version
    if (!o.force) {
      const old = (await db.query('select verdict, reason from judge_verdicts where judge_id = $1 and version = $2 and run_id = $3', [judgeId, version, runId]))[0]
      if (old) return { verdict: old.verdict, reason: old.reason, cached: true, version }
    }
    const pv = (await db.query('select prompt from judge_versions where judge_id = $1 and version = $2', [judgeId, version]))[0]
    if (!pv) throw new QualityError(400, `judge ${judgeId} has no version ${version}`)
    const node = (await db.query(`select input, output from node_runs where run_id = $1 and node_id = $2 and status = 'ok' order by visit desc limit 1`, [runId, judge.node_id]))[0]
    if (!node) throw new QualityError(400, `run ${runId} has no finished box "${judge.node_id}" to judge`)
    const prompt = renderTemplate(pv.prompt, { input: JSON.stringify(node.input ?? null, null, 2), output: JSON.stringify(node.output ?? null, null, 2), workflow: judge.workflow, box: judge.node_id })
    const res = await this.model.generate({
      model: judge.model, system: DEFAULT_JUDGE_SYSTEM, prompt,
      schema: { type: 'object', properties: { verdict: { enum: ['pass', 'fail'] }, reason: { type: 'string' } }, required: ['verdict'] },
      temperature: 0, meta: { promptKey: `judge:${judgeId}`, nodeId: judge.node_id, tenantId },
    })
    const parsed = parseModelJson(res)
    const raw = String(parsed?.verdict ?? res.text).toLowerCase()
    const verdict: Verdict = /\bfail\b/.test(raw) ? 'fail' : /\bpass\b/.test(raw) ? 'pass' : (() => { throw new QualityError(400, `judge ${judgeId} gave no pass or fail: ${res.text.slice(0, 80)}`) })()
    const reason = typeof parsed?.reason === 'string' ? parsed.reason : null
    await db.query(
      `insert into judge_verdicts (tenant_id, judge_id, version, run_id, verdict, reason, cost_usd) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (tenant_id, judge_id, version, run_id) do update set verdict = excluded.verdict, reason = excluded.reason, cost_usd = excluded.cost_usd, created_at = now()`,
      [tenantId, judgeId, version, runId, verdict, reason, res.costUsd ?? 0],
    )
    return { verdict, reason, cached: false, version }
  }

  /** Runs of the judge's workflow that a person has judged, newest first: hand labels, else review answers. */
  async labelledRuns(tenantId: string, judge: Record<string, any>, limit = 200): Promise<{ runId: string; label: Verdict; source: 'hand' | 'review' }[]> {
    const db = this.root.forTenant(tenantId)
    const nodeId = judge.nodeId ?? judge.node_id!
    const runs = await db.query(
      `select r.id from runs r where r.workflow = $1 and r.mode = 'live' and r.status = 'finished'
         and exists (select 1 from node_runs n where n.run_id = r.id and n.node_id = $2 and n.status = 'ok')
       order by r.created_at desc limit $3`,
      [judge.workflow, nodeId, limit],
    )
    const out: { runId: string; label: Verdict; source: 'hand' | 'review' }[] = []
    for (const r of runs) {
      const hand = await db.query(`select node_id, label from human_labels where run_id = $1 and node_id in ('', $2)`, [r.id, nodeId])
      const pick = hand.find((h) => h.node_id === nodeId) ?? hand.find((h) => h.node_id === '')
      if (pick) {
        out.push({ runId: r.id, label: pick.label, source: 'hand' })
        continue
      }
      const reviews = await db.query(`select answer from reviews where run_id = $1 and status = 'answered' order by answered_at`, [r.id])
      const labels = reviews.map((v) => labelFromReview(v.answer)).filter((x): x is Verdict => !!x)
      if (labels.length) out.push({ runId: r.id, label: labels.includes('fail') ? 'fail' : 'pass', source: 'review' })
    }
    return out
  }

  /** Grade every labelled run and compare with the people. Stores the result; a warning needs enough samples. */
  async calibrate(tenantId: string, judgeId: string, o: { version?: number; limit?: number } = {}): Promise<Calibration> {
    const db = this.root.forTenant(tenantId)
    const judge = (await db.query('select * from judges where id = $1', [judgeId]))[0]
    if (!judge) throw new NotFoundError(`judge ${judgeId} not found`)
    const version = o.version ?? judge.current_version
    const labelled = await this.labelledRuns(tenantId, judge, o.limit)
    const confusion: Confusion = { pass_pass: 0, pass_fail: 0, fail_pass: 0, fail_fail: 0 }
    const disagreements: Calibration['disagreements'] = []
    for (const l of labelled) {
      let g
      try {
        g = await this.grade(tenantId, judgeId, l.runId, { version })
      } catch {
        continue // a run the judge cannot read is left out of the sample, not counted as a miss
      }
      confusion[`${l.label}_${g.verdict}` as keyof Confusion]++
      if (l.label !== g.verdict) disagreements.push({ runId: l.runId, human: l.label, judge: g.verdict, reason: g.reason })
    }
    const st = confusionStats(confusion)
    const warning = st.samples >= judge.min_samples && st.agreement !== null && st.agreement < judge.min_agreement
    const id = newId('cal')
    await db.query(
      'insert into judge_calibrations (tenant_id, id, judge_id, version, samples, agreement, kappa, confusion, warning, disagreements, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11)',
      [tenantId, id, judgeId, version, st.samples, st.agreement, st.kappa, JSON.stringify(confusion), warning, JSON.stringify(disagreements), this.clock.now().toISOString()],
    )
    return { id, judgeId, version, samples: st.samples, agreement: st.agreement, kappa: st.kappa, confusion, warning, disagreements, createdAt: this.clock.now().toISOString() }
  }

  private toCalibration(r: any): Calibration {
    return { id: r.id, judgeId: r.judge_id, version: r.version, samples: r.samples, agreement: r.agreement, kappa: r.kappa, confusion: r.confusion, warning: r.warning, disagreements: r.disagreements, createdAt: iso(r.created_at)! }
  }

  async latestCalibration(tenantId: string, judgeId: string): Promise<Calibration | undefined> {
    const r = (await this.root.forTenant(tenantId).query('select * from judge_calibrations where judge_id = $1 order by created_at desc, id desc limit 1', [judgeId]))[0]
    return r && this.toCalibration(r)
  }

  async calibrations(tenantId: string, judgeId: string): Promise<Calibration[]> {
    const rows = await this.root.forTenant(tenantId).query('select * from judge_calibrations where judge_id = $1 order by created_at desc, id desc limit 50', [judgeId])
    return rows.map((r) => this.toCalibration(r))
  }

  /** Judges whose latest calibration is below their set agreement (or never calibrated with enough samples is not a warning). */
  async warnings(tenantId: string) {
    const judges = await this.list(tenantId)
    return judges.filter((j) => j.active && j.latest?.warning).map((j) => ({
      judgeId: j.id, name: j.name, workflow: j.workflow, nodeId: j.nodeId, agreement: j.latest!.agreement, minAgreement: j.minAgreement,
      message: `judge "${j.name}" agrees with people ${(j.latest!.agreement! * 100).toFixed(0)}% of the time on ${j.latest!.samples} runs; the minimum is ${(j.minAgreement * 100).toFixed(0)}%`,
    }))
  }
}
