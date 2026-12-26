import { errorMessage } from '@ap/control-api'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { exitOnCrash, startTimers } from '@ap/control-api'
import { workerConcurrency } from '@ap/services'
import { createConsoleApp } from './app.ts'
import { createConsoleContext, defaultRepoRoot, ensureFirstOwner, FIRST_LOGIN_FILE } from './context.ts'
import { DatabaseStartError } from './database.ts'
import { lockFolder } from './folder-lock.ts'
import { onOwnComputer } from './run-with.ts'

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

// before the database is opened: two programs in the same built-in database damage it, and the port is only taken after that
const dataDir = process.env.JIFFY_DATA_DIR ?? join(defaultRepoRoot, '.data', 'console')
if (!(await lockFolder(dataDir))) {
  console.error(`Code Hands AI is already running with the data in ${dataDir}. Use the one that is open, or stop it first with Ctrl+C in its terminal.`)
  process.exit(1)
}

const c = await createConsoleContext({ scriptFile: process.env.JIFFY_AI_SCRIPT, dataDir, clientsDir: process.env.JIFFY_CLIENTS_DIR, port, localPrograms: onOwnComputer(process.env) }).catch((e) => {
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
  console.log(`Find the new agency owner login in ${join(c.dataDir, FIRST_LOGIN_FILE)} (outside git). It is deleted when you change the password, and the console asks you to change it after you sign in.`)
} else if (owner.created) {
  console.log('An agency owner was created using the configured login.')
} else {
  console.log(`Sign in with the agency owner account. For password recovery, stop this console and run: pnpm ops reset-link --email <address> --data-dir "${join(c.dataDir, 'platform')}"`)
}
console.log('Workers, schedules, alerts and review notices run in this process. Your client folders are in clients/<workspace>/. Press Ctrl+C to stop.')

if (!flag('no-open') && !process.env.CI) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  try {
    const child = spawn(cmd[0] as string, cmd[1] as string[], { stdio: 'ignore', detached: true })
    // a missing program (no xdg-open) is reported as an event, not thrown: without this listener it ends the process
    child.on('error', () => {})
    child.unref()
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
