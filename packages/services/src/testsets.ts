import { BadRequestError, ConflictError, NotFoundError, newId, stableHash } from '@ap/core'
import { privateValues, recording, workingValue, keepHidden } from '@ap/ports'
import type { Database, DatabaseRoot, Replayer } from '@ap/ports'
import { checkCase, cleanTags, expectedProblem, formatCases, nameProblem, parseCases, tagsProblem, type CaseContent, type CaseFormat } from './case-files.ts'
import { parseRules, scoreOutput, scoreRun, testRules, type BoxJudge, type FieldRule } from './scoring.ts'
export { scoreOutput }

const refuse = (problems: (string | undefined)[]) => {
  const bad = problems.filter((p): p is string => !!p)
  if (bad.length) throw new BadRequestError(`this test case cannot be saved: ${bad.join('; ')}`, bad)
}

/** Why a case with no recording could not be checked, from the first call or question that got no answer. */
function needsRecording(nodeId: string, data: { kind: string; name: string }): string {
  const what = data.kind === 'person' ? `box "${nodeId}" asks a person` : `box "${nodeId}" needs an answer from outside (${data.kind} "${data.name}")`
  return `Cannot be checked: ${what}, and this case has no recording of it. Save a finished run as a test case to cover this path.`
}

/** The status of a result that says nothing about the bundle: the retention policy removed the case's recording. */
const PURGED = 'purged'
const PURGED_REASON = 'Cannot be checked: the retention policy removed the recording of the run this case came from. It is left out of the score. Save a newer finished run as a test case to check this path again.'

/**
 * Test sets. A case is an input and the output expected for it. It comes from a run a person marked as correct
 * (then it has that run's recording), or it is written by hand or imported (then it has none). A bundle is scored
 * by replaying every case on it, with no side effects, and comparing the result to the expected output. Outside
 * calls are answered from the recording; a case that has none and needs one does not pass.
 */
export class TestService {
  constructor(private root: DatabaseRoot, private replayer: Replayer, private judge?: BoxJudge, private executionKey?: Buffer) {}

  /** The field rules of a workflow's test set. */
  async rules(tenantId: string, workflow: string): Promise<FieldRule[]> {
    return testRules(this.root.forTenant(tenantId), workflow)
  }

  /**
   * Replaces the field rules. A change makes every earlier result of the workflow untrue, so they are removed and
   * its bundles have to be scored again.
   */
  async setRules(tenantId: string, workflow: string, raw: unknown, by?: string): Promise<{ rules: FieldRule[]; changed: boolean }> {
    const { rules, problems } = parseRules(raw)
    const db = this.root.forTenant(tenantId)
    await this.requireWorkflow(db, workflow)
    problems.push(...(await this.judgeProblems(tenantId, workflow, rules)))
    if (problems.length) throw new BadRequestError(`these rules cannot be saved: ${problems.join('; ')}`, problems)
    const changed = await db.transaction(async (tx) => {
      if (stableHash(await testRules(tx, workflow)) === stableHash(rules)) return false
      await tx.query(`insert into test_rules (tenant_id, workflow, rules) values ($1,$2,$3::jsonb) on conflict (tenant_id, workflow) do update set rules = excluded.rules, updated_at = now()`, [tenantId, workflow, JSON.stringify(rules)])
      await tx.query('delete from test_results where case_id in (select id from test_cases where workflow = $1)', [workflow])
      await tx.query('update bundles set test_score = null where workflow = $1', [workflow])
      await this.audit(tx, tenantId, by, 'test.rules.changed', workflow, { rules })
      return true
    })
    return { rules, changed }
  }

