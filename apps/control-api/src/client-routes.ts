import type { Context, Hono } from 'hono'
import type { Platform } from './platform.ts'
import { HttpError, type Env } from './context.ts'

/**
 * The client's own view. Every answer comes from `ClientViewService`, which has no way to return code, prompts,
 * model names, recorded calls, raw errors or wiring. Open reviews are read from `GET /v1/reviews` and answered
 * with `POST /v1/reviews/:id/answer`, which client staff may call.
 */
export function registerClientRoutes(app: Hono<Env>, p: Platform) {
  const v = p.services.clientView
  // a guest is a stranger: people's names, what they wrote and the support address are left out
  const guest = (c: Context<Env>) => c.get('caller').user?.guest === true
  app.get('/v1/client/overview', async (c) => {
    const o = await v.overview(c.get('tenant'))
    return c.json(guest(c) ? { ...o, support: null } : o)
  })
  app.get('/v1/client/runs', async (c) => c.json(await v.runs(c.get('tenant'), { workflow: c.req.query('workflow'), status: c.req.query('state'), limit: Number(c.req.query('limit') ?? 50), offset: Number(c.req.query('offset') ?? 0) })))
  app.get('/v1/client/runs/:id', async (c) => {
    const r = await v.run(c.get('tenant'), c.req.param('id'))
    if (!r) throw new HttpError(404, 'run not found')
    return c.json(guest(c) ? { ...r, support: null, reviews: r.reviews.map((x) => ({ ...x, answer: null, answeredBy: null })) } : r)
  })
  app.get('/v1/client/costs', async (c) => {
    const days = Number(c.req.query('days') ?? 30)
    if (!Number.isFinite(days)) throw new HttpError(400, 'days must be a number')
    // at least today, at most a year
    return c.json(await v.costs(c.get('tenant'), Math.min(Math.max(Math.trunc(days), 1), 366)))
  })
}
