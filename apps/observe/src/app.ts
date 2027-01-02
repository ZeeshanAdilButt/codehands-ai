import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { signedIn } from './access.ts'
import type { Database } from './d1.ts'
import { SCOPES, checkKey, keys, makeKey, revokeKey, type Scope } from './keys.ts'
import { redactText, sanitizeRawSpan } from './redact.ts'
import { sampleProject } from './sample.ts'
import { STATUSES, SpansIn, toRow } from './span.ts'
import { RANGES, addProject, forgetUser, getTrace, listTraces, project, projects, putSpans, setFlag, stats, type Project, type Range } from './store.ts'

export interface Env {
  DB: Database
  ACCESS_TEAM?: string
  ACCESS_AUD?: string
  RETENTION_DAYS?: string
  /** Set by scripts/local.ts: the name to work under without signing in. It counts on this computer's own address only. */
  LOCAL_USER?: string
}
type Ctx = { Bindings: Env; Variables: { project: string; scopes: Scope[]; user: string; of: Project } }

export const LARGEST_BODY = 8 * 1024 * 1024
const no = (status: 400 | 401 | 403 | 404 | 503, message: string) => new HTTPException(status, { message })

const ListIn = z.object({
  range: z.enum(Object.keys(RANGES) as [Range, ...Range[]]).optional(),
  status: z.enum(STATUSES).optional(),
  q: z.string().trim().max(200).optional(),
  flagged: z.literal('1').transform(() => true).optional(),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})
const RangeIn = z.object({ range: z.enum(Object.keys(RANGES) as [Range, ...Range[]]).default('7d') })
const ParamId = z.string().min(1).max(200).refine((v) => !v.includes('\u0000'), 'Must not contain null bytes.')

/** The first thing that is wrong, and where: "spans.3.startedAt: ...". */
function check<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value)
  if (r.success) return r.data
  const first = r.error.issues[0]!
  throw no(400, `${first.path.length ? `${first.path.join('.')}: ` : ''}${first.message}`)
}
async function body<T extends z.ZodType>(c: Context<Ctx>, schema: T): Promise<z.output<T>> {
  const value = await c.req.json().catch((e) => { if (e instanceof SyntaxError) throw no(400, 'The body is not JSON.'); throw e })
  return check(schema, value)
}