  private async judgeProblems(tenantId: string, workflow: string, rules: FieldRule[]): Promise<string[]> {
    const judged = rules.filter((r) => r.type === 'judge')
    if (!judged.length) return []
    const judges = new Map((await this.judge?.list(tenantId, workflow))?.map((j) => [j.id, j]))
    return judged.flatMap((r) => {
      const j = judges.get(r.judgeId)
      if (!j) return [`${r.path}: this workflow has no judge ${r.judgeId}`]
      if (r.path.includes('[')) return [`${r.path}: a judge cannot check a field inside a list`]
      if (!r.path.startsWith(`nodes.${j.nodeId}.`)) return [`${r.path}: this judge reads box "${j.nodeId}", so it can only check a field under nodes.${j.nodeId}.`]
      return []
    })
  }

  /** "Mark this run as correct": the run's output (or the one given) becomes the expected output. */
  async createCaseFromRun(tenantId: string, runId: string, o: { name: string; expected?: unknown; tags?: string[]; pick?: (output: any) => unknown }): Promise<string> {
    const db = this.root.forTenant(tenantId)
    const run = (await db.query('select workflow, input, output, private_output, status, mode from runs where id = $1', [runId]))[0]
    if (!run) throw new NotFoundError(`run ${runId} not found`)
    if (run.status !== 'finished') throw new ConflictError('only a finished run can become a test case')
    // a replay has no recording of its own to trust: the scoring run of a case without one holds stand-ins and unanswered calls
    if (run.mode === 'replay') throw new ConflictError('a replay cannot become a test case: only a finished live run, or a test run, can')
    const output = workingValue([tenantId, runId, 'output'], run.output, run.private_output, this.executionKey)
    const expected = o.expected !== undefined && o.expected !== null ? keepHidden(o.expected, run.output, output) : o.pick ? o.pick(output) : output
    if (scoreOutput(expected, expected).total === 0) throw new BadRequestError('the expected output has no fields to compare; check what you picked from the run output')
    const safe = await recording(db, tenantId)
    const id = newId('case')
    const displayed = safe.json(expected)
    const sealed = privateValues([tenantId, id, 'expected'], expected, displayed, this.executionKey)
    await db.query('insert into test_cases (id, tenant_id, workflow, name, source_run_id, input, expected, tags, private_expected) values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9)', [id, tenantId, run.workflow, safe.text(o.name), runId, safe.json(run.input), displayed, safe.json(o.tags ?? []), sealed])
    return id
  }

