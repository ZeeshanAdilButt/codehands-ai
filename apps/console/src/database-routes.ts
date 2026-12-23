import { Hono } from 'hono'
import { checkPostgres, maskConnectionString, type Env } from '@ap/control-api'
import { z } from 'zod'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

const Typed = z.object({ connectionString: z.string().max(4000) })

/**
 * The Database screen: which database is in use, try another Postgres and save it for the next start. A connection
 * string only ever comes in; every answer shows it with the password hidden.
 */
export function databaseRoutes(c: ConsoleContext) {
  const api = new Hono<Env>()
  const { setting, connect } = c.database
  const body = async <S extends z.ZodTypeAny>(ctx: { req: { json: () => Promise<unknown> } }, s: S): Promise<z.infer<S>> => s.parse(await ctx.req.json().catch(() => ({})))

  const view = async () => {
    const { source, url, folder } = c.database
    let saved: string | undefined
    let error: string | undefined
    try {
      saved = await setting.saved()
    } catch (e) {
      error = (e as Error).message
    }
    return {
      inUse: url ? { source, address: maskConnectionString(url) } : { source, folder },
      saved: saved ? { address: maskConnectionString(saved) } : null,
      envSet: !!c.env.DATABASE_URL,
      restartNeeded: (c.env.DATABASE_URL || saved) !== url,
      desktop: c.projects.enabled,
      ...(error ? { error } : {}),
    }
  }

  api.get('/', async (ctx) => ctx.json(await view()))
  /** Without a connection string, tries the saved one. */
  api.post('/test', async (ctx) => {
    const b = await body(ctx, Typed.partial())
    const url = b.connectionString?.trim() || (await setting.saved())
    if (!url) throw new HttpError(400, 'Type a connection string first.')
    return ctx.json(await checkPostgres(url, { connect }))
  })
  api.put('/', async (ctx) => {
    const url = (await body(ctx, Typed)).connectionString.trim()
    // tried again here: a saved database that does not work would stop the next start
    const check = await checkPostgres(url, { connect })
    if (!check.ok) throw new HttpError(400, `Not saved. ${check.message}`, { check })
    await setting.save(url)
    return ctx.json(await view())
  })
  api.delete('/', async (ctx) => {
    setting.clear()
    return ctx.json(await view())
  })
  return api
}
