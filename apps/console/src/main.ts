import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { exitOnCrash, startTimers } from '@ap/control-api'
import { workerConcurrency } from '@ap/services'
import { createConsoleApp } from './app.ts'
import { createConsoleContext, defaultRepoRoot, ensureFirstOwner, FIRST_LOGIN_FILE } from './context.ts'
import { DatabaseStartError } from './database.ts'

const args = process.argv.slice(2)
const flag = (n: string) => args.includes(`--${n}`)
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 ? args[i + 1] : undefined
}

const port = Number(opt('port') ?? process.env.PORT ?? 8788)
const staticDir = join(defaultRepoRoot, 'apps', 'console', 'dist')

if (!existsSync(join(staticDir, 'index.html'))) {
  console.error('The console is not built yet. Run: pnpm console:build   (or use: pnpm start, which builds first)')
  process.exit(1)
}

const c = await createConsoleContext({ scriptFile: process.env.JIFFY_AI_SCRIPT, dataDir: process.env.JIFFY_DATA_DIR, clientsDir: process.env.JIFFY_CLIENTS_DIR, port }).catch((e) => {
  if (!(e instanceof DatabaseStartError)) throw e
  console.error(e.message)
  process.exit(1)
})
const owner = await ensureFirstOwner(c)

// everything one machine needs: the worker for runs, and what happens by the clock (schedules, mail, alerts, review notices)
const loop = c.p.worker.loop(300, workerConcurrency())
const timers = startTimers(c.p, { mailMs: Number(process.env.AP_MAIL_POLL_MS ?? 60_000) })

const server = serve({ fetch: createConsoleApp(c, { staticDir }).fetch, port, hostname: '127.0.0.1' })
const url = `http://127.0.0.1:${port}`
console.log(`Code Hands AI is running: ${url}`)
if (owner.created && owner.password) {
  // the password itself is never printed: this output often ends up in a log
  console.log(`First start: an agency owner was created. Email: ${owner.email}`)
  console.log(`The password is in ${join(c.dataDir, FIRST_LOGIN_FILE)} (outside git). Change it after you sign in: the file is then deleted. Or set JIFFY_OWNER_PASSWORD before the first start.`)
} else if (owner.created) {
  console.log(`First start: an agency owner was created. Email: ${owner.email}  Password: the one in JIFFY_OWNER_PASSWORD`)
} else {
  console.log(`Sign in as ${owner.email} (the first password is in the first-login file, until you change it). Lost it? pnpm ops reset-link --email ${owner.email}`)
}
console.log('Workers, schedules, alerts and review notices run in this process. Your client folders are in clients/<workspace>/. Press Ctrl+C to stop.')

if (!flag('no-open') && !process.env.CI) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  try {
    spawn(cmd[0] as string, cmd[1] as string[], { stdio: 'ignore', detached: true }).unref()
  } catch {
    /* the address is printed above */
  }
}

const stop = async () => {
  await timers.stop()
  await loop.stop()
  server.close()
  await c.close()
  process.exit(0)
}
process.on('SIGINT', stop)
exitOnCrash(c.p.log, async () => {
  console.error('Code Hands AI stopped after an error it could not recover from; the line above says what happened. Start it again: nothing saved is lost.')
  await c.close()
})
process.on('SIGTERM', stop)
