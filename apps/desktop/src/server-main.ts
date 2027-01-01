import { errorMessage } from '@ap/console'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { createConsoleApp, createConsoleContext, DatabaseStartError, defaultProjectsLocation, ensureFirstOwner, licenceSeller, onOwnComputer, startTimers } from '@ap/console'
import { positiveInt, RUN_QUEUE, workerConcurrency } from '@ap/services'
import { BUSY_MARK, lockFolder, READY_MARK, STEP_MARK } from './shell-lib.ts'

/**
 * The console server of the desktop app, in one process: the API, the console routes, the workers, the timers
 * (schedules, mail polling, alerts, review notices) and the database. The Electron shell starts it with the settings below (environment) and a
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
// one server per data folder: two would open the same database files. server.pid only says which process to name.
const pidFile = join(dataDir, 'server.pid')
if (!(await lockFolder(dataDir))) {
  let other = ''
  try {
    other = ` (process ${Number(readFileSync(pidFile, 'utf8').trim())})`
  } catch {
    /* it has not written the file yet */
  }
  fail(`Another Code Hands AI server${other} is using ${dataDir}. Quit it first.`, 4)
}
writeFileSync(pidFile, String(process.pid))

// the serve-static helper reads paths relative to the working folder: stay on the same drive as the web files
process.chdir(dirname(staticDir))

/** The seller that the build wrote into the app, else the one in the environment. A wrong setting leaves the licence out. It must not keep the app from starting. */
const seller = (() => {
  try {
    const built = join(here, 'licence.json')
    return licenceSeller(existsSync(built) ? JSON.parse(readFileSync(built, 'utf8')) : env)
  } catch (e) {
    console.error(`No Licence screen: ${errorMessage(e)}`)
  }
})()

const tsc = env.JIFFY_TSC ? { command: env.JIFFY_TSC } : undefined
const c = await createConsoleContext({
  repoRoot,
  dataDir,
  scriptFile: env.JIFFY_AI_SCRIPT,
  licence: seller && { seller, computer: hostname() },
  port,
  keepCopyBeforeUpgrade: true,
  localPrograms: onOwnComputer(env),
  onProgress: (step) => console.log(STEP_MARK + step),
  projects: { registryFile: join(dataDir, 'projects.json'), sdk: { root: repoRoot, zodDir }, open: env.JIFFY_OPEN_PROJECT || undefined, first: defaultProjectsLocation(env) },
  tools: { librarySrc: join(repoRoot, 'packages', 'components', 'src'), ...(tsc ? { tsc } : {}) },
}).catch((e) => {
  // one plain line, because the shell shows the last lines of this output to the owner
  if (!(e instanceof DatabaseStartError)) throw e
  rmSync(pidFile, { force: true })
  // 5: another database could be used instead. 6: it is the built-in one that failed.
  return fail(e.message, e.builtin ? 6 : 5)
})
const owner = await ensureFirstOwner(c, { desktop: true })

// the built-in database is ours alone, so work still marked as running was cut off when the app last ended
if (c.database.source === 'builtin') await c.p.queue.releaseActive(RUN_QUEUE)
const workers = c.p.worker.loop(300, workerConcurrency(env))
const timers = startTimers(c.p)
const stopLicence = c.licence?.watch()

const server = serve({ fetch: createConsoleApp(c, { staticDir, desktop: { secret, port, ownerEmail: owner.email } }).fetch, port, hostname: '127.0.0.1' })
await new Promise<void>((resolveListen) => {
  server.once('listening', () => resolveListen())
  server.once('error', (e: NodeJS.ErrnoException) => fail(e.code === 'EADDRINUSE' ? `Port ${port} is in use.` : String(e), 3))
})

let stopping = false
const stop = async () => {
  if (stopping) return
  stopping = true
  try {
    stopLicence?.()
    await timers.stop()
    // the shell kills this process 20 s after it asks it to stop, so jobs are handed back sooner than on a server
    await workers.stop(positiveInt(env.AP_WORKER_DRAIN_MS, 10_000))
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
  else if (String(d).includes('busy?')) void c.p.queue.stats(RUN_QUEUE).then((s) => console.log(BUSY_MARK + (s.active ?? 0)), () => console.log(BUSY_MARK + 0))
})
process.stdin.on('end', () => void stop())
process.stdin.on('close', () => void stop())
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
process.on('uncaughtException', (error) => c.p.log.error('uncaught exception', { error: errorMessage(error) }))
process.on('unhandledRejection', (error) => c.p.log.error('unhandled rejection', { error: errorMessage(error) }))

console.log(`${READY_MARK}${JSON.stringify({ port, pid: process.pid })}`)
