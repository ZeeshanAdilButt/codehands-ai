import { Hono } from 'hono'
import type { Env } from '@ap/control-api'
import { z } from 'zod'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

const Typed = z.object({ key: z.string().trim().min(1).max(200), computer: z.string().trim().max(100).optional() })

/** The Licence screen of the desktop app. The key only ever comes in; every answer shows it with its middle hidden. */
export function licenceRoutes(c: ConsoleContext) {
  const api = new Hono<Env>()
  const need = () => {
    if (!c.licence) throw new HttpError(404, 'This version has no licence to enter.')
    return c.licence
  }
  api.get('/', async (ctx) => ctx.json(await need().view()))
  api.post('/', async (ctx) => {
    const licence = need()
    const b = Typed.parse(await ctx.req.json().catch(() => ({})))
    return ctx.json(await licence.activate(b.key, b.computer || undefined))
  })
  api.post('/check', async (ctx) => ctx.json(await need().check()))
  api.delete('/', async (ctx) => ctx.json(await need().remove()))
  return api
}
