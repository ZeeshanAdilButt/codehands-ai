import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { createConsoleApp, createConsoleContext, DatabaseStartError, ensureFirstOwner } from '@ap/console'
import { READY_MARK } from './shell-lib.ts'

/**
 * The console server of the desktop app, in one process: the API, the console routes, the workers, the schedules
 * loop, the alert check and the database. The Electron shell starts it with the settings below (environment) and a
 * secret made for this launch. It listens on 127.0.0.1 only, says `JIFFY_READY {"port":N}` on stdout when it is up,
 * and closes everything cleanly when a line "stop" arrives on stdin, when stdin closes (the shell is gone), or on SIGTERM / SIGINT.
 */
const env = process.env
const fail = (msg: string, code = 2): never => {
  console.error(msg)
  process.exit(code)
}

const dataDir = env.JIFFY_DATA_DIR ?? fail('JIFFY_DATA_DIR is not set.')
const port = Number(env.JIFFY_PORT)
const secret = env.JIFFY_DESKTOP_SECRET ?? ''
if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('JIFFY_PORT must be a port number.')
if (secret.length < 24) fail('JIFFY_DESKTOP_SECRET must be at least 24 characters.')

// the files that ship with the app (blueprints, the component library sources, the SDK sources) sit in `repo/` next to this script
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(env.JIFFY_REPO_ROOT ?? join(here, 'repo'))
const staticDir = resolve(env.JIFFY_STATIC_DIR ?? join(here, 'web'))
const require = createRequire(import.meta.url)
const zodDir = env.JIFFY_ZOD_DIR ?? dirname(require.resolve('zod/package.json'))

mkdirSync(dataDir, { recursive: true })
// one server per data folder: two would open the same database files
const pidFile = join(dataDir, 'server.pid')
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
if (existsSync(pidFile)) {
  const old = Number(readFileSync(pidFile, 'utf8').trim())
  if (old && old !== process.pid && alive(old)) fail(`Another Code Hands AI server (process ${old}) is using ${dataDir}. Quit it first.`, 4)
}
writeFileSync(pidFile, String(process.pid))

// the serve-static helper reads paths relative to the working folder: stay on the same drive as the web files
process.chdir(dirname(staticDir))

const tsc = env.JIFFY_TSC ? { command: env.JIFFY_TSC } : undefined
const c = await createConsoleContext({
  repoRoot,
  dataDir,
  scriptFile: env.JIFFY_AI_SCRIPT,
  projects: { registryFile: join(dataDir, 'projects.json'), sdk: { root: repoRoot, zodDir }, open: env.JIFFY_OPEN_PROJECT || undefined },
  tools: { librarySrc: join(repoRoot, 'packages', 'components', 'src'), ...(tsc ? { tsc } : {}) },
}).catch((e) => {
  // one plain line, because the shell shows the last lines of this output to the owner
  if (!(e instanceof DatabaseStartError)) throw e
  rmSync(pidFile, { force: true })
  return fail(e.message, 5)
})
const owner = await ensureFirstOwner(c, { desktop: true })

const workers = c.p.worker.loop(300)
const schedules = c.p.quality.schedules.loop(15_000)
const alerts = setInterval(async () => {
  for (const t of await c.p.services.admin.tenants()) await c.p.quality.alerts.evaluate(t.id).catch((e) => console.error('alert check failed', e))
}, 60_000)

const server = serve({ fetch: createConsoleApp(c, { staticDir, desktop: { secret, port, ownerEmail: owner.email } }).fetch, port, hostname: '127.0.0.1' })
await new Promise<void>((resolveListen) => {
  server.once('listening', () => resolveListen())
  server.once('error', (e: NodeJS.ErrnoException) => fail(e.code === 'EADDRINUSE' ? `Port ${port} is in use.` : String(e), 3))
})

let stopping = false
const stop = async () => {
  if (stopping) return
  stopping = true
  clearInterval(alerts)
  try {
    await schedules.stop()
    await workers.stop()
    server.close()
    ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
    await c.close() // releases the database files
  } finally {
    rmSync(pidFile, { force: true })
    process.exit(0)
  }
}
// the shell writes "stop" to stdin, or closes it by going away: either way, close everything cleanly
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  if (String(d).includes('stop')) void stop()
})
process.stdin.on('end', () => void stop())
process.stdin.on('close', () => void stop())
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
process.on('uncaughtException', (e) => console.error('uncaught', e))
process.on('unhandledRejection', (e) => console.error('unhandled', e))

console.log(`${READY_MARK}${JSON.stringify({ port, pid: process.pid })}`)
