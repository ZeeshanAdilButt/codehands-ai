import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { createApp, type Env } from '../src/app.ts'
import { openDatabase } from './sqlite.ts'

/** `pnpm observe`: the module on this computer, with a file for a database and nobody to sign in. */
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
mkdirSync(here('../../../.data'), { recursive: true })
const env: Env = { DB: openDatabase(here('../../../.data/observe.sqlite')), LOCAL_USER: 'you@this-computer' }
const port = Number(process.env.OBSERVE_PORT ?? 8795)

const app = createApp()
const site = new Hono()
site.all('/api/*', (c) => app.fetch(c.req.raw, env))
site.all('/v1/*', (c) => app.fetch(c.req.raw, env))
site.use('*', serveStatic({ root: here('../dist') }))
serve({ fetch: site.fetch, port, hostname: '127.0.0.1' }, () => console.log(`Observability is at http://127.0.0.1:${port}`))
