import { existsSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp, type Platform } from '@ap/control-api'

/**
 * What `ops api` serves: the control API, and the built console (`pnpm console:build`) when it is there, so a person who
 * follows a review link has a page to sign in on. The console's builder routes (/api) are not part of it: building
 * happens on the owner's machine. Sign-in, permissions and every call are the control API's own.
 */
export function createHostedApp(p: Platform, webDir: string) {
  const origins = (process.env.AP_CORS_ORIGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  // the ingress ends TLS, so the app sees http while the browser says https: the console's own address is trusted
  const app = createApp(p, { corsOrigins: [...origins, new URL(p.consoleUrl).origin] })
  const index = join(webDir, 'index.html')
  if (!existsSync(index)) return app
  const page = readFileSync(index, 'utf8')
  const files = serveStatic({ root: relative(process.cwd(), webDir).split(sep).join('/') || '.' })
  const isApi = (path: string) => /^\/(v1|api|hr|hooks)(\/|$)/.test(path)
  app.use('/*', (c, next) => (isApi(c.req.path) ? next() : files(c, next)))
  app.get('*', (c) => (isApi(c.req.path) ? c.notFound() : c.html(page)))
  return app
}
