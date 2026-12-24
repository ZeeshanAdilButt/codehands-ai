import { readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Env, Hono } from 'hono'
import { compress } from 'hono/compress'
import { serveStatic } from '@hono/node-server/serve-static'

const isApi = (path: string) => /^\/(v1|api|hr|hooks)(\/|$)/.test(path)
const isAsset = (path: string) => path.startsWith('/assets/')

/**
 * Serves the built console from `dir`; register it after the API. The first visit is what a slow connection feels, so
 * the files are sent compressed, and the ones with a version in their name (`/assets`) are kept by the browser for good.
 * The page itself is asked for again each time, so an upgrade is seen at once.
 */
export function serveWebFiles<E extends Env>(app: Hono<E>, dir: string) {
  const root = relative(process.cwd(), dir).split(sep).join('/') || '.'
  const small = compress()
  const files = serveStatic<E>({ root })
  // only these files are compressed: the API's event streams must reach the browser line by line
  app.use('/*', (c, next) => (isApi(c.req.path) ? next() : small(c, next)))
  app.use('/*', async (c, next) => {
    if (isApi(c.req.path)) return next()
    const found = await files(c, next)
    // set on the answer itself: a header given in `onFound` is lost, because the answer is already made by then
    if (found instanceof Response) found.headers.set('cache-control', isAsset(c.req.path) ? 'public, max-age=31536000, immutable' : 'no-cache')
    return found
  })
  app.get('*', (c) => {
    // a file of an older version is gone after an upgrade: the page in its place would be read as code
    if (isApi(c.req.path) || isAsset(c.req.path)) return c.notFound()
    c.header('cache-control', 'no-cache')
    return c.html(readFileSync(join(dir, 'index.html'), 'utf8')) // the console routes itself in the browser
  })
}
