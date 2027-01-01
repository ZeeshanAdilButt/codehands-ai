import { InputTooLarge, NotFoundError, newId, type CheckAnswerValue, type ChecklistVerdict, type JoinedAnswer } from '@ap/core'
import type { Clock, Database, DatabaseRoot, Model } from '@ap/ports'
import { questionTable, trustThreshold, type QuestionRow, type Trust } from './agreement.ts'
import type { CheckedClaim } from './claims.ts'
import { pickExamples } from './examples.ts'
import { JudgeAsker, readBox, readText } from './judge-run.ts'
import { isOnlyPrompt, readVersion, toVersion, wasOnlyPrompt, type JudgeCheck, type JudgeVersion, type VersionInput } from './judge-version.ts'
import { markedRuns, peopleAgreement, readMarks, setMark, type Mark, type MarkInput, type MarkedRun, type PeopleAgreement, type RunMarks } from './marks.ts'
import { comparePrompt, joinOrders, longerWins, readBetter, type Better } from './pairwise.ts'
import { QualityError, iso } from './util.ts'

/** What a person decides about a run. A judge can also be unsure, which is never counted as a pass. */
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
  /** Marked runs the judge decided. The ones it was unsure about are in `unsure`. */
  samples: number
  agreement: number | null
  kappa: number | null
  confusion: Confusion
  warning: boolean
  disagreements: { runId: string; human: Verdict; judge: Verdict; reason: string | null }[]
  /** Runs it left to a person, and the share of the runs it read that it decided. Null when it read none. */
  unsure: number
  coverage: number | null
  /** Runs it could not judge, such as one whose data is gone. They are in no other number. */
  unread: number
  /** Null for a calibration from before these were kept. */
  details: CalibrationDetails | null
  createdAt: string
  /** It was made with a version that is not the one in use. */
  olderCriteria: boolean
}

export interface CalibrationDetails {
  unsureRuns: { runId: string; human: Verdict; reason: string | null }[]
  unreadRuns: { runId: string; why: string }[]
  /** Marked runs left out because this version shows them as examples. */
  examplesLeftOut: number
  /** Runs of an open text that a reviewer approved with changes and nobody marked: were they wrong, or a matter of taste? */
  askWhy: number
  questions: QuestionRow[]
  /** How far people agree with each other. Read this first. */
  people: PeopleAgreement
  /** With several votes: from which share of them the judge can be left to decide. */
  trust: Trust | null
}

export interface Graded {
  verdict: ChecklistVerdict
  reason: string | null
  cached: boolean
  version: number
  confidence: number | null
  votes: ChecklistVerdict[]
  decidedBy: string[]
  warnings: string[]
  /** The answer to each question, or each claim with its passage. Null for a plain judge and for a run whose data is gone. */
  answers: (JoinedAnswer | CheckedClaim)[] | null
}

export interface VersionComparison {
  /** Marked runs that both versions were run on. Runs that either one shows as an example are not among them. */
  runs: number
  examplesLeftOut: number
  a: VersionScore
  b: VersionScore
  flips: { runId: string; human: Verdict; a: ChecklistVerdict; b: ChecklistVerdict; /** The version that the person agrees with, if only one. */ right: 'a' | 'b' | null }[]
  unreadRuns: { runId: string; why: string }[]
}
export interface VersionScore {
  version: number
  /** Of the runs it decided. */
  agreement: number | null
  decided: number
  unsure: number
  questions: QuestionRow[]
}

export interface Comparison {
  result: 'a' | 'b' | 'tie'
  version: number
  lengthA: number
  lengthB: number
  /** Both answers as they were given, with the run that stood first. Empty when the texts are the same. */
  answers: { first: string; better: Better; reason: string }[]
  warnings: string[]
  cached: boolean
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
  // with every mark and every verdict of one kind, chance alone agrees fully: there is nothing to take out, so no number
  const kappa = chance === 1 ? null : (agreement - chance) / (1 - chance)
  return { samples: n, agreement, kappa }
}