export function createApp(o: { now?: () => number; fetch?: typeof fetch } = {}) {
  const now = o.now ?? Date.now
  const app = new Hono<Ctx>()

  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: redactText(e.message) || 'The request was refused.' }, e.status)
    console.error(JSON.stringify({ event: 'request.failed', path: c.req.routePath, error: redactText(e instanceof Error ? e.message : String(e)) }))
    return c.json({ error: 'Something went wrong on our side. Try again.' }, 500)
  })
  app.notFound((c) => c.json({ error: 'There is nothing at this address.' }, 404))
  app.use('*', bodyLimit({ maxSize: LARGEST_BODY, onError: (c) => c.json({ error: `A request may hold ${LARGEST_BODY / 1024 / 1024} MB. Send fewer spans at once.` }, 413) }))
  app.use('*', async (c, next) => { await next(); c.header('Cache-Control', 'no-store') })

  const take = async (c: Context<Ctx>, to: string) => {
    const { spans } = await body(c, SpansIn)
    await putSpans(c.env.DB, to, spans.map((s) => toRow(sanitizeRawSpan(s))), now())
    return c.json({ received: spans.length })
  }
  const one = async (c: Context<Ctx>, of: string) => {
    const id = check(ParamId, c.req.param('id'))
    const t = await getTrace(c.env.DB, of, id)
    if (!t) throw no(404, 'There is no trace with this id.')
    return c.json(t)
  }
  const list = async (c: Context<Ctx>, of: string) => c.json(await listTraces(c.env.DB, of, check(ListIn, c.req.query()), now()))
  const numbers = async (c: Context<Ctx>, of: string) => c.json(await stats(c.env.DB, of, check(RangeIn, c.req.query()).range, now()))

  // ---- /v1: other products, with a key. The key says which project, so nothing in a request can name another one. ----

  app.use('/v1/*', async (c, next) => {
    const key = await checkKey(c.env.DB, c.req.header('authorization'), now())
    if (!key) throw no(401, 'Send a working key: Authorization: Bearer cho_...')
    c.set('project', key.project)
    c.set('scopes', key.scopes)
    await next()
  })
  const may = (c: Context<Ctx>, scope: Scope) => { if (!c.get('scopes').includes(scope)) throw no(403, `This key does not have the "${scope}" right.`) }

  app.post('/v1/traces', (c) => { may(c, 'write'); return take(c, c.get('project')) })
  app.get('/v1/traces', (c) => { may(c, 'read'); return list(c, c.get('project')) })
  app.get('/v1/traces/:id', (c) => { may(c, 'read'); return one(c, c.get('project')) })
  app.get('/v1/stats', (c) => { may(c, 'read'); return numbers(c, c.get('project')) })
  app.delete('/v1/users/:id', async (c) => {
    may(c, 'erase')
    const id = check(ParamId, c.req.param('id'))
    return c.json({ removed: await forgetUser(c.env.DB, c.get('project'), id) })
  })

  // ---- /api: our own page, for people who signed in through Cloudflare Access ----

  app.use('/api/*', async (c, next) => {
    const url = new URL(c.req.url)
    const here = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
    if (c.env.LOCAL_USER && here) c.set('user', c.env.LOCAL_USER)
    else {
      if (!c.env.ACCESS_TEAM || !c.env.ACCESS_AUD) throw no(503, 'Sign-in is not set up yet: ACCESS_TEAM and ACCESS_AUD are missing.')
      const email = await signedIn(c.req.header('cf-access-jwt-assertion'), { team: c.env.ACCESS_TEAM, aud: c.env.ACCESS_AUD }, now(), o.fetch)
      if (!email) throw no(401, 'Sign in again.')
      c.set('user', email)
    }
    // the sign-in travels in a cookie, so another website must not be able to change things with it
    if (c.req.method !== 'GET' && c.req.header('sec-fetch-site') !== 'same-origin' && c.req.header('origin') !== url.origin) throw no(403, 'This can only be done from the dashboard itself.')
    await next()
  })
  app.use('/api/projects/:project/*', async (c, next) => {
    const p = await project(c.env.DB, c.req.param('project'))
    if (!p) throw no(404, 'There is no such project.')
    c.set('of', p)
    await next()
  })
  const real = (c: Context<Ctx>) => { if (c.get('of').sample) throw no(400, 'This project holds sample data only. Make a project of your own first.') }

  app.get('/api/me', async (c) => c.json({ user: c.get('user'), projects: await projects(c.env.DB) }))
  app.post('/api/projects', async (c) => c.json(await addProject(c.env.DB, (await body(c, z.object({ name: z.string().trim().min(1, 'Give the project a name.').max(60) }).strict())).name, now()), 201))
  app.post('/api/sample', async (c) => c.json(await sampleProject(c.env.DB, now()), 201))

  app.get('/api/projects/:project/stats', (c) => numbers(c, c.get('of').id))
  app.get('/api/projects/:project/traces', (c) => list(c, c.get('of').id))
  app.get('/api/projects/:project/traces/:id', (c) => one(c, c.get('of').id))
  app.put('/api/projects/:project/traces/:id/flag', async (c) => {
    const { flagged } = await body(c, z.object({ flagged: z.boolean() }).strict())
    if (!(await setFlag(c.env.DB, c.get('of').id, c.req.param('id'), flagged ? c.get('user') : null, now()))) throw no(404, 'There is no trace with this id.')
    return c.json({ flagged })
  })
  app.post('/api/projects/:project/import', (c) => { real(c); return take(c, c.get('of').id) })

  app.get('/api/projects/:project/keys', async (c) => c.json({ keys: await keys(c.env.DB, c.get('of').id) }))
  app.post('/api/projects/:project/keys', async (c) => {
    real(c)
    const k = await body(c, z.object({ name: z.string().trim().min(1, 'Give the key a name.').max(60), scopes: z.array(z.enum(SCOPES)).min(1, 'Choose at least one right.') }).strict())
    return c.json(await makeKey(c.env.DB, c.get('of').id, k.name, [...new Set(k.scopes)], c.get('user'), now()), 201)
  })
  app.delete('/api/projects/:project/keys/:id', async (c) => {
    if (!(await revokeKey(c.env.DB, c.get('of').id, c.req.param('id'), now()))) throw no(404, 'There is no such key.')
    return c.json({ revoked: true })
  })
  return app
}
