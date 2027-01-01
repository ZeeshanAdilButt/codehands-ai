import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { ALERT_TYPES, MARKS, MARK_REASONS } from '@ap/quality'
import type { Platform } from './platform.ts'
import { HttpError } from './context.ts'

/** What the quality routes borrow from the main app. Who may call each route is decided by the guard (`permissions.ts`), not here. */
export interface RouteKit<E extends { Variables: { tenant: string; role: string; actor: string } }> {
  t: (c: Context<E>) => string
  json: <T>(c: Context<E>, schema: z.ZodType<T>) => Promise<T>
  HttpError: new (status: 400 | 401 | 403 | 404 | 409 | 429 | 503, message: string) => Error
}

const Channel = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('console') }),
  z.object({ kind: z.literal('email'), to: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal('slack'), url: z.string().optional() }),
])

/** What a judge version is made of. `readVersion` in @ap/quality says which parts go together. */
const JudgeVersionBody = z.object({
  prompt: z.string().min(1).optional(),
  checks: z.array(z.object({ id: z.string(), question: z.string(), must: z.boolean().optional(), origin: z.enum(['person', 'model']).optional() })).optional(),
  passages: z.string().optional(), text: z.string().optional(), about: z.string().nullable().optional(), as: z.string().optional(),
  model: z.string().min(1).optional(), otherModels: z.array(z.string().min(1)).optional(), votes: z.number().int().optional(), minConfidence: z.number().optional(),
  examples: z.number().int().optional(), draft: z.boolean().optional(),
})

/**
 * Routes for judges, prompt proposals, failure clusters, alerts, schedules and cost. Documented in docs/api.md.
 * Who may call what: see `permissions.ts` (`quality.*`, `alerts.write`, `schedules.tick`, and the prompt permissions for proposals).
 */