/**
 * AI judges: a model-graded check on one box. What a judge is asked is kept in versions, and a verdict stays tied to the
 * version that gave it. A judge is only trusted as far as it agrees with people, so `calibrate` compares its verdicts to
 * marked runs, stores the agreement, how many cases it decided and a confusion table, and raises a warning when agreement
 * falls below the judge's minimum. Kinds of judges: `judge-version.ts`; how one is asked: `judge-run.ts`; what people say:
 * `marks.ts`. The model is the gateway port; tests use the fake provider, which shows the mechanism and not good taste.
 */
export class JudgeService {
  constructor(private root: DatabaseRoot, private model: Model, private clock: Clock = { now: () => new Date() }) {}

  // ---- judges and their versions ----

  /** The first version is in use at once: there is no earlier bar it could move. */
  async create(tenantId: string, j: { workflow: string; nodeId: string; name: string; model: string; minAgreement?: number; minSamples?: number; by?: string } & VersionInput): Promise<string> {
    const { workflow, nodeId, name, minAgreement, minSamples, by, ...input } = j
    const version = readVersion(input, j.model)
    const id = newId('judge')
    await this.root.forTenant(tenantId).transaction(async (tx) => {
      const examples = await this.pick(tx, { workflow, nodeId }, version.kind, input.examples)
      await tx.query('insert into judges (tenant_id, id, workflow, node_id, name, model, min_agreement, min_samples, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [tenantId, id, workflow, nodeId, name, j.model, minAgreement ?? 0.8, minSamples ?? 5, by ?? null])
      await this.insertVersion(tx, tenantId, id, { ...version, examples, version: 1, draft: false }, by)
    })
    return id
  }

  private async insertVersion(tx: Database, tenantId: string, judgeId: string, v: Omit<JudgeVersion, 'createdBy' | 'createdAt' | 'usedBy' | 'usedAt'>, by?: string) {
    await tx.query(
      `insert into judge_versions (tenant_id, judge_id, version, prompt, created_by, kind, checks, model, asks, settings, examples, draft, used_by, used_at)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13, case when $12 then null else now() end)`,
      [tenantId, judgeId, v.version, v.prompt, by ?? null, v.kind, JSON.stringify(v.checks), v.model, JSON.stringify(v.asks), JSON.stringify(v.settings), JSON.stringify(v.examples), v.draft, v.draft ? null : by ?? null],
    )
  }

  /** Examples for a new version, from the marks there are now. The choice is kept with the version, by run. */
  private async pick(db: Database, j: { workflow: string; nodeId: string }, kind: JudgeVersion['kind'], n = 0) {
    if (!n) return []
    const { runs } = await markedRuns(db, { ...j, limit: 200, open: kind !== 'plain' })
    const { examples, why } = pickExamples(runs.filter((r) => !r.split && !r.purged), n)
    if (why) throw new QualityError(400, why)
    return examples
  }

  /**
   * Adds a version as a draft; `useVersion` puts it in use. The one exception is as it always was: a new prompt text for a
   * judge that is only a prompt is in use at once, unless it asks to be a draft.
   */
  async createVersion(tenantId: string, judgeId: string, input: VersionInput, by?: string): Promise<{ version: number; draft: boolean }> {
    return this.root.forTenant(tenantId).transaction(async (tx) => {
      const judge = await this.judge(tx, judgeId, true)
      const current = await this.version(tx, judge, judge.current_version)
      const version = readVersion(input, current.model)
      const examples = await this.pick(tx, { workflow: judge.workflow, nodeId: judge.node_id }, version.kind, input.examples)
      const n = (await tx.query('select coalesce(max(version),0)::int + 1 as v from judge_versions where judge_id = $1', [judgeId]))[0].v as number
      const draft = !(isOnlyPrompt(input) && wasOnlyPrompt(current))
      await this.insertVersion(tx, tenantId, judgeId, { ...version, examples, version: n, draft }, by)
      if (!draft) await tx.query('update judges set current_version = $2 where id = $1', [judgeId, n])
      return { version: n, draft }
    })
  }

  async addVersion(tenantId: string, judgeId: string, input: string | VersionInput, by?: string): Promise<number> {
    return (await this.createVersion(tenantId, judgeId, typeof input === 'string' ? { prompt: input } : input, by)).version
  }

  /**
   * Puts a version in use: a person's decision, so it is written to the audit log. Refused without a reason when a marked
   * bad run that a question of a person caught is left with no question that caught it, because those were dropped,
   * softened or reworded, and nothing shows that the new version still fails that run. Also refused without a reason when
   * such a question goes and no version with it has read a marked bad run: then nobody knows what it catches.
   */
  async useVersion(tenantId: string, judgeId: string, version: number, o: { by?: string; reason?: string } = {}): Promise<{ version: number; previous: number; warnings: string[] }> {
    return this.root.forTenant(tenantId).transaction(async (tx) => {
      const judge = await this.judge(tx, judgeId, true)
      const previous = judge.current_version as number
      const [now, next] = [await this.version(tx, judge, previous), await this.version(tx, judge, version)]
      if (version === previous) return { version, previous, warnings: [] }
      const { runs } = await markedRuns(tx, { workflow: judge.workflow, nodeId: judge.node_id, limit: 1000, open: next.kind !== 'plain' || now.kind !== 'plain' })
      const is = await this.stored(tx, judgeId, version)
      const reason = o.reason?.trim()
      const { lost, untried, why } = await this.whatGoes(tx, judgeId, now, next, runs.filter((r) => r.label === 'fail' && is.get(r.runId)?.verdict !== 'fail').map((r) => r.runId))
      if (why.length && !reason) throw new QualityError(409, `version ${version} no longer has ${why.join('. It also no longer has ')}, or give a reason to use it anyway.`)
      await tx.query('update judge_versions set draft = false, used_by = $3, used_at = $4 where judge_id = $1 and version = $2', [judgeId, version, o.by ?? null, this.clock.now().toISOString()])
      await tx.query('update judges set current_version = $2 where id = $1', [judgeId, version])
      await tx.query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,'judge.version.used',$3,$4::jsonb)`, [tenantId, o.by ?? 'system', judgeId, JSON.stringify({ version, previous, ...(reason ? { reason } : {}), ...(lost.length ? { lost } : {}), ...(untried.length ? { untried } : {}) })])
      const inTests = (await tx.query('select 1 from test_rules where workflow = $1 and rules @> $2::jsonb', [judge.workflow, JSON.stringify([{ type: 'judge', judgeId }])])).length > 0
      return {
        version, previous,
        warnings: [
          ...(runs.some((r) => is.has(r.runId)) ? [] : ['This version was not tried on any marked run yet.']),
          ...(inTests ? ['Test results of the workflow were made with the version before. Score its deployments again.'] : []),
        ],
      }
    })
  }

  /**
   * What putting `next` in use takes away on the marked bad runs that nothing shows it still fails. A question caught a run
   * when a version that asked it, in the same words and as a must, stored a no for that run: the version in use first, then
   * the others from the newest down, so a version that was never tried hides nothing. A run is safe while one question that
   * caught it is kept.
   */
  private async whatGoes(db: Database, judgeId: string, now: JudgeVersion, next: JudgeVersion, bad: string[]): Promise<{ lost: { id: string; runs: string[] }[]; untried: string[]; why: string[] }> {
    const same = (c: JudgeCheck) => (x: JudgeCheck) => x.id === c.id && x.must && x.question === c.question
    const kept = (c: JudgeCheck) => next.checks.some(same(c))
    const ofPerson = (c: JudgeCheck) => c.origin !== 'model'
    const musts = now.checks.filter((c) => c.must)
    const gone = musts.filter((c) => ofPerson(c) && !kept(c))
    if (!bad.length || !gone.length) return { lost: [], untried: [], why: [] }

    const versions = await db.query('select version, checks from judge_versions where judge_id = $1 and version <> $2 order by (version = $3) desc, version desc', [judgeId, next.version, now.version])
    const verdicts = await db.query('select version, run_id, answers from judge_verdicts where judge_id = $1 and version <> $2 and run_id = any($3::text[]) and answers is not null', [judgeId, next.version, bad])
    const answers = new Map(verdicts.map((r) => [`${r.version} ${r.run_id}`, r.answers as { id: string; answer: CheckAnswerValue }[]]))
    /** Whether the question said no on the run. Undefined when no version with it has read the run. */
    const saidNo = (c: JudgeCheck, runId: string): boolean | undefined => {
      for (const v of versions) {
        if (!((v.checks ?? []) as JudgeCheck[]).some(same(c))) continue
        const a = answers.get(`${v.version} ${runId}`)?.find((x) => x.id === c.id)
        if (a) return a.answer === 'no'
      }
      return undefined
    }

    const groups = new Map<string, { ids: string[]; runs: string[] }>()
    for (const runId of bad) {
      const caught = musts.filter((c) => saidNo(c, runId))
      const ids = caught.filter(ofPerson).map((c) => c.id)
      if (!ids.length || caught.some(kept)) continue
      const g = groups.get(ids.join(' ')) ?? { ids, runs: [] }
      groups.set(ids.join(' '), g)
      g.runs.push(runId)
    }
    const untried = gone.filter((c) => bad.every((r) => saidNo(c, r) === undefined)).map((c) => c.id)

    const quoted = (ids: string[]) => `${ids.length === 1 ? 'question' : 'questions'} ${ids.map((id) => `"${id}"`).join(', ').replace(/, ([^,]*)$/, ' and $1')}`
    const some = (runs: string[]) => `${runs.slice(0, 5).join(', ')}${runs.length > 5 ? ` and ${runs.length - 5} more` : ''}`
    const all = [...groups.values()]
    const one = all.length === 1 && all[0]!.runs.length === 1
    return {
      lost: gone.flatMap((c) => { const runs = all.filter((g) => g.ids.includes(c.id)).flatMap((g) => g.runs); return runs.length ? [{ id: c.id, runs }] : [] }),
      untried,
      why: [
        ...(all.length ? [`${all.map((g) => `${quoted(g.ids)}, the only ${g.ids.length === 1 ? 'one' : 'ones'} that caught ${some(g.runs)}`).join('; ')}. Nothing shows that it still fails ${one ? 'that run' : 'those runs'}. Compare the versions`] : []),
        ...(untried.length ? [`${quoted(untried)}, which no version was tried with on ${bad.length === 1 ? 'the one marked bad run' : `the ${bad.length} marked bad runs`}, so nothing shows what ${untried.length === 1 ? 'it catches' : 'they catch'}. Check the judge against the marks first`] : []),
      ],
    }
  }

  private async judge(db: Database, judgeId: string, lock = false): Promise<Record<string, any>> {
    const j = (await db.query(`select * from judges where id = $1${lock ? ' for update' : ''}`, [judgeId]))[0]
    if (!j) throw new NotFoundError(`judge ${judgeId} not found`)
    return j
  }

  private async version(db: Database, judge: Record<string, any>, version: number): Promise<JudgeVersion> {
    const r = (await db.query('select * from judge_versions where judge_id = $1 and version = $2', [judge.id, version]))[0]
    if (!r) throw new QualityError(400, `judge ${judge.id} has no version ${version}`)
    return toVersion(r, judge.model)
  }

  async list(tenantId: string, workflow?: string) {
    const rows = await this.root.forTenant(tenantId).query(`${JUDGES} where ($1::text is null or j.workflow = $1) order by j.created_at`, [workflow ?? null])
    return Promise.all(rows.map(async (r) => ({ ...this.toJudge(r), latest: await this.latestCalibration(tenantId, r.id) })))
  }

  async get(tenantId: string, judgeId: string) {
    const db = this.root.forTenant(tenantId)
    const r = (await db.query(`${JUDGES} where j.id = $1`, [judgeId]))[0]
    if (!r) throw new NotFoundError(`judge ${judgeId} not found`)
    const versions = await db.query('select * from judge_versions where judge_id = $1 order by version desc', [judgeId])
    return { ...this.toJudge(r), versions: versions.map((v) => toVersion(v, r.model)), latest: await this.latestCalibration(tenantId, judgeId) }
  }

  private toJudge(r: any) {
    return { id: r.id as string, workflow: r.workflow as string, nodeId: r.node_id as string, name: r.name as string, kind: r.kind as JudgeVersion['kind'], model: (r.version_model ?? r.model) as string, minAgreement: r.min_agreement as number, minSamples: r.min_samples as number, currentVersion: r.current_version as number, active: r.active as boolean }
  }

  // ---- what people say ----

  /** One person's mark on a run, or on one box of it. What the people decide together beats a review answer. */
  async setHumanLabel(tenantId: string, runId: string, label: Mark, o: MarkInput = {}): Promise<void> {
    await setMark(this.root.forTenant(tenantId), tenantId, runId, label, o)
  }

  async getHumanLabel(tenantId: string, runId: string, o: { nodeId?: string; by?: string } = {}): Promise<RunMarks> {
    return readMarks(this.root.forTenant(tenantId), runId, o)
  }

  async peopleAgreement(tenantId: string, judgeId: string): Promise<PeopleAgreement> {
    const db = this.root.forTenant(tenantId)
    const judge = await this.judge(db, judgeId)
    return peopleAgreement(db, { workflow: judge.workflow, nodeId: judge.node_id })
  }

  // ---- verdicts ----

  /** Run one judge version on one run. The verdict is stored once per judge version and run. */
  async grade(tenantId: string, judgeId: string, runId: string, o: { version?: number; force?: boolean } = {}): Promise<Graded> {
    const db = this.root.forTenant(tenantId)
    const judge = await this.judge(db, judgeId)
    const version = o.version ?? (judge.current_version as number)
    if (!o.force) {
      const old = (await this.stored(db, judgeId, version, [runId])).get(runId)
      if (old) return old
    }
    const v = await this.version(db, judge, version)
    if (v.examples.some((e) => e.runId === runId)) throw new QualityError(400, `run ${runId} is an example of version ${version}, so its verdict on that run would say nothing`)
    const r = await new JudgeAsker(db, this.model, { tenantId, judgeId, workflow: judge.workflow, nodeId: judge.node_id }).verdict(v, runId)
    await db.query(
      `insert into judge_verdicts (tenant_id, judge_id, version, run_id, verdict, reason, cost_usd, confidence, votes, decided_by, warnings, answers)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb)
       on conflict (tenant_id, judge_id, version, run_id) do update set verdict = excluded.verdict, reason = excluded.reason, cost_usd = excluded.cost_usd, confidence = excluded.confidence,
         votes = excluded.votes, decided_by = excluded.decided_by, warnings = excluded.warnings, answers = excluded.answers, created_at = now()`,
      [tenantId, judgeId, version, runId, r.verdict, r.reason, r.costUsd, r.confidence, JSON.stringify(r.votes), JSON.stringify(r.decidedBy), JSON.stringify(r.warnings), r.answers && JSON.stringify(r.answers)],
    )
    const { costUsd: _, ...verdict } = r
    return { ...verdict, cached: false, version }
  }

  /** Stored verdicts of one version, by run. No model is asked. */
  private async stored(db: Database, judgeId: string, version: number, runIds?: string[]): Promise<Map<string, Graded>> {
    const rows = await db.query('select * from judge_verdicts where judge_id = $1 and version = $2 and ($3::text[] is null or run_id = any($3::text[]))', [judgeId, version, runIds ?? null])
    return new Map(rows.map((r) => [r.run_id as string, toGraded(r)]))
  }

  /** The newest stored verdicts with their answers, for a screen. No model is asked. */
  async verdicts(tenantId: string, judgeId: string, o: { version?: number; runId?: string; limit?: number } = {}): Promise<(Graded & { runId: string; createdAt: string })[]> {
    const db = this.root.forTenant(tenantId)
    const judge = await this.judge(db, judgeId)
    const rows = await db.query('select * from judge_verdicts where judge_id = $1 and version = $2 and ($3::text is null or run_id = $3) order by created_at desc, run_id limit $4', [judgeId, o.version ?? judge.current_version, o.runId ?? null, o.limit ?? 50])
    return rows.map((r) => ({ ...toGraded(r), runId: r.run_id as string, createdAt: iso(r.created_at)! }))
  }

  /** Runs of the judge's workflow that a person has judged, newest first: hand marks, else review answers. */
  async labelledRuns(tenantId: string, judge: Record<string, any>, limit = 200): Promise<MarkedRun[]> {
    return (await markedRuns(this.root.forTenant(tenantId), { workflow: judge.workflow, nodeId: judge.nodeId ?? judge.node_id, limit, open: (judge.kind ?? 'plain') !== 'plain' })).runs
  }

  /**
   * Grades runs with one version, and says which could not be judged instead of leaving them out in silence. A model that
   * does not answer at all stops it: numbers from an outage would look like a calibration. The verdicts so far are kept.
   */
  private async gradeAll(tenantId: string, judgeId: string, version: number, runs: MarkedRun[]) {
    const graded = new Map<string, Graded>()
    const unread: { runId: string; why: string }[] = []
    for (const r of runs) {
      try {
        graded.set(r.runId, await this.grade(tenantId, judgeId, r.runId, { version }))
      } catch (e) {
        if (!(e instanceof QualityError || e instanceof InputTooLarge)) throw e
        unread.push({ runId: r.runId, why: e.message })
      }
    }
    return { graded, unread }
  }

  /** Grade every marked run and compare with the people. Stores the result; a warning needs enough samples. */
  async calibrate(tenantId: string, judgeId: string, o: { version?: number; limit?: number } = {}): Promise<Calibration> {
    const db = this.root.forTenant(tenantId)
    const judge = await this.judge(db, judgeId)
    const version = o.version ?? (judge.current_version as number)
    const v = await this.version(db, judge, version)
    const at = { workflow: judge.workflow, nodeId: judge.node_id }
    const marked = await markedRuns(db, { ...at, limit: o.limit ?? 200, open: v.kind !== 'plain' })
    const shown = new Set(v.examples.map((e) => e.runId))
    const runs = marked.runs.filter((r) => !shown.has(r.runId))
    const { graded, unread } = await this.gradeAll(tenantId, judgeId, version, runs)

    const confusion: Confusion = { pass_pass: 0, pass_fail: 0, fail_pass: 0, fail_fail: 0 }
    const disagreements: Calibration['disagreements'] = []
    const unsureRuns: CalibrationDetails['unsureRuns'] = []
    const voted: { confidence: number; right: boolean }[] = []
    for (const l of runs) {
      const g = graded.get(l.runId)
      if (!g) continue
      if (g.verdict === 'unsure') {
        unsureRuns.push({ runId: l.runId, human: l.label, reason: g.reason })
        continue
      }
      confusion[`${l.label}_${g.verdict}`]++
      if (g.confidence !== null) voted.push({ confidence: g.confidence, right: l.label === g.verdict })
      if (l.label !== g.verdict) disagreements.push({ runId: l.runId, human: l.label, judge: g.verdict, reason: g.reason })
    }
    const st = confusionStats(confusion)
    const warning = st.samples >= judge.min_samples && st.agreement !== null && st.agreement < judge.min_agreement
    const coverage = graded.size ? st.samples / graded.size : null
    const details: CalibrationDetails = {
      unsureRuns, unreadRuns: unread, examplesLeftOut: marked.runs.length - runs.length, askWhy: marked.askWhy,
      questions: questionTable(v.checks, tableRows(runs, graded)), people: await peopleAgreement(db, at),
      trust: v.settings.votes > 1 ? trustThreshold(voted, judge.min_agreement) : null,
    }
    const id = newId('cal')
    const createdAt = this.clock.now().toISOString()
    await db.query(
      `insert into judge_calibrations (tenant_id, id, judge_id, version, samples, agreement, kappa, confusion, warning, disagreements, created_at, unsure, unread, coverage, details)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12,$13,$14,$15::jsonb)`,
      [tenantId, id, judgeId, version, st.samples, st.agreement, st.kappa, JSON.stringify(confusion), warning, JSON.stringify(disagreements), createdAt, unsureRuns.length, unread.length, coverage, JSON.stringify(details)],
    )
    return {
      id, judgeId, version, samples: st.samples, agreement: st.agreement, kappa: st.kappa, confusion, warning, disagreements,
      unsure: unsureRuns.length, unread: unread.length, coverage, details, createdAt, olderCriteria: version !== judge.current_version,
    }
  }

  private toCalibration(r: any): Calibration {
    return {
      id: r.id, judgeId: r.judge_id, version: r.version, samples: r.samples, agreement: r.agreement, kappa: r.kappa, confusion: r.confusion, warning: r.warning, disagreements: r.disagreements,
      unsure: r.unsure, unread: r.unread, coverage: r.coverage, details: r.details, createdAt: iso(r.created_at)!, olderCriteria: r.version !== r.current_version,
    }
  }

  /** The newest one of the version in use, else of a version that was in use before. A draft says nothing about the judge. */
  async latestCalibration(tenantId: string, judgeId: string): Promise<Calibration | undefined> {
    const r = (await this.root.forTenant(tenantId).query(
      `${CALIBRATIONS} and not exists (select 1 from judge_versions v where v.judge_id = c.judge_id and v.version = c.version and v.draft)
       order by (c.version = j.current_version) desc, c.created_at desc, c.id desc limit 1`, [judgeId]))[0]
    return r && this.toCalibration(r)
  }

  async calibrations(tenantId: string, judgeId: string): Promise<Calibration[]> {
    const rows = await this.root.forTenant(tenantId).query(`${CALIBRATIONS} order by c.created_at desc, c.id desc limit 50`, [judgeId])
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

  // ---- comparing ----

  /** Two versions on the same marked runs: what changes, and who the person agrees with. Stored verdicts are not asked for again. */
  async compareVersions(tenantId: string, judgeId: string, o: { a?: number; b?: number; limit?: number } = {}): Promise<VersionComparison> {
    const db = this.root.forTenant(tenantId)
    const judge = await this.judge(db, judgeId)
    const a = o.a ?? (judge.current_version as number)
    const b = o.b ?? ((await db.query('select max(version)::int as v from judge_versions where judge_id = $1', [judgeId]))[0].v as number)
    if (a === b) throw new QualityError(400, `there is no second version to compare: both are version ${a}`)
    const [va, vb] = [await this.version(db, judge, a), await this.version(db, judge, b)]
    const marked = (await markedRuns(db, { workflow: judge.workflow, nodeId: judge.node_id, limit: o.limit ?? 200, open: va.kind !== 'plain' || vb.kind !== 'plain' })).runs
    const shown = new Set([...va.examples, ...vb.examples].map((e) => e.runId))
    const open = marked.filter((r) => !shown.has(r.runId))
    const ga = await this.gradeAll(tenantId, judgeId, a, open)
    const gb = await this.gradeAll(tenantId, judgeId, b, open)
    const runs = open.filter((r) => ga.graded.has(r.runId) && gb.graded.has(r.runId))
    const score = (v: JudgeVersion, g: Map<string, Graded>): VersionScore => {
      const decided = runs.filter((r) => g.get(r.runId)!.verdict !== 'unsure')
      const right = decided.filter((r) => g.get(r.runId)!.verdict === r.label).length
      return { version: v.version, agreement: decided.length ? right / decided.length : null, decided: decided.length, unsure: runs.length - decided.length, questions: questionTable(v.checks, tableRows(runs, g)) }
    }
    return {
      runs: runs.length, examplesLeftOut: marked.length - open.length, a: score(va, ga.graded), b: score(vb, gb.graded),
      flips: runs.flatMap((r) => {
        const [x, y] = [ga.graded.get(r.runId)!.verdict, gb.graded.get(r.runId)!.verdict]
        return x === y ? [] : [{ runId: r.runId, human: r.label, a: x, b: y, right: x === r.label ? 'a' as const : y === r.label ? 'b' as const : null }]
      }),
      unreadRuns: [...new Map([...ga.unread, ...gb.unread].map((u) => [u.runId, u])).values()],
    }
  }

  /**
   * Which of two runs has the better text, by the questions of a checklist judge. The model is asked twice, with the places
   * changed, and a win needs both answers. "Better than the other" is not "good": the checklist says that.
   */
  async compare(tenantId: string, judgeId: string, runA: string, runB: string, o: { version?: number } = {}): Promise<Comparison> {
    if (runA === runB) throw new QualityError(400, 'choose two different runs to compare')
    const db = this.root.forTenant(tenantId)
    const judge = await this.judge(db, judgeId)
    const version = o.version ?? (judge.current_version as number)
    const v = await this.version(db, judge, version)
    if (v.kind !== 'checklist') throw new QualityError(400, 'only a judge with a list of questions can compare two texts')
    // kept under one order of the two ids, so that asking the other way round gives the same answer turned round
    const [one, two] = [runA, runB].sort() as [string, string]
    const face = (r: Record<string, any>, cached: boolean): Comparison => {
      const turn = one !== runA
      return {
        result: r.result === 'tie' ? 'tie' : (r.result === 'a') !== turn ? 'a' : 'b', version, lengthA: turn ? r.length_b : r.length_a, lengthB: turn ? r.length_a : r.length_b,
        answers: r.answers, warnings: r.warnings, cached,
      }
    }
    const [old] = await db.query('select * from judge_comparisons where judge_id = $1 and version = $2 and run_a = $3 and run_b = $4', [judgeId, version, one, two])
    if (old) return face(old, true)

    const [boxA, boxB] = [await readBox(db, one, judge.node_id), await readBox(db, two, judge.node_id)]
    const [a, b] = [await readText(db, one, boxA, v), await readText(db, two, boxB, v)]
    if (a.about !== b.about) throw new QualityError(400, 'the two texts do not answer the same thing, so neither can be the better one')
    const asker = new JudgeAsker(db, this.model, { tenantId, judgeId, workflow: judge.workflow, nodeId: judge.node_id })
    const ask = async (first: string, second: string) => readBetter(await asker.ask(v, 'compare', comparePrompt({ checks: v.checks, about: a.about, first, second })))
    const row = { result: 'tie', length_a: a.text.length, length_b: b.text.length, answers: [] as Comparison['answers'], warnings: [] as string[] }
    if (a.text !== b.text) {
      const [ab, ba] = [await ask(a.text, b.text), await ask(b.text, a.text)]
      const joined = joinOrders(ab.better, ba.better)
      row.result = joined.result
      row.answers = [{ first: one, ...ab }, { first: two, ...ba }]
      const [winner, loser] = joined.result === 'a' ? [a, b] : [b, a]
      if (joined.order) row.warnings.push('the judge chose the same place both times, so the order decided and not the text')
      if (joined.result !== 'tie' && longerWins(winner.text.length, loser.text.length)) row.warnings.push('the better text is also clearly longer, which many judges like for its own sake')
      if ([boxA.model, boxB.model].includes(v.model)) row.warnings.push(`${v.model} judges a text it wrote itself`)
      // without a place for what a text is about, the input of the two boxes is all that can say whether they answer the same thing
      if (a.about === undefined && JSON.stringify(boxA.input) !== JSON.stringify(boxB.input)) row.warnings.push('the two runs did not get the same input, and this judge has no place that says what a text is about, so the two texts may answer different things')
    }
    await db.query(
      `insert into judge_comparisons (tenant_id, judge_id, version, run_a, run_b, result, answers, length_a, length_b, warnings, cost_usd) values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb,$11) on conflict do nothing`,
      [tenantId, judgeId, version, one, two, row.result, JSON.stringify(row.answers), row.length_a, row.length_b, JSON.stringify(row.warnings), asker.costUsd],
    )
    return face(row, false)
  }
}

const JUDGES = `select j.*, v.kind, v.model as version_model from judges j join judge_versions v on v.tenant_id = j.tenant_id and v.judge_id = j.id and v.version = j.current_version`
const CALIBRATIONS = 'select c.*, j.current_version from judge_calibrations c join judges j on j.tenant_id = c.tenant_id and j.id = c.judge_id where c.judge_id = $1'

const toGraded = (r: Record<string, any>): Graded => ({
  verdict: r.verdict, reason: r.reason, cached: true, version: r.version, confidence: r.confidence ?? null, votes: r.votes ?? [r.verdict],
  decidedBy: r.decided_by ?? [], warnings: r.warnings ?? [], answers: r.answers ?? null,
})

/** The marked runs whose answers to the questions are still there. */
const tableRows = (runs: MarkedRun[], graded: Map<string, Graded>) => runs.flatMap((r) => {
  const answers = graded.get(r.runId)?.answers as { id: string; answer: CheckAnswerValue }[] | null | undefined
  return answers ? [{ runId: r.runId, human: r.label, answers }] : []
})
