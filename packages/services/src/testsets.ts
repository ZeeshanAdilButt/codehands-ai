import { BadRequestError, ConflictError, NotFoundError, newId } from '@ap/core'
import { hasRedaction, privateValues, recording, workingValue } from '@ap/ports'
import type { DatabaseRoot, Replayer } from '@ap/ports'

/** Fraction of leaf values in `expected` that `actual` matches (1 = identical on every expected field). */
export function scoreOutput(expected: unknown, actual: unknown): { score: number; matched: number; total: number; misses: string[] } {
  const misses: string[] = []
  let matched = 0
  let total = 0
  const walk = (e: unknown, a: unknown, path: string) => {
    if (e !== null && typeof e === 'object') {
      if (Array.isArray(e)) {
        if (!Array.isArray(a)) { total += Math.max(1, countLeaves(e)); misses.push(path); return }
        if (a.length !== e.length) misses.push(`${path}.length`)
        total += a.length !== e.length ? 1 : 0
        e.forEach((x, i) => walk(x, a[i], `${path}[${i}]`))
        return
      }
      for (const [k, v] of Object.entries(e as Record<string, unknown>)) walk(v, (a as Record<string, unknown> | null | undefined)?.[k], path ? `${path}.${k}` : k)
      return
    }
    total++
    if (!hasRedaction(e) && JSON.stringify(e) === JSON.stringify(a)) matched++
    else misses.push(path)
  }
  const countLeaves = (v: unknown): number => (v !== null && typeof v === 'object' ? Object.values(v as object).reduce((n: number, x) => n + countLeaves(x), 0) : 1)
  walk(expected, actual, '')
  return { score: total ? matched / total : 1, matched, total, misses }
}

/**
 * Test sets. A case is a run a person marked as correct: its input, its recording and the expected
 * output. A bundle is scored by replaying every case on it (recorded outside answers, no side effects)
 * and comparing the result to the expected output.
 */
export class TestService {
  constructor(private root: DatabaseRoot, private replayer: Replayer, private executionKey?: Buffer) {}

  /** "Mark this run as correct": the run's output (or the one given) becomes the expected output. */
  async createCaseFromRun(tenantId: string, runId: string, o: { name: string; expected?: unknown; tags?: string[]; pick?: (output: any) => unknown }): Promise<string> {
    const db = this.root.forTenant(tenantId)
    const run = (await db.query('select workflow, input, output, private_output, status, mode from runs where id = $1', [runId]))[0]
    if (!run) throw new NotFoundError(`run ${runId} not found`)
    if (run.status !== 'finished') throw new ConflictError('only a finished run can become a test case')
    const output = workingValue([tenantId, runId, 'output'], run.output, run.private_output, this.executionKey)
    const expected = o.expected ?? (o.pick ? o.pick(output) : output)
    if (scoreOutput(expected, expected).total === 0) throw new BadRequestError('the expected output has no fields to compare; check what you picked from the run output')
    const safe = await recording(db, tenantId)
    const id = newId('case')
    const displayed = safe.json(expected)
    const sealed = privateValues([tenantId, id, 'expected'], expected, displayed, this.executionKey)
    await db.query('insert into test_cases (id, tenant_id, workflow, name, source_run_id, input, expected, tags, private_expected) values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9)', [id, tenantId, run.workflow, safe.text(o.name), runId, safe.json(run.input), displayed, safe.json(o.tags ?? []), sealed])
    return id
  }

  async cases(tenantId: string, workflow: string) {
    const rows = await this.root.forTenant(tenantId).query(
      `select c.id, c.name, c.source_run_id, c.tags, (select score from test_results r where r.case_id = c.id order by created_at desc limit 1) as last_score from test_cases c where c.workflow = $1 order by c.created_at`,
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
    const by: Record<string, Record<string, { score: number; misses: string[]; status: string | null; runId: string | null; at: string }>> = {}
    for (const r of results) {
      const d = (r.details ?? {}) as { misses?: string[]; status?: string }
      ;(by[r.bundle_id] ??= {})[r.case_id] = { score: r.score as number, misses: d.misses ?? [], status: d.status ?? null, runId: (r.run_id as string | null) ?? null, at: new Date(r.created_at).toISOString() }
    }
    return {
      cases: cases.map((c) => ({ id: c.id as string, name: c.name as string, sourceRunId: c.source_run_id as string | null, input: c.input, expected: c.expected, tags: c.tags as string[], createdAt: new Date(c.created_at).toISOString() })),
      bundles: bundles.map((b) => ({ id: b.id as string, createdAt: new Date(b.created_at).toISOString(), testScore: b.test_score as number | null, codeRef: b.code_ref as string | null, labels: b.labels as string[] })),
      results: by,
    }
  }

  /** Replay every case on a bundle and store the scores. `pick` selects the part of the run output to compare. */
  async scoreBundle(tenantId: string, workflow: string, bundleId: string, o: { pick?: (output: any) => unknown } = {}) {
    const db = this.root.forTenant(tenantId)
    const cases = await db.query('select id, name, source_run_id, expected, private_expected from test_cases where workflow = $1', [workflow])
    const results: { caseId: string; name: string; score: number; runId?: string; status: string; misses: string[] }[] = []
    for (const c of cases) {
      let score = 0
      let misses: string[] = ['replay did not finish']
      let runId: string | undefined
      let status = 'error'
      try {
        const rep = await this.replayer.replay({ tenantId, sourceRunId: c.source_run_id, bundleId, useBundlePrompts: true, allowLiveModel: true })
        runId = rep.runId
        status = rep.status
        if (rep.status === 'finished') {
          const [row] = await db.query('select output, private_output from runs where id = $1', [rep.runId])
          const out = workingValue([tenantId, rep.runId, 'output'], row.output, row.private_output, this.executionKey)
          const expected = workingValue([tenantId, c.id, 'expected'], c.expected, c.private_expected, this.executionKey)
          const s = scoreOutput(expected, o.pick ? o.pick(out) : out)
          score = s.score
          misses = s.misses
        } else misses = [`replay ended as ${rep.status}`]
      } catch (e) {
        misses = [String((e as Error).message)]
      }
      await db.query('insert into test_results (id, tenant_id, case_id, bundle_id, run_id, score, details) values ($1,$2,$3,$4,$5,$6,$7::jsonb)', [newId('tr'), tenantId, c.id, bundleId, runId ?? null, score, (await recording(db, tenantId)).json({ misses, status })])
      results.push({ caseId: c.id, name: c.name, score, runId, status, misses })
    }
    const mean = results.length ? results.reduce((a, r) => a + r.score, 0) / results.length : null
    if (mean !== null) await db.query('update bundles set test_score = $2 where id = $1', [bundleId, mean])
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
         from test_results r where r.bundle_id = $1 order by r.case_id, r.created_at desc, r.id desc`,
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