export function mountQuality<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: RouteKit<E>) {
  const q = p.quality
  const { t, json } = k
  const days = (c: Context<E>, d: number) => Number(c.req.query('days') ?? d)

  // ---- AI judges ----
  app.get('/v1/judges', async (c) => c.json(await q.judges.list(t(c), c.req.query('workflow'))))
  app.get('/v1/judges/warnings', async (c) => c.json(await q.judges.warnings(t(c))))
  app.post('/v1/judges', async (c) => {
    const b = await json(c, JudgeVersionBody.omit({ draft: true }).extend({ workflow: z.string(), nodeId: z.string(), name: z.string().min(1), model: z.string(), minAgreement: z.number().min(0).max(1).optional(), minSamples: z.number().int().min(1).optional() }))
    return c.json({ id: await q.judges.create(t(c), { ...b, by: c.get('actor') }) }, 201)
  })
  app.get('/v1/judges/:id', async (c) => c.json(await q.judges.get(t(c), c.req.param('id'))))
  app.post('/v1/judges/:id/versions', async (c) => {
    return c.json(await q.judges.createVersion(t(c), c.req.param('id'), await json(c, JudgeVersionBody), c.get('actor')), 201)
  })
  app.post('/v1/judges/:id/versions/:version/use', async (c) => {
    const version = Number(c.req.param('version'))
    if (!Number.isInteger(version)) throw new k.HttpError(400, 'the version must be a whole number')
    const b = await json(c, z.object({ reason: z.string().optional() }))
    return c.json(await q.judges.useVersion(t(c), c.req.param('id'), version, { ...b, by: c.get('actor') }))
  })
  app.post('/v1/judges/:id/compare-versions', async (c) => {
    const b = await json(c, z.object({ a: z.number().int().optional(), b: z.number().int().optional(), limit: z.number().int().min(1).max(1000).optional() }))
    return c.json(await q.judges.compareVersions(t(c), c.req.param('id'), b))
  })
  app.post('/v1/judges/:id/compare-runs', async (c) => {
    const b = await json(c, z.object({ runA: z.string(), runB: z.string(), version: z.number().int().optional() }))
    return c.json(await q.judges.compare(t(c), c.req.param('id'), b.runA, b.runB, b))
  })
  app.get('/v1/judges/:id/verdicts', async (c) => {
    const [version, limit] = [c.req.query('version'), c.req.query('limit')].map((x) => (x === undefined ? undefined : Number(x)))
    if ([version, limit].some((x) => x !== undefined && !Number.isInteger(x))) throw new k.HttpError(400, 'version and limit must be whole numbers')
    return c.json(await q.judges.verdicts(t(c), c.req.param('id'), { runId: c.req.query('runId'), version, limit: Math.min(Math.max(limit ?? 50, 1), 500) }))
  })
  app.get('/v1/judges/:id/people', async (c) => c.json(await q.judges.peopleAgreement(t(c), c.req.param('id'))))
  app.post('/v1/judges/:id/grade', async (c) => {
    const b = await json(c, z.object({ runId: z.string(), version: z.number().int().optional(), force: z.boolean().optional() }))
    return c.json(await q.judges.grade(t(c), c.req.param('id'), b.runId, b))
  })
  app.post('/v1/judges/:id/calibrate', async (c) => {
    const b = await json(c, z.object({ version: z.number().int().optional(), limit: z.number().int().min(1).max(1000).optional() }))
    return c.json(await q.judges.calibrate(t(c), c.req.param('id'), b))
  })
  app.get('/v1/judges/:id/calibrations', async (c) => c.json(await q.judges.calibrations(t(c), c.req.param('id'))))
  app.get('/v1/runs/:id/human-label', async (c) => c.json(await q.judges.getHumanLabel(t(c), c.req.param('id'), { nodeId: c.req.query('nodeId'), by: c.get('actor') })))
  app.put('/v1/runs/:id/human-label', async (c) => {
    const b = await json(c, z.object({ label: z.enum(MARKS), nodeId: z.string().optional(), note: z.string().optional(), reasons: z.array(z.enum(MARK_REASONS)).optional() }))
    await q.judges.setHumanLabel(t(c), c.req.param('id'), b.label, { nodeId: b.nodeId, note: b.note, reasons: b.reasons, by: c.get('actor') })
    return c.json({ ok: true })
  })

  // ---- learning from corrections and fail labels: the result is a proposed memory, approved on the Memory screen ----
  app.get('/v1/memory-suggestions', async (c) => c.json(await q.learning.list(t(c))))
  app.post('/v1/memory-suggestions', async (c) => {
    const b = await json(c, z.object({ workflow: z.string(), nodeId: z.string(), model: z.string() }))
    return c.json(await q.learning.suggest(t(c), { ...b, by: c.get('actor') }), 201)
  })

  // ---- prompt improvement proposals ----
  app.post('/v1/workflows/:name/prompt-proposals', async (c) => {
    const b = await json(c, z.object({ key: z.string(), model: z.string(), bundleId: z.string().optional(), maxFailures: z.number().int().min(1).max(50).optional(), pick: z.string().optional() }))
    return c.json(await q.proposals.propose(t(c), { workflow: c.req.param('name'), ...b, by: c.get('actor') }), 201)
  })
  app.get('/v1/prompt-proposals', async (c) => c.json(await q.proposals.list(t(c), { workflow: c.req.query('workflow'), status: c.req.query('status') })))
  app.get('/v1/prompt-proposals/:id', async (c) => {
    const r = await q.proposals.get(t(c), c.req.param('id'))
    if (!r) throw new k.HttpError(404, 'proposal not found')
    return c.json(r)
  })
  app.post('/v1/prompt-proposals/:id/approve', async (c) => {
    const b = await json(c, z.object({ note: z.string().optional() }))
    return c.json(await q.proposals.approve(t(c), c.req.param('id'), c.get('actor'), b.note))
  })
  app.post('/v1/prompt-proposals/:id/reject', async (c) => {
    await q.proposals.reject(t(c), c.req.param('id'), c.get('actor'))
    return c.json({ ok: true })
  })

  // ---- failure clusters ----
  app.get('/v1/workflows/:name/failure-clusters', async (c) => c.json(await q.clusters.clusters(t(c), { workflow: c.req.param('name'), days: days(c, 14), examples: Number(c.req.query('examples') ?? 3), limit: Number(c.req.query('limit') ?? 50) })))

  // ---- alerts ----
  app.get('/v1/alert-rules', async (c) => c.json(await q.alerts.rules(t(c))))
  app.post('/v1/alert-rules', async (c) => {
    const b = await json(c, z.object({ workflow: z.string().optional(), type: z.enum(ALERT_TYPES), params: z.record(z.string(), z.number()).optional(), channels: z.array(Channel).optional(), autoRollback: z.boolean().optional(), cooldownMinutes: z.number().int().min(1).optional(), enabled: z.boolean().optional() }))
    return c.json({ id: await q.alerts.createRule(t(c), { ...b, by: c.get('actor') }) }, 201)
  })
  app.put('/v1/alert-rules/:id', async (c) => {
    const b = await json(c, z.object({ workflow: z.string().optional(), params: z.record(z.string(), z.number()).optional(), channels: z.array(Channel).optional(), autoRollback: z.boolean().optional(), cooldownMinutes: z.number().int().min(1).optional(), enabled: z.boolean().optional() }))
    await q.alerts.updateRule(t(c), c.req.param('id'), b)
    return c.json({ ok: true })
  })
  app.delete('/v1/alert-rules/:id', async (c) => {
    await q.alerts.removeRule(t(c), c.req.param('id'))
    return c.json({ ok: true })
  })
  app.get('/v1/alerts', async (c) => {
    const limit = Number(c.req.query('limit') ?? 100)
    if (!Number.isFinite(limit)) throw new HttpError(400, 'limit must be a number')
    return c.json(await q.alerts.list(t(c), { open: c.req.query('open') === 'true', limit: Math.min(Math.max(Math.trunc(limit), 1), 500) }))
  })
  app.post('/v1/alerts/evaluate', async (c) => {
    return c.json(await q.alerts.evaluate(t(c)))
  })
  app.post('/v1/alerts/:id/ack', async (c) => {
    await q.alerts.acknowledge(t(c), c.req.param('id'))
    return c.json({ ok: true })
  })

  // ---- schedules ----
  const Schedule = z.object({
    workflow: z.string(), name: z.string().min(1), cron: z.string().optional(), intervalSeconds: z.number().int().optional(), timezone: z.string().optional(), input: z.unknown().optional(),
    customer: z.string().optional(), missedPolicy: z.enum(['skip', 'run_one', 'catch_up']).optional(), maxCatchUp: z.number().int().min(1).max(500).optional(),
  })
  app.get('/v1/schedules', async (c) => c.json(await q.schedules.list(t(c), c.req.query('workflow'))))
  app.post('/v1/schedules/preview', async (c) => {
    const b = await json(c, z.object({ cron: z.string().optional(), intervalSeconds: z.number().int().optional(), timezone: z.string().optional(), count: z.number().int().min(1).max(50).optional() }))
    return c.json({ next: q.schedules.preview(b) })
  })
  app.post('/v1/schedules/tick', async (c) => {
    return c.json(await q.schedules.tick({ tenantId: t(c) }))
  })
  app.post('/v1/schedules', async (c) => {
    return c.json(await q.schedules.create(t(c), { ...(await json(c, Schedule)), by: c.get('actor') }), 201)
  })
  app.get('/v1/schedules/:id', async (c) => c.json(await q.schedules.get(t(c), c.req.param('id'))))
  app.patch('/v1/schedules/:id', async (c) => {
    await q.schedules.update(t(c), c.req.param('id'), await json(c, Schedule.omit({ workflow: true }).partial()))
    return c.json({ ok: true })
  })
  app.post('/v1/schedules/:id/pause', async (c) => {
    return c.json(await q.schedules.setPaused(t(c), c.req.param('id'), true))
  })
  app.post('/v1/schedules/:id/resume', async (c) => {
    return c.json(await q.schedules.setPaused(t(c), c.req.param('id'), false))
  })
  app.delete('/v1/schedules/:id', async (c) => {
    await q.schedules.remove(t(c), c.req.param('id'))
    return c.json({ ok: true })
  })

  // ---- cost ----
  app.get('/v1/cost/dashboard', async (c) =>
    c.json(await q.costs.dashboard(t(c), {
      from: c.req.query('from') ? new Date(c.req.query('from')!) : undefined, to: c.req.query('to') ? new Date(c.req.query('to')!) : undefined,
      workflow: c.req.query('workflow'), customer: c.req.query('customer'), includeReplays: c.req.query('replays') === 'true',
    })),
  )
  app.get('/v1/cost/budgets', async (c) => c.json(await q.costs.budgetStatus(t(c))))
  app.put('/v1/cost/budgets', async (c) => {
    const b = await json(c, z.object({ scope: z.enum(['tenant', 'workflow', 'client']), scopeRef: z.string().optional(), period: z.enum(['day', 'month']), maxCostUsd: z.number(), warnPercent: z.number().int().optional() }))
    return c.json({ id: await q.costs.setBudget(t(c), b) })
  })
  app.delete('/v1/cost/budgets/:id', async (c) => {
    await q.costs.removeBudget(t(c), c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/v1/workflows/:name/cost-estimate', async (c) => {
    const b = await json(c, z.object({ runsPerDay: z.number().positive().optional(), model: z.string().optional(), prices: z.record(z.string(), z.object({ inputPerMTok: z.number(), outputPerMTok: z.number() })).optional(), caseIds: z.array(z.string()).optional() }))
    return c.json(await q.costs.estimate(t(c), { workflow: c.req.param('name'), ...b }))
  })
}
