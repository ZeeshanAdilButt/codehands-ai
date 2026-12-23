import type { Hono } from 'hono'
import type { Platform } from './platform.ts'
import { HttpError, type Env } from './context.ts'

/**
 * The client's own view. Every answer comes from `ClientViewService`, which has no way to return code, prompts,
 * model names, recorded calls, raw errors or wiring. Open reviews are read from `GET /v1/reviews` and answered
 * with `POST /v1/reviews/:id/answer`, which client staff may call.
 */
export function registerClientRoutes(app: Hono<Env>, p: Platform) {
  const v = p.services.clientView
  app.get('/v1/client/overview', async (c) => c.json(await v.overview(c.get('tenant'))))
  app.get('/v1/client/runs', async (c) => c.json(await v.runs(c.get('tenant'), { workflow: c.req.query('workflow'), status: c.req.query('state'), limit: Number(c.req.query('limit') ?? 50), offset: Number(c.req.query('offset') ?? 0) })))
  app.get('/v1/client/runs/:id', async (c) => {
    const r = await v.run(c.get('tenant'), c.req.param('id'))
    if (!r) throw new HttpError(404, 'run not found')
    return c.json(r)
  })
  app.get('/v1/client/costs', async (c) => c.json(await v.costs(c.get('tenant'), Math.min(Number(c.req.query('days') ?? 30), 366))))
}
