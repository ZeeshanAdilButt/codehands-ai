import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { KEY_SCOPES, KEY_VIEWS, can, type KeyScope, type Permission, type Role } from '@ap/services'
import { acceptKeys } from './auth.ts'
import { HttpError } from './context.ts'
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

/**
 * What a person must be allowed to do in the console before they can give a key that scope. The console routes for
 * documents and assistants read with `platform.read` and change with `build.write` (a test turn of a chat also needs
 * `build.write`), so a key's scope asks its maker for the same.
 */
const SCOPE_NEEDS: Record<string, Permission> = {
  'documents.read': 'platform.read',
  'settings.read': 'platform.read',
  'documents.write': 'build.write',
  'settings.write': 'build.write',
  chat: 'build.write',
} satisfies Record<KeyScope, Permission>

/** Keys for other products: make, list, revoke. See "API keys" in docs/api.md. */
export function mountKeys<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't' | 'json'>): void {
  // the guard of this app asks the same service whether a key is good
  acceptKeys(app, (key) => p.apiKeys.check(key))

  app.get('/v1/api-keys', async (c: Context<E>) => c.json({ keys: await p.apiKeys.list(k.t(c)), scopes: KEY_SCOPES, views: KEY_VIEWS }))
  // the only answer that ever holds the whole key
  app.post('/v1/api-keys', async (c: Context<E>) => {
    const b = await k.json(c, NewKey)
    // a key hands to another product only what its maker may do in the console. A client's admin may list and revoke
    // the keys of the workspace, and may not read its documents or change its assistants, so cannot make a key that does
    const over = b.scopes.filter((s) => SCOPE_NEEDS[s] !== undefined && !can(c.get('role') as Role, SCOPE_NEEDS[s]!))
    if (over.length) throw new HttpError(403, `A key gives another product nothing that its maker may not do in the console, and your role may not do this: ${over.join(', ')}. Ask the agency owner to make the key.`)
    return c.json(await p.apiKeys.create(k.t(c), b, c.get('actor')), 201)
  })
  app.delete('/v1/api-keys/:id', async (c: Context<E>) => c.json(await p.apiKeys.revoke(k.t(c), c.req.param('id')!, c.get('actor'))))
}
