import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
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

const c = await createConsoleContext({ scriptFile: process.env.JIFFY_AI_SCRIPT, dataDir: process.env.JIFFY_DATA_DIR, clientsDir: process.env.JIFFY_CLIENTS_DIR }).catch((e) => {
  if (!(e instanceof DatabaseStartError)) throw e
  console.error(e.message)
  process.exit(1)
})
const owner = await ensureFirstOwner(c)

// everything one machine needs: the worker for runs, the schedules loop, and a check of the alert rules every minute
const loop = c.p.worker.loop(300)
const scheduleLoop = c.p.quality.schedules.loop(15_000)
const mailLoop = c.p.startMailboxPolling(Number(process.env.AP_MAIL_POLL_MS ?? 60_000))
const checkAlerts = async () => {
  for (const t of await c.p.services.admin.tenants()) await c.p.quality.alerts.evaluate(t.id).catch((e) => console.error('alert check failed', e))
}
const alertTimer = setInterval(() => void checkAlerts().catch((e) => console.error(`alert check failed: ${(e as Error).message}`)), 60_000)

const server = serve({ fetch: createConsoleApp(c, { staticDir }).fetch, port, hostname: '127.0.0.1' })
const url = `http://127.0.0.1:${port}`
console.log(`Code Hands AI is running: ${url}`)
if (owner.created && owner.password) {
  console.log(`First start: an agency owner was created. Email: ${owner.email}  Password: ${owner.password}`)
  console.log('Shown once. Change it after you sign in, or set JIFFY_OWNER_PASSWORD before the first start.')
  console.log(`Also saved to ${join(c.dataDir, FIRST_LOGIN_FILE)} (outside git). It is deleted when you change the password, and the console asks you to change it after you sign in.`)
} else if (owner.created) {
  console.log(`First start: an agency owner was created. Email: ${owner.email}  Password: the one in JIFFY_OWNER_PASSWORD`)
} else {
  console.log(`Sign in as ${owner.email} (the password was shown on the first start). Lost it? pnpm ops reset-link --email ${owner.email}`)
}
console.log('Workers, schedules and alerts run in this process. Your client folders are in clients/<workspace>/. Press Ctrl+C to stop.')

if (!flag('no-open') && !process.env.CI) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  try {
    spawn(cmd[0] as string, cmd[1] as string[], { stdio: 'ignore', detached: true }).unref()
  } catch {
    /* the address is printed above */
  }
}

const stop = async () => {
  clearInterval(alertTimer)
  mailLoop.stop()
  await scheduleLoop.stop()
  await loop.stop()
  server.close()
  await c.close()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
