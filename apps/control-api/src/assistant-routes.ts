import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { conversationFor, viewFor } from '@ap/services'
import type { Audience } from '@ap/ports'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

// the service reads the settings through their schema; here only the size of what comes in is limited
const Settings = z.record(z.string(), z.unknown())
const Fields = {
  settings: Settings.optional(),
  /** Another workflow that starts with the chat trigger; null goes back to the assistant's own. */
  workflow: z.string().max(100).nullable().optional(),
}
const Ask = z.object({
  message: z.string().min(1).max(20_000),
  conversation: z.string().max(100).optional(),
  customer: z.string().max(200).optional(),
})

/**
 * Chat assistants and their conversations, for the console. A turn never leaves as it is stored: every answer here is
 * built by `viewFor`, for the client's own people or, where the console shows what a customer would see, for a customer.
 * See docs/api.md and docs/assistants.md.
 */
export function mountAssistants<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't' | 'json'>): void {
  const a = p.assistants
  const q = (c: Context<E>, name: string) => c.req.param(name)!

  app.get('/v1/assistants', async (c: Context<E>) => c.json({ assistants: await a.list(k.t(c)) }))
  app.post('/v1/assistants', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ name: z.string().max(100).optional(), title: z.string().max(200), ...Fields }))
    return c.json(await a.create(k.t(c), b, c.get('actor')), 201)
  })
  app.get('/v1/assistants/:name', async (c: Context<E>) => c.json(await a.get(k.t(c), q(c, 'name'))))
  app.patch('/v1/assistants/:name', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ title: z.string().max(200).optional(), ...Fields }))
    return c.json(await a.update(k.t(c), q(c, 'name'), b, c.get('actor')))
  })
  app.delete('/v1/assistants/:name', async (c: Context<E>) => c.json(await a.remove(k.t(c), q(c, 'name'), c.get('actor'))))

  /** One message, as the test chat of the console sends it. Both views of the answer come back, side by side. */
  app.post('/v1/assistants/:name/ask', async (c: Context<E>) => {
    const b = await k.json(c, Ask)
    const r = await a.ask(k.t(c), q(c, 'name'), { ...b, by: c.get('actor') })
    // 202: the run took longer than a call waits. The turn is pending, and reading the conversation later finishes it
    return c.json({ conversation: conversationFor('admin', r.conversation), admin: viewFor(r.settings, 'admin', r.turn), customer: viewFor(r.settings, 'customer', r.turn) }, r.turn.status === 'pending' ? 202 : 200)
  })

  app.get('/v1/assistants/:name/conversations', async (c: Context<E>) => {
    const page = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0), customer: z.string().max(200).optional() }).parse(c.req.query())
    return c.json({ conversations: (await a.conversations(k.t(c), q(c, 'name'), page)).map((x) => conversationFor('admin', x)) })
  })

  app.get('/v1/conversations/:id', async (c: Context<E>) => {
    // the console may ask to see what a customer would see; anything else is the view of the client's own people
    const audience: Audience = c.req.query('as') === 'customer' ? 'customer' : 'admin'
    const r = await a.conversation(k.t(c), q(c, 'id'))
    return c.json({ conversation: conversationFor(audience, r.conversation), turns: r.turns.map((t) => viewFor(r.settings, audience, t)) })
  })
}
