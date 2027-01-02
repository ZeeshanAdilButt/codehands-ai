import { categories, recordingPolicy, scopedDocuments } from '@ap/ports'
import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { routePath } from 'hono/route'
import { z, ZodError } from 'zod'
import { BadRequestError, newId, PlatformError, type ComponentDef, modelCapabilitySchema, parseWorkflow, parseWorkflowYaml, portsOf, irToGraph } from '@ap/core'
import { CompileError, analyzeWorkflow, fieldOrders, toJson } from '@ap/runtime'
import { cors } from 'hono/cors'
import { bodyLimit } from 'hono/body-limit'
import { AuthError, BUNDLE_LABELS, can, runDocument, safeEqual } from '@ap/services'
import { QualityError } from '@ap/quality'
import { verifySlackSignature } from '@ap/connectors'
import type { Platform } from './platform.ts'
import type { BlueprintRegistry } from '@ap/blueprints'
import { prepareBuildJobs } from './builder.ts'
import { CONNECTOR_LIBRARY, DOCUMENT_INPUTS, kindOf } from './connector-library.ts'
import { mountQuality } from './quality-routes.ts'
import { mountReviewNotices } from './notice-routes.ts'
import { mountCustomers } from './customer-routes.ts'
import { mountKnowledge } from './knowledge-routes.ts'
import { mountAssistants } from './assistant-routes.ts'
import { mountKeys } from './key-routes.ts'
import { mountExternal } from './external-routes.ts'
import { mountData } from './data-routes.ts'
import { mountConnectionSetup } from './connections-routes.ts'
import { ImportBody, importYaml } from './workflow-import.ts'
import { mountVersionFiles } from './version-files.ts'
import { HttpError, type Env } from './context.ts'
import { installAuth } from './auth.ts'
import { metricsReader } from './metrics.ts'
import { refreshGuestSamples } from './demo.ts'
import { bindOAuthState, registerAccountRoutes, requireSameBrowser } from './account-routes.ts'
import { registerClientRoutes } from './client-routes.ts'
import { mountHumanRoutes } from './human-routes.ts'
import { schemaState } from './schema.ts'
import { PracticeBody, onlyStandIns, practice } from './practice.ts'

export { HttpError } from './context.ts'

const Label = z.enum(BUNDLE_LABELS)
const STATUS = { not_found: 404, conflict: 409, bad_request: 400 } as const
const Query = {
  limit: z.coerce.number().int().min(1).max(500).default(50),
  after: z.coerce.number().int().min(0).default(0),
}

/**
 * The control API: everything the prototype's screens need. Plain JSON over HTTP.
 *
 * Who may call what lives in `permissions.ts` (one gate per route) and `auth.ts` (the guard that runs first).
 * People sign in with a session (cookie or `Authorization: Bearer jfs_...`); machines may use the shared key
 * `AP_API_KEY` with `x-tenant-id` and an optional `x-role`. See docs/accounts.md and docs/api.md.
 */
/** The exits of a component for the palette. A function of the config is tried with an empty config; if it cannot answer, the UI must ask per box. */
function staticPorts(d: ComponentDef): string[] | null {
  if (typeof d.ports !== 'function') return d.ports ?? ['default']
  try {
    return portsOf(d, d.config.safeParse({}).data ?? {}) ?? null
  } catch {
    return null
  }
}

/**
 * Where the API listens. The roles come from headers, so without a key it only listens on this machine;
 * listening on other addresses needs `AP_API_KEY`.
 */
export function resolveBindHost(host: string | undefined, apiKey: string | undefined): string {
  const h = host ?? '127.0.0.1'
  const local = h === '127.0.0.1' || h === 'localhost' || h === '::1'
  if (!local && !apiKey) throw new Error(`refusing to listen on ${h} without AP_API_KEY: anyone who can reach the port could claim any role`)
  return h
}

/** One read-only call per connection kind for the Test button. `null`: nothing safe to call. */
const PROBES: Record<string, string | null> = { gmail: '/users/me/profile', hubspot: '/crm/v3/objects/contacts?limit=1', 'business-central': '/companies', smtp: null, odoo: null, slack: '/auth.test' }

export interface AppOptions {
  /** Shared machine key. Defaults to AP_API_KEY. */
  apiKey?: string
  /** Browser origins allowed to send the session cookie (the console in development). Defaults to AP_CORS_ORIGINS, comma separated. */
  corsOrigins?: string[]
  /** When set, first-run setup needs this value. Defaults to AP_SETUP_TOKEN. */
  setupToken?: string
  cookieSecure?: boolean
  /** What a scrape of /metrics must send. Defaults to AP_METRICS_TOKEN; without one there is no /metrics. */
  metricsToken?: string
  metricsTimeoutMs?: number
  /**
   * The desktop app: Google sends the person back in their own browser, not in the app window that started. So the
   * Gmail callback answers with a page of its own, and does not ask for the cookie that window holds.
   */
  oauthDonePage?: boolean
  /** Adds routes to the app (the console's /api). Their gates go in with `registerRoutes` before the app is created. */
  mount?: (app: Hono<Env>) => void
  /** The blueprint library (ready-made workflows); the builder's interview starts from the closest one. */
  blueprints?: BlueprintRegistry
}

/** Documents a browser may show in place. No HTML and no SVG: they can carry script. */
const SHOWN_DOCUMENTS = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain'])
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
/** A page with one sentence and nothing to run: the end of a sign-in that happened outside the app window. */
function donePage(c: Context<any>, text: string) {
  c.header('content-security-policy', "default-src 'none'")
  c.header('cache-control', 'no-store')
  return c.html(`<!doctype html><meta charset="utf-8"><title>Code Hands AI</title><p>${escapeHtml(text)}</p>`)
}

/**
 * What a log line says about a request. The route as it is registered, never the address that was called: tokens
 * travel in paths and queries (invitations, OAuth). Nothing from the body or the headers but the workspace.
 */
export function requestFields(c: Context<any>, error: unknown, status: number, route = routePath(c)) {
  const tenant = c.get('tenant') as string | undefined
  const run = (c.get('runId') as string | undefined) ?? (/\/runs\/:id/.test(route) ? c.req.param('id') : undefined)
  return { requestId: c.get('requestId') as string | undefined, workspace: tenant || undefined, run, route: `${c.req.method} ${route}`, status, error }
}

/** Calls that only ask whether the process is up, or read its numbers, many times a minute. */
const UNLOGGED = new Set(['/healthz', '/readyz', '/metrics'])