  private async audit(db: Database, tenantId: string, actor: string | undefined, action: string, target: string, detail: unknown = {}) {
    await db.query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenantId, actor ?? 'system', action, target, JSON.stringify(detail)])
  }

  private async requireWorkflow(db: Database, workflow: string) {
    if (!(await db.query('select 1 as x from bundles where workflow = $1 limit 1', [workflow])).length) throw new NotFoundError(`workflow ${workflow} has no deployment`)
  }

  /** `position` keeps the order of a file: rows of one transaction share `now()`, and ids are random. */
  private async insert(db: Database, tenantId: string, workflow: string, c: CaseContent, position = 0): Promise<string> {
    const id = newId('case')
    // the input is what the author typed and what the test sends, so it is kept as it is; the expected output is shown like a recorded one
    const displayed = (await recording(db, tenantId)).json(c.expected)
    const sealed = privateValues([tenantId, id, 'expected'], c.expected, displayed, this.executionKey)
    await db.query(`insert into test_cases (id, tenant_id, workflow, name, input, expected, tags, created_at, private_expected) values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb, now() + $8::int * interval '1 microsecond', $9)`, [id, tenantId, workflow, c.name, JSON.stringify(c.input), displayed, JSON.stringify(c.tags), position, sealed])
    return id
  }

  /** A case written by hand: it has no recorded run. */
  async addCase(tenantId: string, workflow: string, raw: { name?: unknown; input?: unknown; expected?: unknown; tags?: unknown }, by?: string): Promise<string> {
    const c = checkCase(raw)
    refuse(c.problems)
    const db = this.root.forTenant(tenantId)
    await this.requireWorkflow(db, workflow)
    const id = await this.insert(db, tenantId, workflow, c.value!)
    await this.audit(db, tenantId, by, 'test.case.added', id, { workflow })
    return id
  }

  /**
   * Changes the name, the expected output or the tags. A new expected output makes the case's earlier results
   * untrue, so they are removed, and every bundle that was scored with it has to be scored again.
   */
  async updateCase(tenantId: string, caseId: string, patch: { name?: unknown; expected?: unknown; tags?: unknown }, by?: string): Promise<void> {
    await this.root.forTenant(tenantId).transaction(async (db) => {
      const row = (await db.query('select name, expected, private_expected, tags from test_cases where id = $1', [caseId]))[0]
      if (!row) throw new NotFoundError(`test case ${caseId} not found`)
      const changed = patch.expected !== undefined && stableHash(patch.expected) !== stableHash(row.expected)
      refuse([patch.name === undefined ? undefined : nameProblem(patch.name), changed ? expectedProblem(patch.expected) : undefined, tagsProblem(patch.tags)])
      const scope = [tenantId, caseId, 'expected']
      const expected = changed ? keepHidden(patch.expected, row.expected, workingValue(scope, row.expected, row.private_expected, this.executionKey)) : undefined
      // a credential is never kept, so its marker may stay; any other marker left over would make the case impossible to pass
      if (changed && /\[REDACTED_(?!SECRET\]|CUSTOM\])[A-Z_]+\]/.test(JSON.stringify(expected))) throw new BadRequestError('The expected output has a hidden value in a place where it cannot be matched to the original. Type the real value there.')
      const displayed = changed ? (await recording(db, tenantId)).json(expected) : JSON.stringify(row.expected)
      await db.query('update test_cases set name = $2, expected = $3::jsonb, tags = $4::jsonb, private_expected = $5 where id = $1', [
        caseId,
        patch.name === undefined ? row.name : (patch.name as string).trim(),
        displayed,
        JSON.stringify(patch.tags === undefined ? row.tags : cleanTags(patch.tags)),
        changed ? privateValues(scope, expected, displayed, this.executionKey) : row.private_expected,
      ])
      if (changed) {
        const gone = await db.query('delete from test_results where case_id = $1 returning bundle_id', [caseId])
        await db.query('update bundles set test_score = null where id = any($1::text[])', [gone.map((r) => r.bundle_id)])
      }
      await this.audit(db, tenantId, by, 'test.case.changed', caseId, { expectedChanged: changed })
    })
  }

  /** Removes a case and its results. A bundle's score becomes the mean of the cases that are left. */
  async deleteCase(tenantId: string, caseId: string, by?: string): Promise<void> {
    await this.root.forTenant(tenantId).transaction(async (db) => {
      const [row] = await db.query('delete from test_cases where id = $1 returning workflow, name', [caseId])
      if (!row) throw new NotFoundError(`test case ${caseId} not found`)
      const gone = await db.query('delete from test_results where case_id = $1 returning bundle_id', [caseId])
      // only bundles that have a score: one that lost it because a case changed must still be scored again
      await db.query(
        `update bundles b set test_score = (select avg(x.score) filter (where x.status is distinct from '${PURGED}') from (select distinct on (r.case_id) r.score, r.details->>'status' as status from test_results r where r.bundle_id = b.id order by r.case_id, r.created_at desc, r.id desc) x)
         where b.id = any($1::text[]) and b.test_score is not null`,
        [gone.map((r) => r.bundle_id)],
      )
      await this.audit(db, tenantId, by, 'test.case.deleted', caseId, { workflow: row.workflow, name: row.name })
    })
  }

  /** Adds every case in a JSON or CSV file, or none: a file with a bad row is refused with each row's reason. */
  async importCases(tenantId: string, workflow: string, text: string, format: CaseFormat, by?: string): Promise<{ imported: number; ids: string[] }> {
    const db = this.root.forTenant(tenantId)
    await this.requireWorkflow(db, workflow)
    const { cases, errors } = parseCases(text, format)
    if (errors.length) throw new BadRequestError(`Nothing was imported. ${errors.length === 1 ? errors[0] : `${errors.length} problems.`}`, errors)
    return db.transaction(async (tx) => {
      const ids: string[] = []
      for (const c of cases) ids.push(await this.insert(tx, tenantId, workflow, c, ids.length))
      await this.audit(tx, tenantId, by, 'test.cases.imported', workflow, { count: ids.length })
      return { imported: ids.length, ids }
    })
  }

  /** Every case of a workflow as a file that `importCases` reads back. */
  async exportCases(tenantId: string, workflow: string, format: CaseFormat): Promise<string> {
    const rows = await this.root.forTenant(tenantId).query('select name, input, expected, tags from test_cases where workflow = $1 order by created_at, id', [workflow])
    return formatCases(rows as unknown as CaseContent[], format)
  }

  async cases(tenantId: string, workflow: string) {
    const rows = await this.root.forTenant(tenantId).query(
      `select c.id, c.name, c.source_run_id, c.tags, (select case when r.details->>'status' = '${PURGED}' then null else r.score end from test_results r where r.case_id = c.id order by created_at desc limit 1) as last_score from test_cases c where c.workflow = $1 order by c.created_at`,
      [workflow],
    )
    return rows.map((r) => ({ id: r.id, name: r.name, sourceRunId: r.source_run_id, tags: r.tags, lastScore: r.last_score }))
  }

  /**
   * The Tests screen in one call: every case with what it expects, the recent bundles with their labels and score, and the
   * newest result of each case on each bundle (a case passes when its score is 1). Bundles are newest first.
   */
  async matrix(tenantId: string, workflow: string, o: { bundles?: number } = {}) {
    const db = this.root.forTenant(tenantId)
    const cases = await db.query('select id, name, source_run_id, input, expected, tags, created_at from test_cases where workflow = $1 order by created_at, id', [workflow])
    const bundles = await db.query(
      `select b.id, b.created_at, b.test_score, b.code_ref, coalesce((select jsonb_agg(l.label order by l.label) from bundle_labels l where l.bundle_id = b.id and l.workflow = b.workflow), '[]'::jsonb) as labels
       from bundles b where b.workflow = $1 order by b.created_at desc, b.id desc limit $2`,
      [workflow, Math.min(Math.max(o.bundles ?? 12, 1), 50)],
    )
    const ids = bundles.map((b) => b.id as string)
    const results = ids.length
      ? await db.query(
          `select distinct on (r.bundle_id, r.case_id) r.bundle_id, r.case_id, r.score, r.details, r.run_id, r.created_at from test_results r
           where r.bundle_id = any($1::text[]) order by r.bundle_id, r.case_id, r.created_at desc, r.id desc`,
          [ids],
        )
      : []
    const by: Record<string, Record<string, { score: number; misses: string[]; reasons?: Record<string, string>; needsPerson?: string[]; status: string | null; recorded: boolean; runId: string | null; at: string }>> = {}
    for (const r of results) {
      const d = (r.details ?? {}) as { misses?: string[]; reasons?: Record<string, string>; needsPerson?: string[]; status?: string; recorded?: boolean }
      ;(by[r.bundle_id] ??= {})[r.case_id] = { score: r.score as number, misses: d.misses ?? [], ...(d.reasons ? { reasons: d.reasons } : {}), ...(d.needsPerson ? { needsPerson: d.needsPerson } : {}), status: d.status ?? null, recorded: d.recorded !== false, runId: (r.run_id as string | null) ?? null, at: new Date(r.created_at).toISOString() }
    }
    return {
      cases: cases.map((c) => ({ id: c.id as string, name: c.name as string, sourceRunId: c.source_run_id as string | null, input: c.input, expected: c.expected, tags: c.tags as string[], createdAt: new Date(c.created_at).toISOString() })),
      bundles: bundles.map((b) => ({ id: b.id as string, createdAt: new Date(b.created_at).toISOString(), testScore: b.test_score as number | null, codeRef: b.code_ref as string | null, labels: b.labels as string[] })),
      results: by,
    }
  }

  /**
   * Replay every case on a bundle and store the scores. `pick` selects the part of the run output to compare.
   * A case with no recording is run on its input with an empty record; if the run needed an outside answer or a
   * person, even one a box caught and worked around, it scores 0 with status `needs_recording`.
   */
  async scoreBundle(tenantId: string, workflow: string, bundleId: string, o: { pick?: (output: any) => unknown } = {}) {
    const db = this.root.forTenant(tenantId)
    const cases = await db.query('select id, name, source_run_id, input, expected, private_expected from test_cases where workflow = $1 order by created_at, id', [workflow])
    const rules = await testRules(db, workflow)
    const results: { caseId: string; name: string; score: number; runId?: string; status: string; misses: string[]; reasons?: Record<string, string>; needsPerson?: string[]; recorded: boolean }[] = []
    for (const c of cases) {
      let score = 0
      let misses: string[] = ['replay did not finish']
      let reasons: Record<string, string> | undefined
      let needsPerson: string[] | undefined
      let runId: string | undefined
      let status = 'error'
      const recorded = c.source_run_id !== null
      const purged = recorded && !!(await db.query(`select 1 as x from runs where id = $1 and meta->>'purged' = 'true'`, [c.source_run_id])).length
      if (purged) {
        status = PURGED
        misses = [PURGED_REASON]
      } else try {
        const rep = recorded
          ? await this.replayer.replay({ tenantId, sourceRunId: c.source_run_id, bundleId, useBundlePrompts: true, allowLiveModel: true })
          : await this.replayer.replayInput({ tenantId, workflow, input: c.input, bundleId })
        runId = rep.runId
        status = rep.status
        const [unanswered] = recorded ? [] : await db.query(`select node_id, data from events where run_id = $1 and type = 'replay.unanswered' order by seq limit 1`, [rep.runId])
        if (unanswered) {
          status = 'needs_recording'
          misses = [needsRecording(unanswered.node_id, unanswered.data)]
        } else if (rep.status === 'finished') {
          const [row] = await db.query('select output, private_output from runs where id = $1', [rep.runId])
          const out = workingValue([tenantId, rep.runId, 'output'], row.output, row.private_output, this.executionKey)
          const expected = workingValue([tenantId, c.id, 'expected'], c.expected, c.private_expected, this.executionKey)
          const s = await scoreRun({ tenantId, runId: rep.runId, expected, actual: o.pick ? o.pick(out) : out, rules, judge: this.judge })
          score = s.score
          misses = s.misses
          reasons = s.reasons
          needsPerson = s.needsPerson
        } else {
          const why = recorded ? undefined : (await db.query('select error from runs where id = $1', [rep.runId]))[0]?.error
          misses = [`replay ended as ${rep.status}${why ? `: ${why}` : ''}`]
        }
      } catch (e) {
        misses = [String((e as Error).message)]
      }
      const details = { misses, ...(reasons ? { reasons } : {}), ...(needsPerson ? { needsPerson } : {}), status, ...(recorded ? {} : { recorded }) }
      await db.query('insert into test_results (id, tenant_id, case_id, bundle_id, run_id, score, details) values ($1,$2,$3,$4,$5,$6,$7::jsonb)', [newId('tr'), tenantId, c.id, bundleId, runId ?? null, score, (await recording(db, tenantId)).json(details)])
      results.push({ caseId: c.id, name: c.name, score, runId, status, misses, ...(reasons ? { reasons } : {}), ...(needsPerson ? { needsPerson } : {}), recorded })
    }
    const checked = results.filter((r) => r.status !== PURGED)
    const mean = checked.length ? checked.reduce((a, r) => a + r.score, 0) / checked.length : null
    // with cases but none that can be checked, an earlier score would no longer be true
    if (results.length) await db.query('update bundles set test_score = $2 where id = $1', [bundleId, mean])
    return { bundleId, score: mean, results }
  }

  async resultsFor(tenantId: string, bundleId: string) {
    return this.root.forTenant(tenantId).query('select r.case_id, c.name, r.score, r.details, r.run_id, r.created_at from test_results r join test_cases c on c.id = r.case_id where r.bundle_id = $1 order by r.created_at', [bundleId])
  }

  /**
   * Compares scored bundles on a workflow by overall test score, total replay cost/tokens,
   * and per-box (`node_id`) model usage, cost, and latency.
   */
  async compareBundles(tenantId: string, workflow: string, bundleIds?: string[]) {
    const db = this.root.forTenant(tenantId)
    const bundles = bundleIds?.length
      ? await db.query(
          `select b.id, b.test_score, b.created_at,
                  coalesce((select jsonb_agg(l.label order by l.label) from bundle_labels l where l.bundle_id = b.id and l.workflow = b.workflow), '[]'::jsonb) as labels
           from bundles b where b.workflow = $1 and b.id = any($2::text[]) order by b.created_at desc`,
          [workflow, bundleIds],
        )
      : await db.query(
          `select b.id, b.test_score, b.created_at,
                  coalesce((select jsonb_agg(l.label order by l.label) from bundle_labels l where l.bundle_id = b.id and l.workflow = b.workflow), '[]'::jsonb) as labels
           from bundles b where b.workflow = $1 and b.test_score is not null order by b.created_at desc limit 4`,
          [workflow],
        )

    const out: {
      bundleId: string
      labels: string[]
      score: number | null
      cases: number
      totalCostUsd: number
      totalTokensIn: number
      totalTokensOut: number
      boxes: { nodeId: string; models: string[]; runs: number; avgMs: number; costUsd: number; tokensIn: number; tokensOut: number }[]
    }[] = []

    for (const b of bundles) {
      const latest = await db.query(
        `select distinct on (r.case_id) r.case_id, r.run_id
         from test_results r where r.bundle_id = $1 and r.details->>'status' is distinct from '${PURGED}' order by r.case_id, r.created_at desc, r.id desc`,
        [b.id],
      )
      const runIds = latest.map((r) => r.run_id as string | null).filter((id): id is string => !!id)
      const boxRows = runIds.length
        ? await db.query(
            `select node_id,
                    coalesce(array_agg(distinct model) filter (where model is not null), '{}') as models,
                    count(*)::int as runs,
                    coalesce(avg(ms), 0)::float as avg_ms,
                    coalesce(sum(cost_usd), 0)::float as cost_usd,
                    coalesce(sum(tokens_in), 0)::int as tokens_in,
                    coalesce(sum(tokens_out), 0)::int as tokens_out
             from node_runs where run_id = any($1::text[]) group by node_id order by node_id`,
            [runIds],
          )
        : []

      const boxes = boxRows.map((x) => ({
        nodeId: x.node_id as string,
        models: (x.models ?? []) as string[],
        runs: Number(x.runs ?? 0),
        avgMs: Math.round(Number(x.avg_ms ?? 0)),
        costUsd: Number(x.cost_usd ?? 0),
        tokensIn: Number(x.tokens_in ?? 0),
        tokensOut: Number(x.tokens_out ?? 0),
      }))
      out.push({
        bundleId: b.id as string,
        labels: (b.labels ?? []) as string[],
        score: (b.test_score ?? null) as number | null,
        cases: latest.length,
        totalCostUsd: boxes.reduce((a, x) => a + x.costUsd, 0),
        totalTokensIn: boxes.reduce((a, x) => a + x.tokensIn, 0),
        totalTokensOut: boxes.reduce((a, x) => a + x.tokensOut, 0),
        boxes,
      })
    }
    return out
  }
}
