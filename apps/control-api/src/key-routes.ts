import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { KEY_SCOPES, KEY_VIEWS } from '@ap/services'
import { acceptKeys } from './auth.ts'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

const Names = z.array(z.string().max(200)).max(200).nullable().optional()
// which scopes and views exist is said by the service, with the list of them in its message
const NewKey = z.object({
  name: z.string().max(100),
  scopes: z.array(z.string().max(50)).max(20),
  customer: z.string().max(200).nullable().optional(),
  view: z.string().max(20).optional(),
  assistants: Names,
  bases: Names,
  turnsPerDay: z.number().nullable().optional(),
  expiresAt: z.string().max(40).nullable().optional(),
})

/** Keys for other products: make, list, revoke. See "API keys" in docs/api.md. */
export function mountKeys<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't' | 'json'>): void {
  // the guard of this app asks the same service whether a key is good
  acceptKeys(app, (key) => p.apiKeys.check(key))

  app.get('/v1/api-keys', async (c: Context<E>) => c.json({ keys: await p.apiKeys.list(k.t(c)), scopes: KEY_SCOPES, views: KEY_VIEWS }))
  // the only answer that ever holds the whole key
  app.post('/v1/api-keys', async (c: Context<E>) => c.json(await p.apiKeys.create(k.t(c), await k.json(c, NewKey), c.get('actor')), 201))
  app.delete('/v1/api-keys/:id', async (c: Context<E>) => c.json(await p.apiKeys.revoke(k.t(c), c.req.param('id')!, c.get('actor'))))
}