export function createApp(p: Platform, o: AppOptions = {}) {
  const app = new Hono<Env>()
  const s = p.services
  const apiKey = o.apiKey ?? process.env.AP_API_KEY
  const origins = o.corsOrigins ?? (process.env.AP_CORS_ORIGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean)

  app.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status)
    if (e instanceof AuthError) {
      if (e.status === 429) {
        c.set('logged', true)
        p.log.warn('sign-in refused', requestFields(c, e, 429))
      }
      return c.json({ error: e.message, code: e.code }, e.status)
    }
    if (e instanceof QualityError) return c.json({ error: e.message }, e.status)
    if (e instanceof QualityError) return c.json({ error: e.message }, e.status)
    if (e instanceof ZodError) return c.json({ error: 'bad request', issues: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) }, 400)
    if (e instanceof CompileError) return c.json({ error: 'workflow does not compile', errors: e.errors, warnings: e.warnings }, 400)
    if (e instanceof PlatformError) return c.json({ error: e.message, ...(e.details ? { errors: e.details } : {}) }, STATUS[e.kind])
    const msg = String((e as Error).message ?? e)
    c.set('logged', true)
    p.log.error('request failed', requestFields(c, e, 500))
    // another product's key is not told the words of an error of the server: they are in the log under this id
    if (new URL(c.req.url).pathname.startsWith('/v1/x/')) return c.json({ error: 'The server could not do this. Give the request id to the people who run it.', requestId: c.get('requestId') }, 500)
    return c.json({ error: msg, requestId: c.get('requestId') }, 500)
  })

  // An id of our own on every call, given back in X-Request-Id, so a person's report can be found in the log. The header
  // of an incoming request is left alone: a webhook sender's X-Request-Id is what stops its retry becoming a second run.
  app.use('*', async (c, next) => {
    c.set('requestId', newId('req'))
    const started = Date.now()
    await next()
    c.res.headers.set('x-request-id', c.get('requestId'))
    const ms = Date.now() - started
    const changes = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)
    if (c.get('logged') || UNLOGGED.has(c.req.path) || !(changes || c.res.status >= 400 || ms > 2000)) return
    // the route as registered, never the address that was called (see requestFields)
    const route = c.req.matchedRoutes.find((r) => r.method !== 'ALL' && !r.path.includes('*'))?.path ?? '(no route)'
    p.log.info('request', { ...requestFields(c, undefined, c.res.status, route), ms })
  })

  // CORS first, so a preflight never reaches the guard
  if (origins.length) app.use('/v1/*', cors({ origin: origins, credentials: true, allowHeaders: ['content-type', 'authorization', 'x-tenant-id', 'x-role', 'x-actor', 'idempotency-key'], allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }))

  // A body is read into memory, so it has a limit: small where anyone may post, larger behind a sign-in.
  const limit = (mb: number) => bodyLimit({ maxSize: mb * 1024 * 1024, onError: (c) => c.json({ error: `the request body is larger than ${mb} MB` }, 413) })
  const anyones = limit(1)
  const signedIn = limit(25)
  app.use('/hr/*', anyones)
  app.use('/hooks/*', anyones)

  /** Liveness: the process answers. */
  app.get('/healthz', (c) => c.json({ ok: true }))
  // reviews answered from an email link: public paths, checked by their own signature, off until an owner turns them on
  mountHumanRoutes(app, p)
  /** Readiness: the database answers and every migration is applied. Load balancers and `docker compose` use this. */
  app.get('/readyz', async (c) => {
    try {
      await p.root.query('select 1')
      const s = await schemaState(p.root)
      const newer = s.unknown.map((m) => m.id)
      if (s.missing.length || s.missingQuality.length || s.breaking.length) {
        return c.json({ ok: false, database: 'up', missingMigrations: s.missing, ...(s.missingQuality.length ? { missingQualityMigrations: s.missingQuality } : {}), ...(newer.length ? { newerDatabase: newer } : {}) }, 503)
      }
      return c.json({ ok: true, database: 'up', migrations: s.applied, ...(newer.length ? { newerDatabase: newer } : {}) })
    } catch {
      return c.json({ ok: false, database: 'down' }, 503)
    }
  })

  // numbers for monitoring, outside /v1: its own token, and without one it is not there (the console's page included)
  const metricsToken = o.metricsToken ?? process.env.AP_METRICS_TOKEN
  const metrics = metricsReader(p.root, { timeoutMs: o.metricsTimeoutMs })
  app.get('/metrics', async (c) => {
    if (!metricsToken) return c.json({ error: 'not found' }, 404)
    const given = c.req.header('authorization')?.replace(/^Bearer /, '') ?? ''
    if (!safeEqual(given, metricsToken)) return c.json({ error: 'send the metrics token' }, 401)
    return c.body(await metrics(), 200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
  })

  installAuth(app, p.accounts, { apiKey, trustedOrigins: origins, sourceToken: (tenant, source, token) => s.ingress.sourceTokenMatches(tenant, source, token) })
  // after the guard, so an unknown caller is turned away from a protected route without its body being read
  app.use('/v1/*', (c, next) => (/^\/v1\/(auth|ingress\/slack)\//.test(c.req.path) ? anyones : signedIn)(c, next))
  // the console's own routes (/api, mounted below) read bodies into memory too, so they have the same limit as the rest of what a signed-in caller sends
  app.use('/api/*', signedIn)
  registerAccountRoutes(app, { accounts: p.accounts, oauth: p.oauth, consoleUrl: p.consoleUrl, setupToken: o.setupToken ?? process.env.AP_SETUP_TOKEN, cookieSecure: o.cookieSecure, trustedOrigins: origins, onGuest: () => refreshGuestSamples(p).catch((error) => p.log.warn('the sample data for guests was not renewed', { error })) })
  registerClientRoutes(app, p)

  const t = (c: Context<Env>) => c.get('tenant')
  /** Says which run a call started (or was deduped to). */
  const accepted = <T extends { runId?: string; deduped?: boolean }>(c: Context<Env>, workspace: string, result: T): T => {
    if (result.runId) {
      c.set('runId', result.runId)
      p.log.info('run accepted', { requestId: c.get('requestId'), workspace, run: result.runId, deduped: result.deduped })
    }
    return result
  }
  const json = async <T>(c: Context<Env>, schema: z.ZodType<T>): Promise<T> => schema.parse(await c.req.json().catch(() => ({})))

  // ---- Components and workflows (Workflows and Builder screens) ----
  app.get('/v1/components', (c) =>
    c.json(
      p.registry.scoped(t(c)).list().map((d) => ({
        name: d.name, kind: d.kind, description: d.description ?? '',
        ports: staticPorts(d),
        portsFromConfig: typeof d.ports === 'function', prompts: d.prompts ?? [], tools: d.tools ?? [], connections: d.connections ?? [],
        config: toJson(d.config, 'input'), input: toJson(d.input, 'input'), output: toJson(d.output, 'output'),
      })),
    ),
  )

  /** Where a component is used: every workflow label that has a box of it. Shown before a shared component is edited. */
  app.get('/v1/components/:folder/:name/usage', async (c) => c.json(await s.deployments.usage(t(c), `${c.req.param('folder')}/${c.req.param('name')}`)))
  // The blueprint library: ready-made workflows by business type. The builder's interview starts from the closest one.
  const blueprintCard = (b: import('@ap/blueprints').Blueprint) => ({ name: b.meta.name, title: b.meta.title, summary: b.meta.summary, problem: b.meta.problem, businessTypes: b.meta.business_types, tags: b.meta.tags, componentsUsed: b.componentsUsed, systems: b.meta.systems, peopleInTheLoop: b.meta.people_in_the_loop, interview: b.meta.interview, cases: b.cases.length })
  app.get('/v1/blueprints', (c) => {
    if (!o.blueprints) return c.json([])
    const uses = c.req.query('uses')
    const hits = o.blueprints.search({ text: c.req.query('q') || undefined, businessType: c.req.query('businessType') || undefined, uses: uses ? uses.split(',').map((x) => x.trim()).filter(Boolean) : undefined })
    return c.json(hits.map((h) => ({ ...blueprintCard(h.blueprint), score: h.score, why: h.why })))
  })
  app.get('/v1/blueprints/:name', (c) => {
    const b = o.blueprints?.get(c.req.param('name'))
    if (!b) throw new HttpError(404, 'blueprint not found')
    return c.json({ ...blueprintCard(b), workflow: b.workflowYaml, prompts: b.prompts })
  })

  app.get('/v1/workflows', async (c) => {
    const bundles = await s.deployments.list(t(c))
    const names = [...new Set(bundles.map((b) => b.workflow))]
    const out = []
    for (const name of names) {
      const labels = await s.deployments.labels(t(c), name)
      if (!Object.keys(labels).length) continue // historical bundles remain after workflow removal
      out.push({ name, labels, bundles: bundles.filter((b) => b.workflow === name).length, summary: await s.monitoring.workflowSummary(t(c), name) })
    }
    return c.json(out)
  })

  app.get('/v1/workflows/:name', async (c) => {
    const name = c.req.param('name')
    const labels = await s.deployments.labels(t(c), name)
    const pick = labels[c.req.query('label') ?? 'live'] ?? labels.draft ?? Object.values(labels)[0]
    if (!pick) throw new HttpError(404, `workflow ${name} not found`)
    const b = (await s.deployments.get(t(c), pick.bundleId))!
    const a = analyzeWorkflow(b.ir, await p.componentsOf(t(c), b))
    return c.json({ name, bundle: { id: b.id, createdAt: b.createdAt, testScore: b.testScore, codeRef: b.codeRef }, labels, ir: b.ir, tuning: b.tuning, diagnostics: { errors: a.errors, warnings: a.warnings, needsCode: a.missing } })
  })

  /** The canvas picture of one deployment: `?bundle=` by id, else the deployment on `?label=`. */
  app.get('/v1/workflows/:name/graph', async (c) => {
    const name = c.req.param('name')
    const labels = await s.deployments.labels(t(c), name)
    const id = c.req.query('bundle') ?? (labels[c.req.query('label') ?? 'live'] ?? labels.draft ?? Object.values(labels)[0])?.bundleId
    const b = id ? await s.deployments.get(t(c), id) : undefined
    if (!b) throw new HttpError(404, 'That deployment was not found.')
    const boxes = await p.componentsOf(t(c), b)
    return c.json({ name, bundleId: b.id, graph: irToGraph(b.ir, boxes), fields: fieldOrders(b.ir, boxes), ir: b.ir, check: { errors: analyzeWorkflow(b.ir, boxes).errors.map((text) => ({ text })) } })
  })

  /** Check a draft workflow without saving it: every mapping type error, missing component and unreachable box. */
  app.post('/v1/workflows/validate', async (c) => {
    const b = await json(c, z.object({ yaml: z.string().optional(), ir: z.unknown().optional() }))
    const ir = b.yaml ? parseWorkflowYaml(b.yaml) : parseWorkflow(b.ir)
    const boxes = p.registry.scoped(t(c))
    const a = analyzeWorkflow(ir, boxes)
    return c.json({ ok: a.errors.length === 0, errors: a.errors, warnings: a.warnings, needsCode: a.missing, buildJobs: prepareBuildJobs(ir, boxes) })
  })

  /** Builder stub: boxes with no component yet, each with its contract. Prepares only; nothing is built. */
  app.get('/v1/workflows/:name/needs-code', async (c) => {
    const labels = await s.deployments.labels(t(c), c.req.param('name'))
    const pick = labels[c.req.query('label') ?? 'draft'] ?? Object.values(labels)[0]
    if (!pick) throw new HttpError(404, 'workflow not found')
    const b = (await s.deployments.get(t(c), pick.bundleId))!
    return c.json(prepareBuildJobs(b.ir, await p.componentsOf(t(c), b)))
  })

  // ---- Deployments ----
  /** The box drawer's Runs tab. */
  app.get('/v1/workflows/:name/boxes/:nodeId/runs', async (c) => c.json(await s.runs.boxHistory(t(c), c.req.param('name'), c.req.param('nodeId'), Query.limit.parse(c.req.query('limit')))))

  /** Version compare: boxes, arrows, per-box settings and prompt texts between two bundles. */
  app.get('/v1/workflows/:name/compare', async (c) => {
    const q = z.object({ from: z.string(), to: z.string() }).parse({ from: c.req.query('from'), to: c.req.query('to') })
    return c.json(await s.deployments.compare(t(c), c.req.param('name'), q.from, q.to))
  })

  app.get('/v1/workflows/:name/deployments', async (c) => {
    const name = c.req.param('name')
    const history = await p.root.forTenant(t(c)).query('select label, bundle_id, previous_bundle_id, by, at, kind from label_history where workflow = $1 order by id desc limit 50', [name])
    return c.json({ labels: await s.deployments.labels(t(c), name), bundles: (await s.deployments.list(t(c), name)).map((b) => ({ id: b.id, createdAt: b.createdAt, createdBy: b.createdBy, codeRef: b.codeRef, testScore: b.testScore, labels: b.labels, promptVersions: b.tuning.prompts })), history })
  })

  app.post('/v1/workflows/:name/bundles', async (c) => {
    const name = c.req.param('name')
    const b = await json(c, z.object({
      yaml: z.string().optional(), baseBundleId: z.string().optional(),
      prompts: z.record(z.string(), z.string()).optional(), nodeConfig: z.record(z.string(), z.record(z.string(), z.unknown())).optional(), codeRef: z.string().optional(),
      // a workflow exported from another computer comes with its prompt texts (see workflow-import.ts)
      promptTexts: z.unknown().optional(), replacePrompts: z.unknown().optional(), models: z.unknown().optional(),
    }))
    if (b.yaml && b.promptTexts !== undefined) {
      const r = await importYaml(p, t(c), name, ImportBody.parse(b), { by: c.get('actor'), canWriteModels: can(c.get('role'), 'models.write') })
      if (r.promptConflicts) return c.json({ error: `These prompts were changed here and differ from the file: ${r.promptConflicts.join(', ')}. Import again with replacePrompts to take the file's text.`, promptConflicts: r.promptConflicts }, 409)
      return c.json(r, 201)
    }
    if (b.yaml) {
      const ir = parseWorkflowYaml(b.yaml)
      if (ir.workflow !== name) throw new HttpError(400, `the file is for workflow "${ir.workflow}", not "${name}"`)
      // new wiring brings no code: its custom boxes keep the code of the version it changes
      const labels = await s.deployments.labels(t(c), name)
      const before = labels.draft ?? labels.live
      const code = before && (await s.deployments.get(t(c), before.bundleId))?.code
      const nb = await s.deployments.createBundle(t(c), { workflow: name, ir, codeRef: b.codeRef, code, by: c.get('actor') })
      await s.deployments.setLabel(t(c), name, 'draft', nb.id, { by: c.get('actor') })
      return c.json({ id: nb.id }, 201)
    }
    if (b.baseBundleId) {
      const nb = await s.deployments.retune(t(c), b.baseBundleId, { prompts: b.prompts, nodeConfig: b.nodeConfig }, c.get('actor'))
      await s.deployments.setLabel(t(c), name, 'draft', nb.id, { by: c.get('actor') })
      return c.json({ id: nb.id }, 201)
    }
    throw new HttpError(400, 'send "yaml" for new wiring, or "baseBundleId" with prompt or setting changes')
  })

  app.post('/v1/workflows/:name/labels', async (c) => {
    const b = await json(c, z.object({ label: Label, bundleId: z.string(), minScore: z.number().optional(), splitPercent: z.number().int().min(1).max(100).optional() }))
    // builders may use draft and staging; a canary takes a share of live runs, so it needs an owner like live does
    if ((b.label === 'live' || b.label === 'canary') && !can(c.get('role'), 'live.promote')) throw new HttpError(403, 'only an agency owner can put a bundle on live traffic (live or canary)')
    await s.deployments.promote(t(c), c.req.param('name'), b.bundleId, b.label, { by: c.get('actor'), minScore: b.minScore, splitPercent: b.splitPercent })
    return c.json({ ok: true })
  })

  app.post('/v1/workflows/:name/rollback', async (c) => {
    const b = await json(c, z.object({ label: Label.default('live') }))
    return c.json({ bundleId: await s.deployments.rollback(t(c), c.req.param('name'), b.label, c.get('actor')) })
  })

  // ---- Runs ----
  app.get('/v1/runs', async (c) => c.json(await s.runs.list(t(c), { workflow: c.req.query('workflow'), status: c.req.query('status'), mode: c.req.query('mode'), limit: Query.limit.parse(c.req.query('limit')) })))
  /** The Runs screen: filters, paging, counts per status, filter choices and failures grouped by cause. */
  app.get('/v1/run-list', async (c) => {
    const q = c.req.query()
    const num = (name: string, v: string | undefined) => {
      if (v === undefined || v === '') return undefined
      const n = Number(v)
      if (!Number.isFinite(n)) throw new HttpError(400, `${name} must be a number`)
      return n
    }
    const sorts = ['newest', 'oldest', 'cost', 'duration'] as const
    if (q.sort && !(sorts as readonly string[]).includes(q.sort)) throw new HttpError(400, `sort must be one of: ${sorts.join(', ')}`)
    return c.json(await s.runs.search(t(c), { status: q.status, workflow: q.workflow, trigger: q.trigger, customer: q.customer, mode: q.mode, from: q.from, to: q.to, q: q.q, sort: q.sort as (typeof sorts)[number] | undefined, limit: num('limit', q.limit), offset: num('offset', q.offset) }))
  })
  app.get('/v1/runs/:id', async (c) => {
    const r = await s.runs.get(t(c), c.req.param('id'), c.req.query('view') === 'summary' ? { summary: true } : { latestEvents: 2000 })
    if (!r) throw new HttpError(404, 'run not found')
    // whether the page may offer to answer for the customer or let the time pass
    return c.json({ ...r, practice: !!r.waitingFor?.until && (await onlyStandIns(p, t(c), r.run)) })
  })
  /** Where the time and the money of a run went, as a tree. `span` gives what is inside one span, a page at a time. */
  app.get('/v1/runs/:id/trace', async (c) => {
    const span = c.req.query('span')
    const count = z.coerce.number().int().min(1).optional()
    const r = span
      ? await s.runs.traceSpan(t(c), c.req.param('id'), span, { offset: Query.after.parse(c.req.query('offset')), limit: count.parse(c.req.query('limit')) })
      : await s.runs.trace(t(c), c.req.param('id'), { limit: count.parse(c.req.query('limit')) })
    if (!r) throw new HttpError(404, span && (await s.runs.get(t(c), c.req.param('id'), { summary: true })) ? 'this run has no such span' : 'run not found')
    return c.json(r)
  })
  /** One visit of a box: its data, calls, tries, the person's answer and the texts its prompts were made of. */
  app.get('/v1/runs/:id/steps/:node', async (c) => {
    const visit = z.coerce.number().int().min(1).max(1_000_000).default(1).parse(c.req.query('visit'))
    const r = await s.runs.step(t(c), c.req.param('id'), c.req.param('node'), visit, { after: Query.after.parse(c.req.query('after')) })
    if (!r) throw new HttpError(404, 'this run has no such box visit')
    return c.json(r)
  })
  /**
   * The original of a document a run was given. It is the file itself, with the values the run page hides, so each opening is
   * written to the audit log. Only kinds a browser shows without running anything keep their type; the rest is a download.
   */
  app.get('/v1/runs/:id/document', async (c) => {
    const ref = z.string().min(1).max(1000).parse(c.req.query('ref'))
    const doc = await runDocument(p.root.forTenant(t(c)), c.req.param('id'), ref)
    const file = doc && (await scopedDocuments(p.documents, t(c)).get(ref))
    if (!doc || !file) throw new HttpError(404, 'this run has no such document, or it is not stored any more')
    await s.admin.writeAudit(t(c), c.get('actor'), 'document.opened', c.req.param('id'), { ref })
    const type = doc.contentType.split(';')[0]!.trim().toLowerCase()
    const shown = SHOWN_DOCUMENTS.has(type)
    return c.body(typeof file.data === 'string' ? file.data : new Uint8Array(file.data), 200, {
      'content-type': type === 'text/plain' ? 'text/plain; charset=utf-8' : shown ? type : 'application/octet-stream',
      'content-disposition': `${shown ? 'inline' : 'attachment'}; filename="${doc.filename.replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(doc.filename)}`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      'cache-control': 'no-store',
    })
  })
  app.get('/v1/runs/:id/events', async (c) => c.json(await s.runs.eventsAfter(t(c), c.req.param('id'), Query.after.parse(c.req.query('after')))))
  /** Live view: server-sent events until the run finishes, fails, or waits. */
  app.get('/v1/runs/:id/stream', async (c) => {
    if (!(await s.runs.get(t(c), c.req.param('id'), { summary: true }))) throw new HttpError(404, 'run not found')
    return streamSSE(c, async (stream) => {
      let after = Query.after.parse(c.req.query('after'))
      for (let i = 0; i < 600 && !stream.aborted; i++) {
        const evs = await s.runs.eventsAfter(t(c), c.req.param('id'), after)
        for (const e of evs) {
          await stream.writeSSE({ event: e.type, data: JSON.stringify(e), id: String(e.seq) })
          after = e.seq
        }
        if (evs.some((e) => ['run.finished', 'run.failed', 'run.waiting', 'run.cancelled'].includes(e.type))) break
        await stream.sleep(300)
      }
    }, async (error) => p.log.error('request failed', requestFields(c, error, 500)))
  })
  app.post('/v1/workflows/:name/runs', async (c) => {
    const b = await json(c, z.object({ input: z.unknown(), requestId: z.string().optional(), customer: z.string().optional(), label: z.string().optional() }))
    // anything but the live version is for those who build: it is work not yet approved
    if (b.label && b.label !== 'live' && !can(c.get('role'), 'build.write')) throw new HttpError(403, 'only the agency can run a version that is not live')
    const labels = await s.deployments.labels(t(c), c.req.param('name'))
    if (!labels[b.label ?? 'live']) throw new HttpError(404, `workflow ${c.req.param('name')} has no deployment on label "${b.label ?? 'live'}"`)
    return c.json(accepted(c, t(c), await s.ingress.api(t(c), c.req.param('name'), b.input, { requestId: b.requestId ?? c.req.header('idempotency-key'), customer: b.customer, label: b.label })), 202)
  })
  // ---- Sources: what starts runs (email boxes, webhooks, queues) ----
  app.get('/v1/sources', async (c) => c.json(await s.ingress.sources(t(c))))
  app.post('/v1/sources/:name/token', async (c) => c.json({ token: await s.ingress.newSourceToken(t(c), c.req.param('name')) }, 201))
  app.delete('/v1/sources/:name/token', async (c) => {
    await s.ingress.setSourceToken(t(c), c.req.param('name'), null)
    return c.json({ ok: true })
  })
  app.patch('/v1/sources/:name', async (c) => {
    const b = await json(c, z.object({ enabled: z.boolean() }))
    await s.ingress.setEnabled(t(c), c.req.param('name'), b.enabled, c.get('actor'))
    return c.json({ ok: true })
  })
  app.put('/v1/sources/:name', async (c) => {
    const b = await json(
      c,
      z.object({
        kind: z.string().min(1),
        workflow: z.string().min(1),
        settings: z.record(z.string(), z.unknown()).default({}),
        signingSecret: z.string().min(1).optional(),
      }),
    )
    // nothing consumes a queue, so a source of one would never start a run
    if (b.kind === 'rabbitmq' || b.kind === 'queue') throw new HttpError(400, 'Message queue triggers are not available. Use a webhook.')
    const tenantId = t(c)
    const name = c.req.param('name')
    if (b.signingSecret) {
      const v = p.vault as { set?: (ref: string, val: string) => Promise<void> }
      if (typeof v.set !== 'function') throw new HttpError(400, 'vault is read-only; cannot store signingSecret')
      await v.set(`slack-signing:${tenantId}:${name}`, b.signingSecret)
    }
    await s.ingress.defineSource(tenantId, { name, kind: b.kind, workflow: b.workflow, settings: b.settings })
    return c.json({ ok: true })
  })
  app.post('/v1/ingress/poll', async (c) => c.json(await p.pollMailboxes()))
  app.post('/v1/ingress/:source', async (c) => {
    // a ping may have no body; one that cannot be read must be refused, not run as an empty order and then deduped
    const raw = await c.req.text()
    let body: unknown = {}
    if (raw.trim()) {
      try {
        body = JSON.parse(raw)
      } catch {
        throw new BadRequestError('The body of a webhook must be JSON.')
      }
    }
    return c.json(accepted(c, t(c), await s.ingress.webhook(t(c), c.req.param('source'), body, Object.fromEntries(c.req.raw.headers))), 202)
  })
  app.post('/v1/ingress/slack/:tenantId/:source', async (c) => {
    const tenantId = c.req.param('tenantId')
    const source = c.req.param('source')
    const rawBody = await c.req.text()
    // Only secrets stored for this workspace: the workspace comes from the URL, so a shared secret would open every one.
    const signingSecret =
      (await p.vault.get(`slack-signing:${tenantId}:${source}`)) ??
      (await p.vault.get(`mcp:${tenantId}:slack-signing`))
    if (!signingSecret || !verifySlackSignature(signingSecret, Object.fromEntries(c.req.raw.headers), rawBody)) {
      throw new HttpError(401, 'invalid or missing Slack signature')
    }
    let body: any
    try {
      body = JSON.parse(rawBody)
    } catch {
      throw new HttpError(400, 'invalid Slack JSON payload')
    }
    if (body?.type === 'url_verification' && typeof body.challenge === 'string') {
      return c.json({ challenge: body.challenge })
    }
    return c.json(accepted(c, tenantId, await s.ingress.slackEvent(tenantId, source, body)), 202)
  })
  app.post('/v1/runs/:id/replay', async (c) => {
    const b = await json(c, z.object({ promptTexts: z.record(z.string(), z.string()).optional(), bundleId: z.string().optional(), useBundlePrompts: z.boolean().optional() }))
    // own prompt text in a replay is a prompt edit: it needs the same right
    if (Object.keys(b.promptTexts ?? {}).length && !can(c.get('role'), 'prompts.write', { allowPrompts: c.get('allowPrompts') })) throw new HttpError(403, 'replaying with your own prompt text needs the right to edit prompts')
    // another version than the one the run had is work not yet approved, and it calls the models: it is for those who build, as for a new run
    if (b.bundleId && !can(c.get('role'), 'build.write')) {
      const source = await s.runs.get(t(c), c.req.param('id'), { summary: true })
      if (!source) throw new HttpError(404, 'run not found')
      if (b.bundleId !== source.run.bundleId) throw new HttpError(403, 'only the agency can replay a run on a version other than the one it ran on')
    }
    return c.json(await p.engine.replay({ tenantId: t(c), sourceRunId: c.req.param('id'), ...b }))
  })
  app.post('/v1/runs/:id/cancel', async (c) => {
    return c.json({ cancelled: await s.runs.cancel(t(c), c.req.param('id')) })
  })

  app.post('/v1/runs/:id/practice', async (c) => c.json(await practice(p, t(c), c.req.param('id'), await json(c, PracticeBody), c.get('actor'))))

  // ---- Review ----
  app.get('/v1/reviews', async (c) => c.json(await s.runs.openReviews(t(c), { liveOnly: !can(c.get('role'), 'build.write') })))
  /** Reviews people have answered: what they decided, changed, how long it waited, and whether the correction was reused. */
  app.get('/v1/reviews/history', async (c) => c.json(await s.runs.reviewHistory(t(c), { limit: Number(c.req.query('limit')) || undefined, offset: Number(c.req.query('offset')) || undefined, workflow: c.req.query('workflow'), show: z.enum(['corrected', 'rejected']).optional().parse(c.req.query('show')), liveOnly: !can(c.get('role'), 'build.write') })))
  app.get('/v1/reviews/:id', async (c) => {
    const r = await s.runs.review(t(c), c.req.param('id'), { liveOnly: !can(c.get('role'), 'build.write') })
    // a guest is a stranger: who answered and what they wrote is not theirs to read
    return c.json(c.get('caller').user?.guest ? { id: r.id, runId: r.runId, status: r.status, question: r.question, data: r.data } : r)
  })
  app.get('/v1/feedback', async (c) => c.json(await s.runs.feedback(t(c), Query.limit.parse(c.req.query('limit')), Number(c.req.query('offset')) || 0)))
  app.post('/v1/reviews/:id/answer', async (c) => {
    const b = await json(c, z.object({ decision: z.string(), changes: z.record(z.string(), z.unknown()).optional(), comment: z.string().optional() }))
    // the same people as for reading: a review they are not shown is not theirs to answer
    if (!can(c.get('role'), 'build.write')) await s.runs.review(t(c), c.req.param('id'), { liveOnly: true })
    const answered = await s.runs.answerReview(t(c), c.req.param('id'), { ...b, by: c.get('actor') }, { via: 'console', voter: c.get('caller').kind === 'user' ? c.get('caller').user?.email : undefined })
    c.set('runId', answered.runId)
    if (answered.left) return c.json(answered)
    p.log.info('review answered', { requestId: c.get('requestId'), workspace: t(c), run: answered.runId })
    return c.json(answered)
  })

  // ---- Tests ----
  app.get('/v1/workflows/:name/tests', async (c) => c.json(await s.tests.cases(t(c), c.req.param('name'))))
  app.get('/v1/workflows/:name/test-matrix', async (c) => c.json(await s.tests.matrix(t(c), c.req.param('name'), { bundles: Number(c.req.query('bundles')) || undefined })))
  app.get('/v1/workflows/:name/test-compare', async (c) => {
    const raw = c.req.query('bundles')
    const bundleIds = raw ? raw.split(',').map((x) => x.trim()).filter(Boolean) : undefined
    return c.json(await s.tests.compareBundles(t(c), c.req.param('name'), bundleIds))
  })
  app.post('/v1/runs/:id/mark-correct', async (c) => {
    const b = await json(c, z.object({ name: z.string(), expected: z.unknown().optional(), tags: z.array(z.string()).optional() }))
    return c.json({ caseId: await s.tests.createCaseFromRun(t(c), c.req.param('id'), b) }, 201)
  })
  // cases written by hand or imported; the service says what is wrong with one, so the schemas here stay loose
  const CaseFormatName = z.enum(['json', 'csv'])
  app.post('/v1/workflows/:name/tests', async (c) => {
    const b = await json(c, z.object({ name: z.unknown(), input: z.unknown(), expected: z.unknown(), tags: z.unknown() }).partial())
    return c.json({ caseId: await s.tests.addCase(t(c), c.req.param('name'), b, c.get('actor')) }, 201)
  })
  app.post('/v1/workflows/:name/tests/import', async (c) => {
    const b = await json(c, z.object({ format: CaseFormatName, text: z.string().max(10_000_000, 'the file is larger than 10,000,000 characters: split it into smaller files') }))
    return c.json(await s.tests.importCases(t(c), c.req.param('name'), b.text, b.format, c.get('actor')), 201)
  })
  app.get('/v1/workflows/:name/tests/export', async (c) => {
    const format = CaseFormatName.parse(c.req.query('format') ?? 'json')
    const name = c.req.param('name')
    return c.body(await s.tests.exportCases(t(c), name, format), 200, {
      'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}-test-cases.${format}"`,
    })
  })
  app.patch('/v1/tests/:id', async (c) => {
    // strict: the input of a recorded case belongs to its run, so a change to it is refused, not silently dropped
    const b = await json(c, z.strictObject({ name: z.unknown(), expected: z.unknown(), tags: z.unknown() }).partial())
    await s.tests.updateCase(t(c), c.req.param('id'), b, c.get('actor'))
    return c.json({ ok: true })
  })
  app.delete('/v1/tests/:id', async (c) => {
    await s.tests.deleteCase(t(c), c.req.param('id'), c.get('actor'))
    return c.json({ ok: true })
  })
  app.get('/v1/workflows/:name/test-rules', async (c) => c.json({ rules: await s.tests.rules(t(c), c.req.param('name')) }))
  app.put('/v1/workflows/:name/test-rules', async (c) => {
    const b = await json(c, z.object({ rules: z.unknown() }))
    return c.json(await s.tests.setRules(t(c), c.req.param('name'), b.rules, c.get('actor')))
  })
  app.post('/v1/workflows/:name/bundles/:bundleId/score', async (c) => {
    const r = await s.tests.scoreBundle(t(c), c.req.param('name'), c.req.param('bundleId'))
    return c.json(r)
  })
  app.get('/v1/bundles/:id/test-results', async (c) => c.json(await s.tests.resultsFor(t(c), c.req.param('id'))))

  // ---- Prompts (the Prompt tab) ----
  app.get('/v1/prompts', async (c) => c.json(await s.prompts.list(t(c))))
  app.get('/v1/prompts/:key', async (c) => c.json({ versions: await s.prompts.versions(t(c), c.req.param('key')), layers: await s.prompts.layers(t(c), c.req.param('key')) }))
  // how each version did: runs, pass rate, retries, review corrections, tokens, cost, test score (box drawer, Prompts > Numbers)
  app.get('/v1/prompts/:key/metrics', async (c) => {
    const key = c.req.param('key')
    return c.json((await s.prompts.metrics(t(c), { key, workflow: c.req.query('workflow') }))[0] ?? { key, versions: [] })
  })
  app.get('/v1/prompt-metrics', async (c) => c.json(await s.prompts.metrics(t(c), { workflow: c.req.query('workflow') })))
  app.post('/v1/prompts/:key/versions', async (c) => {
    const b = await json(c, z.object({ text: z.string().min(1), note: z.string().optional() }))
    return c.json(await s.prompts.addVersion(t(c), c.req.param('key'), b.text, { by: c.get('actor'), note: b.note }), 201)
  })
  app.put('/v1/prompts/:key/labels/:label', async (c) => {
    const b = await json(c, z.object({ version: z.number().int() }))
    await s.prompts.setLabel(t(c), c.req.param('key'), c.req.param('label'), b.version, c.get('actor'))
    return c.json({ ok: true })
  })
  app.put('/v1/prompts/:key/layers/:customer', async (c) => {
    const b = await json(c, z.object({ text: z.string().min(1) }))
    return c.json({ id: await s.prompts.setLayer(t(c), c.req.param('key'), c.req.param('customer'), b.text, c.get('actor')) })
  })

  // ---- Memory ----
  app.get('/v1/memories', async (c) => c.json(await s.memory.list(t(c), c.req.query('status'), { scope: c.req.query('scope'), q: c.req.query('q') })))
  app.post('/v1/memories', async (c) => {
    const b = await json(c, z.object({ scope: z.enum(['global', 'workflow', 'node', 'customer']), scopeRef: z.string().optional(), text: z.string().min(1), sourceRunId: z.string().optional() }))
    return c.json({ id: await s.memory.propose(t(c), { ...b, by: c.get('actor') }) }, 201)
  })
  for (const action of ['approve', 'reject', 'retire'] as const) {
    app.post(`/v1/memories/:id/${action}`, async (c) => {
      await s.memory.setStatus(t(c), c.req.param('id'), action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'retired', c.get('actor'))
      return c.json({ ok: true })
    })
  }

    app.post('/v1/memories/:id/widen', async (c) => {
    const b = await json(c, z.object({ to: z.enum(['workflow', 'global']) }))
    const ok = await s.memory.widen(t(c), c.req.param('id'), b.to, c.get('actor'))
    if (!ok) return c.json({ error: `this memory cannot be widened to ${b.to}` }, 400)
    return c.json({ ok: true })
  })

  // ---- Connections and models ----
  app.get('/v1/connections', async (c) => c.json(await s.connections.list(t(c))))
  app.get('/v1/mcp-sources', async (c) => c.json(await s.mcp.listSources(t(c))))
  app.put('/v1/mcp-sources/:name', async (c) => {
    const b = await json(
      c,
      z.object({
        transportType: z.literal('http'),
        url: z.string().url(),
        allowTools: z.array(z.string()).optional(),
        token: z.string().optional(),
        enabled: z.boolean().optional(),
      }),
    )
    return c.json(await s.mcp.upsertSource(t(c), { name: c.req.param('name'), ...b }))
  })
  app.delete('/v1/mcp-sources/:name', async (c) => c.json({ removed: await s.mcp.removeSource(t(c), c.req.param('name')) }))
  app.put('/v1/connections/:name', async (c) => {
    const b = await json(c, z.object({ env: z.string().default('live'), kind: z.string(), settings: z.record(z.string(), z.unknown()).default({}), readOnly: z.boolean().default(true), secretRef: z.string().optional(), rateLimitPerMin: z.number().int().positive().optional() }))
    await s.connections.upsert(t(c), { name: c.req.param('name'), ...b, settings: b.settings as Record<string, any> })
    return c.json({ ok: true })
  })
  /** What can be connected, in plain words (the Connections screen and the Ask AI interview read this). */
  app.get('/v1/connector-library', (c) => c.json({ connectors: CONNECTOR_LIBRARY, documents: DOCUMENT_INPUTS }))
  /**
   * Opens the connection and asks it one harmless question: a database gets `select 1`, a web service one read-only
   * call. This talks to the real system the connection points at, so the console asks before it calls this.
   */
  app.post('/v1/connections/:name/test', async (c) => {
    const b = await json(c, z.object({ env: z.string().default('live') }))
    const name = c.req.param('name')
    const row = (await s.connections.list(t(c))).find((x) => x.name === name && x.env === b.env)
    if (!row) throw new HttpError(404, `connection ${name} (${b.env}) not found`)
    if (row.secretRefused) return c.json({ ok: false, detail: row.secretRefused })
    if (row.secretRef && !row.secretSet) return c.json({ ok: false, detail: `The secret is not set. Type it into this connection on the Connectors screen, or set the environment variable ${row.secretRef} on the machine that runs the API.` })
    const started = Date.now()
    try {
      if (kindOf(row.kind)?.port === 'database' || ['pglite', 'postgres'].includes(row.kind)) {
        await (await s.connections.database(t(c), name, b.env)).query('select 1 as ok')
      } else {
        // WhatsApp's read-only probe names the phone number of this connection
        const probe = row.kind === 'whatsapp' ? `/${encodeURIComponent(String(row.settings?.phoneNumberId ?? ''))}` : PROBES[row.kind]
        const http = await s.connections.http(t(c), name, b.env)
        if (probe === null) return c.json({ ok: true, detail: 'Opened. This kind has no safe test call, so nothing was sent.', ms: Date.now() - started })
        const r = await http.request({ method: 'GET', url: probe ?? '/' })
        if (r.status >= 400) return c.json({ ok: false, detail: `The system answered ${r.status}.`, ms: Date.now() - started })
        // Slack answers 200 and says no inside the body
        if (row.kind === 'slack' && (r.body as any)?.ok === false) return c.json({ ok: false, detail: `Slack said: ${String((r.body as any).error ?? 'no')}.`, ms: Date.now() - started })
      }
      return c.json({ ok: true, detail: 'It answered.', ms: Date.now() - started })
    } catch (e) {
      return c.json({ ok: false, detail: String((e as Error).message ?? e).slice(0, 300), ms: Date.now() - started })
    }
  })
  app.get('/v1/recording-policy', async (c) => c.json(await recordingPolicy(p.root.forTenant(t(c)), t(c))))
  app.put('/v1/recording-policy', async (c) => {
    const policy = await json(c, z.strictObject({
      disabled: z.array(z.enum(categories)).optional(),
      fields: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
    }))
    const tenant = t(c)
    await p.root.forTenant(tenant).query(
      'insert into recording_policies (tenant_id, policy) values ($1,$2::jsonb) on conflict (tenant_id) do update set policy = excluded.policy',
      [tenant, JSON.stringify(policy)],
    )
    return c.json(policy)
  })
  app.get('/v1/models', async (c) => c.json(await s.admin.models(t(c))))
  const ALLOWED_EMAIL_SCOPES = new Set(['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'])
  app.get('/v1/oauth/google/email/start', async (c) => {
    const scopes = c.req.query('scopes')?.split(',').map((x) => x.trim()).filter(Boolean)
    if (scopes?.some((sc) => !ALLOWED_EMAIL_SCOPES.has(sc))) {
      throw new HttpError(400, 'unsupported Google email scope requested')
    }
    const { url } = await p.oauth.startEmailConnect(t(c), { redirect: c.req.query('redirect'), ...(scopes?.length ? { scopes } : {}) })
    bindOAuthState(c, url, o.cookieSecure ?? p.consoleUrl.startsWith('https:'))
    if (c.req.query('format') === 'json') return c.json({ url })
    return c.redirect(url, 302)
  })
  app.get('/v1/oauth/google/email/callback', async (c) => {
    try {
      // the one-time state still has to be one this installation issued
      if (!o.oauthDonePage) requireSameBrowser(c)
      const res = await p.oauth.callbackEmailConnect({ code: c.req.query('code'), state: c.req.query('state'), error: c.req.query('error') })
      const env = process.env
      const transportType = env.EMAIL_MCP_COMMAND ? 'stdio' : 'http'
      const expiresAt = res.tokens.expiresIn ? Date.now() + res.tokens.expiresIn * 1000 : undefined
      await s.mcp.upsertSource(res.tenantId, {
        name: 'email',
        ...(transportType === 'http' && !env.EMAIL_MCP_URL ? { kind: 'gmail' } : {}),
        transportType,
        ...(transportType === 'http'
          ? { url: env.EMAIL_MCP_URL ?? 'https://gmail.googleapis.com/gmail/v1' }
          : { command: env.EMAIL_MCP_COMMAND!, args: env.EMAIL_MCP_ARGS ? env.EMAIL_MCP_ARGS.split(' ').filter(Boolean) : [] }),
        allowTools: ['search_messages', 'read_message'],
        secretRef: `mcp:${res.tenantId}:email`,
        token: JSON.stringify({
          ...res.tokens,
          ...(expiresAt ? { expiresAt } : {}),
          ...(res.email ? { email: res.email } : {}),
        }),
        enabled: true,
      })
      if (o.oauthDonePage) return donePage(c, 'Gmail is connected. Go back to Code Hands AI.')
      return c.redirect(`${p.consoleUrl}${res.redirect}`, 302)
    } catch (e) {
      if (!(e instanceof AuthError)) throw e
      if (o.oauthDonePage) return donePage(c, `Gmail was not connected: ${e.message}. Go back to Code Hands AI and try again.`)
      // the console routes by hash, and reads the reason from the query
      return c.redirect(`${p.consoleUrl}/?oauth_error=${encodeURIComponent(e.message)}#/connections`, 302)
    }
  })
  app.put('/v1/models/:name', async (c) => {
    const b = await json(
      c,
      z.object({
        provider: z.string(),
        inputPerMTok: z.number().optional(),
        outputPerMTok: z.number().optional(),
        enabled: z.boolean().optional(),
        fallback: z.string().optional(),
        capabilities: z.array(modelCapabilitySchema).optional(),
        contextWindow: z.number().int().positive().optional(),
      }),
    )
    await s.admin.upsertModel(t(c), { name: c.req.param('name'), ...b })
    return c.json({ ok: true })
  })

  // ---- Monitoring, budgets, audit ----
  app.get('/v1/monitoring/alerts', async (c) => c.json(await s.monitoring.alerts(t(c))))
  // live runs of the canary and live bundles (or any listed) side by side; without ?bundles= it compares live and canary
  app.get('/v1/monitoring/:workflow/compare', async (c) => {
    const wf = c.req.param('workflow')
    const raw = c.req.query('bundles')
    const labels = await s.deployments.labels(t(c), wf)
    const ids = raw ? raw.split(',').map((x) => x.trim()).filter(Boolean) : [labels.live?.bundleId, labels.canary?.bundleId].filter((x): x is string => !!x)
    // like for like: by default only runs since the canary was set, so both columns saw the same stretch of traffic
    const set = labels.canary && !raw ? (await p.root.forTenant(t(c)).query(`select max(at) as at from label_history where workflow = $1 and label = 'canary' and bundle_id = $2`, [wf, labels.canary.bundleId]))[0]?.at : null
    const since = c.req.query('since') ? new Date(String(c.req.query('since'))) : set ? new Date(set) : undefined
    if (since && Number.isNaN(since.getTime())) throw new HttpError(400, 'since must be a date, for example 2026-01-31 or 2026-01-31T09:00:00Z')
    return c.json({ labels, since: since?.toISOString() ?? null, bundles: await s.monitoring.compareLive(t(c), wf, [...new Set(ids)], since) })
  })
  app.get('/v1/monitoring/:workflow', async (c) => {
    const w = c.req.param('workflow')
    const bucket = c.req.query('bucket') === 'day' ? 'day' : 'hour'
    return c.json({ summary: await s.monitoring.workflowSummary(t(c), w), byBox: await s.monitoring.byBox(t(c), { workflow: w, bucket, bundleId: c.req.query('bundleId') }) })
  })
  app.get('/v1/budgets', async (c) => c.json({ limits: await s.budgets.list(t(c)), usageToday: await s.budgets.usageToday(t(c)) }))
  app.put('/v1/budgets/:scope', async (c) => {
    const scope = z.enum(['run', 'tenant-day']).parse(c.req.param('scope'))
    const b = await json(c, z.object({ scopeRef: z.string().optional(), maxCostUsd: z.number().optional(), maxTokens: z.number().int().optional(), maxSteps: z.number().int().optional(), maxSeconds: z.number().int().optional() }))
    await s.budgets.set(t(c), scope, b)
    return c.json({ ok: true })
  })
  app.post('/v1/retention/purge', async (c) => {
    const b = await json(c, z.object({ fullDays: z.number().int().positive().optional(), keptDays: z.number().int().positive().optional() }))
    return c.json(await s.retention.purge(t(c), { ...b, actor: c.get('actor') }))
  })
  const retentionView = async (tenant: string) => ({ ...(await s.retention.settings(tenant)), purges: await s.retention.purges(tenant) })
  app.get('/v1/retention', async (c) => c.json(await retentionView(t(c))))
  app.put('/v1/retention', async (c) => {
    const b = await json(c, z.object({ enabled: z.boolean(), fullDays: z.number(), keptDays: z.number() }))
    await s.retention.save(t(c), b, c.get('actor'))
    return c.json(await retentionView(t(c)))
  })
  app.get('/v1/audit', async (c) => c.json(await s.admin.audit(t(c), Number(c.req.query('limit')) || undefined, Number(c.req.query('offset')) || undefined)))
  app.get('/v1/queue', async (c) => c.json(await p.queue.stats('runs')))

  mountQuality(app, p, { t, json, HttpError })
  mountReviewNotices(app, p, { t, json })
  mountVersionFiles(app, p, t)
  mountCustomers(app, p, { t, json })
  mountKnowledge(app, p, { t, json })
  mountData(app, p, { t })
  mountConnectionSetup(app, p, { t, builder: !!o.mount })
  mountAssistants(app, p, { t, json })
  mountKeys(app, p, { t, json })
  mountExternal(app, p, { t, json })

  o.mount?.(app)
  return app
}
