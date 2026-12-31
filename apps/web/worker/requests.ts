import { createApp, registerRoutes } from '@ap/control-api'
import { Hono } from 'hono'
import { cloneRawRequest } from 'hono/request'
import { NEEDS_APP } from '../node/errors.ts'
import type { ConsoleContext } from '../../console/src/context.ts'
import { CONSOLE_ROUTES } from '../../console/src/gates.ts'
import { builderRoutes } from '../../console/src/routes.ts'

export interface Asked { method: string; headers: Record<string, string>; body?: ArrayBuffer | string }
type Known = { Bindings: { known: Record<string, unknown> }; Variables: Record<string, unknown> }

/** What starts a program, compiles code or opens another database. The page may still show a button for some of it. */
const LEFT_OUT = [/^POST \/api\/clients\/[^/]+\/(open|builds)$/, /^\w+ \/api\/builds\//, /^\w+ \/api\/database/, /^(?!GET )\w+ \/api\/projects/, /^PUT \/api\/ai\/free$/]

/** Questions whose answer on a server is about a cookie, about Git, or about settings of the server's environment. */
const fixed: Record<string, (res: () => Promise<Response>) => Promise<Response>> = {
  // it looks for the cookie of a browser that talks to a server
  '/v1/auth/status': async (res) => Response.json({ ...(await (await res()).json()), signedIn: true }),
  '/api/ai': async (res) => {
    const r = await res()
    if (!r.ok) return r
    const view = await r.json()
    for (const p of view.providers) {
      if (!p.ready && !p.refused) p.detail = 'No key yet. Paste one in AI settings.'
      if (p.login) p.login.source = 'your own key, stored in this browser'
    }
    return Response.json(view)
  },
  '/api/projects': async () => Response.json({ enabled: false, current: null, recent: [], defaultLocation: '', git: { installed: false, identity: {} } }),
}

/**
 * The console's own routes, one set for each workspace. They remember the workspace of a request in an async context,
 * which a browser does not have (node/async-hooks.ts), so a set only ever sees one. The guard in front of them decides which.
 */
function byWorkspace(c: ConsoleContext) {
  const sets = new Map<unknown, Hono<Known>>()
  const setFor = (workspace: unknown) => {
    let set = sets.get(workspace)
    if (!set) {
      set = new Hono<Known>()
      set.use('*', async (ctx, next) => {
        for (const [k, v] of Object.entries(ctx.env.known)) ctx.set(k, v)
        await next()
      })
      set.route('/api', builderRoutes(c) as never)
      sets.set(workspace, set)
    }
    return set
  }
  // every route is named again: the guard refuses, or finds the right for, a route it can see
  const front = new Hono<Known>()
  for (const r of builderRoutes(c).routes) {
    if (r.method !== 'ALL') front.on(r.method, r.path, async (ctx) => setFor(ctx.get('tenant')).fetch(await cloneRawRequest(ctx.req), { known: ctx.var }))
  }
  return front
}

/** The server's routes, asked directly instead of over the network. */
export function requestsTo(c: ConsoleContext, signIn: () => Promise<string>) {
  registerRoutes(CONSOLE_ROUTES)
  const app = createApp(c.p, { blueprints: c.blueprints, mount: (a) => void a.route('/api', byWorkspace(c) as never) })
  let session = signIn()
  const ask = async (url: string, init: Asked): Promise<Response> => {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${await session}`)
    return app.fetch(new Request(url, { ...init, headers }))
  }
  return async (url: string, init: Asked): Promise<Response> => {
    const { pathname } = new URL(url)
    if (LEFT_OUT.some((r) => r.test(`${init.method} ${pathname}`))) return Response.json({ error: NEEDS_APP }, { status: 409 })
    const answer = init.method === 'GET' ? fixed[pathname] : undefined
    if (answer) return answer(() => ask(url, init))
    const res = await ask(url, init)
    if (res.status !== 401) return res
    // there is one person here, and they stay signed in: a session that ran out while the tab was open is replaced
    session = signIn()
    return ask(url, init)
  }
}
