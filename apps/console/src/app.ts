import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp, registerRoutes, requestFields, type AppOptions } from '@ap/control-api'
import { builderRoutes } from './routes.ts'
import { CONSOLE_ROUTES } from './gates.ts'
import { firstLoginPending, type ConsoleContext } from './context.ts'
import { desktopGuard, desktopRoutes, type DesktopOptions } from './desktop.ts'

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/

/**
 * One local web server: the control API at /v1 (with real sign-in), the console's own routes at /api behind the same
 * guard, and the built console. It listens on this machine only. Mutating calls from other sites are refused.
 */
export function createConsoleApp(c: ConsoleContext, o: { staticDir?: string; desktop?: DesktopOptions } & Pick<AppOptions, 'apiKey'> = {}) {
  const app = new Hono()
  // what the API and the console routes do not handle themselves (the desktop shell's route, the web files)
  app.onError((e, ctx) => {
    c.p.log.error('request failed', requestFields(ctx, e, 500))
    return ctx.text('Internal Server Error', 500)
  })

  // desktop mode (only the desktop shell turns it on): stricter checks than the ones below, and the shell's own sign-in route
  if (o.desktop) {
    app.use('*', desktopGuard(o.desktop))
    app.route('/desktop', desktopRoutes(c, o.desktop))
  }

  app.use('*', async (ctx, next) => {
    const host = ctx.req.header('host') ?? ''
    if (host && !LOCAL_HOST.test(host)) return ctx.json({ error: 'This console only answers on this machine.' }, 403)
    if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') {
      const origin = ctx.req.header('origin')
      if (origin && new URL(origin).host !== host) return ctx.json({ error: 'Requests from other sites are refused.' }, 403)
    }
    await next()
  })

  // after a password is changed or reset, the file with the generated first password is no longer true: delete it
  app.use('/v1/auth/password*', async (ctx, next) => {
    await next()
    if (ctx.req.method === 'POST' && ctx.res.status < 300) await firstLoginPending(c).catch(() => undefined)
  })

  registerRoutes(CONSOLE_ROUTES)
  app.route('/', createApp(c.p, { apiKey: o.apiKey, blueprints: c.blueprints, oauthDonePage: !!o.desktop, mount: (a) => void a.route('/api', builderRoutes(c)) }))

  const dir = o.staticDir
  if (dir && existsSync(join(dir, 'index.html'))) {
    const rel = relative(process.cwd(), dir).replaceAll(String.fromCharCode(92), '/') || '.'
    app.use('/*', serveStatic({ root: rel }))
    app.get('*', (ctx) => ctx.html(readFileSync(join(dir, 'index.html'), 'utf8'))) // the console routes itself in the browser
  } else {
    app.get('/', (ctx) => ctx.text('The console is not built yet. Run: pnpm console:build', 503))
  }
  return app
}
