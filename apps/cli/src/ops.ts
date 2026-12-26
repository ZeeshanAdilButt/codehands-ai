import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { serve } from '@hono/node-server'
import { createLogger, createPgDatabase, createPgliteDatabase, dumpLogical, embeddedDatabaseUser, exitOnCrash, maskSecrets, migrate, restoreLogical } from '@ap/adapters'
import { AuthError, AccountService, GUEST_WORKSPACE, workerConcurrency } from '@ap/services'
import { APP_VERSION, NewerDatabaseError, schemaState, knownMigrations, createPlatform, instanceName, migrateAll, prepareGuest, registerDemoSystems, seedOrderIntake, startOperatorWatch, startTimers, startWorkerHeartbeat, statusReport, type Platform } from '@ap/control-api'
import { fileURLToPath } from 'node:url'
import { addressProblem, createHostedApp } from './web.ts'
import { loadServerBoxes } from './boxes.ts'
import { workerHealth } from './health.ts'
import { serverOptions } from './server.ts'
import { exportToFile } from './export-workflow.ts'
import { importFromFile } from './import-workflow.ts'
import type { DatabaseRoot } from '@ap/ports'

/**
 * Operator commands: what runs in a container and what the owner types on the server.
 *
 *   migrate [--status]            apply database migrations (or only list what is pending)
 *   api                           the control API, the built console if present, and the timers (no worker loop)
 *   worker                        the run worker, with its own health port
 *   create-owner --email E [--name N]   first agency owner; password from AP_OWNER_PASSWORD or --password-stdin
 *   reset-link --email E          print a password reset link (works without mail)
 *   two-factor-reset --email E    forget a person's authenticator and recovery codes, and sign them out
 *   two-factor-off                stop requiring two-step sign-in (when the account key is lost)
 *   status                        queue, heartbeats and open problems; exit 1 when one is critical
 *   outbox                        invitation and reset links that were not emailed
 *   backup --out FILE             logical backup as JSON (small installations; use pg_dump for big ones)
 *   restore --in FILE             load a logical backup into a fresh, migrated database
 *   version                       print the version of this code; opens no database
 *   export-workflow --workspace W --workflow N --out FILE [--label L | --deployment ID]
 *                                 one deployment (default: the live one) as a file, without secrets or run data
 *   import-workflow --workspace W --in FILE [--dry-run]
 *                                 that file as a new draft; --dry-run only says what would happen
 */
const args = process.argv.slice(2)
const cmd = args[0]
const flag = (n: string) => args.includes(`--${n}`)
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 ? args[i + 1] : undefined
}
const log = (s = '') => console.log(s)
const die = (s: string): never => {
  console.error(s)
  process.exit(1)
}

const dataDir = () => opt('data-dir') ?? process.env.AP_DATA_DIR

async function openRoot(): Promise<DatabaseRoot> {
  const url = process.env.DATABASE_URL
  if (url) return createPgDatabase(url)
  const dir = dataDir()
  if (!dir) return die('Set DATABASE_URL, or AP_DATA_DIR for the embedded database.')
  const db = join(dir, 'db')
  const pid = embeddedDatabaseUser(db)
  if (pid) return die(`Another program (process ${pid}) has this database open, and two at once lose data. Stop the console first, then run this again. If no console is running, delete ${db}.pid.`)
  mkdirSync(db, { recursive: true })
  return createPgliteDatabase({ dataDir: db })
}

/** A template value nobody replaced is a secret everybody knows. */
function refuseTemplateValues() {
  const left = Object.entries(process.env).filter(([k, v]) => /^(AP_|POSTGRES_|SMTP_|DATABASE_URL)/.test(k) && (v === 'CHANGE' || /:CHANGE@/.test(v ?? ''))).map(([k]) => k)
  if (left.length) die(`These settings still have the template value CHANGE: ${left.join(', ')}. Edit .env first.`)
}

async function openPlatform(): Promise<Platform> {
  refuseTemplateValues()
  // blank means not set, as .env files write it
  if (process.env.AP_PUBLIC_URL === '') delete process.env.AP_PUBLIC_URL
  const wrong = addressProblem(process.env)
  if (wrong) die(wrong)
  const dir = dataDir()
  // the migrate service has already run; the API and the worker only check (see docs/deploy.md)
  return createPlatform({ ...serverOptions(process.env), autoMigrate: false, worker: { workerId: instanceName() }, dataDir: dir && !process.env.DATABASE_URL ? join(dir, 'db') : undefined, documentsDir: process.env.AP_FILES_DIR ?? (dir ? join(dir, 'files') : undefined),
    // a busy model provider is waited out twice before its fallback, as on the console
    modelRetries: { retries: 2, backoffMs: 500 } })
}

async function waitForMigrations(root: DatabaseRoot, seconds = 120) {
  const until = Date.now() + seconds * 1000
  let trouble = ''
  for (let i = 0; Date.now() < until; i++) {
    try {
      const s = await schemaState(root)
      if (s.breaking.length) die(new NewerDatabaseError(s.breaking[0]!).message)
      if (!s.missing.length && !s.missingQuality.length) {
        if (s.unknown.length) createLogger().warn('this database was upgraded by a newer version; its changes only add, so this one carries on', { migrations: s.unknown.map((m) => m.id).join(', ') })
        return
      }
      trouble = 'the database is still missing migrations; run: ops migrate'
    } catch (e) {
      trouble = (e as Error).message
    }
    if (i === 0) createLogger().info('waiting for database migrations', { hint: 'run the migrate command' })
    await new Promise((r) => setTimeout(r, 1000))
  }
  die(trouble)
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
}

function shutdown(fn: () => Promise<void>) {
  let done = false
  const stop = async () => {
    if (done) return
    done = true
    await fn().catch(() => undefined)
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

const need = (n: string) => {
  const v = opt(n)
  return v && !v.startsWith('--') ? v : die(`--${n} needs a value. Run "pnpm ops" to see how each command is used.`)
}
const list = (names: string[]) => names.join(', ') || 'none'

async function main() {
  if (cmd === 'version') {
    log(APP_VERSION)
  } else if (cmd === 'migrate') {
    refuseTemplateValues()
    const root = await openRoot()
    if (flag('status')) {
      const s = await schemaState(root)
      const missing = new Set(s.missing)
      for (const m of knownMigrations().core) log(`${missing.has(m.id) ? 'PENDING' : 'applied'}  ${String(m.id).padStart(3)}  ${m.name}`)
      for (const m of knownMigrations().quality) log(`${s.missingQuality.includes(m.id) ? 'PENDING' : 'applied'}  quality ${m.id}  ${m.name}`)
      for (const m of s.unknown) log(`NEWER    ${String(m.id).padStart(3)}  ${m.name}`)
    } else {
      const done = await migrateAll(root)
      log(done.length ? `applied migrations: ${done.join(', ')}` : 'database is up to date')
    }
    await root.close()
  } else if (cmd === 'api') {
    const p = await openPlatform()
    await waitForMigrations(p.root)
    await p.checkExecutionKey()
    // before anything is served or run: a workflow may use a client's box
    const boxes = await loadServerBoxes(p, process.env)
    if (process.env.AP_DEMO === '1' && !(await p.services.admin.tenants()).filter((x) => x.id !== GUEST_WORKSPACE).length) await seedOrderIntake(p, 'demo')
    else if (process.env.AP_DEMO === '1') await registerDemoSystems(p)
    await prepareGuest(p)
    const port = Number(process.env.PORT ?? 8787)
    const server = serve({ fetch: createHostedApp(p, fileURLToPath(new URL('../../console/dist', import.meta.url))).fetch, port, hostname: '0.0.0.0' })
    // schedules, mail polling, alert rules and review notices: here because there is one of this process, and many workers
    const timers = startTimers(p)
    const watch = startOperatorWatch(p, { ping: true })
    p.log.info('control API listening', { port })
    const close = async () => {
      server.close()
      await watch.stop()
      await timers.stop()
      boxes.close()
      await p.close()
    }
    shutdown(close)
    exitOnCrash(p.log, close)
  } else if (cmd === 'worker') {
    const p = await openPlatform()
    await waitForMigrations(p.root)
    await p.checkExecutionKey()
    // before anything is served or run: a workflow may use a client's box
    const boxes = await loadServerBoxes(p, process.env)
    if (process.env.AP_DEMO === '1' || p.accounts.guestOn) await registerDemoSystems(p)
    const state = workerHealth()
    const loop = p.worker.loop(500, workerConcurrency(), (pass) => state.tick(pass))
    const port = Number(process.env.HEALTH_PORT ?? 8788)
    const health = createServer(async (req, res) => {
      const send = (code: number, body: object) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.url === '/healthz') return send(200, { ok: true })
      if (req.url === '/readyz') {
        const fresh = state.alive()
        const db = await p.root.query('select 1').then(() => true, () => false)
        return send(fresh && db ? 200 : 503, { ok: fresh && db, database: db ? 'up' : 'down', lastLoopSecondsAgo: state.secondsSinceLastLoop(), currentJobSeconds: state.currentJobSeconds() })
      }
      send(404, { error: 'not found' })
    }).listen(port, '0.0.0.0')
    const beat = startWorkerHeartbeat(p, instanceName(), () => state.alive(), 15_000, () => ({ pool: p.root.stats?.() }))
    const watch = startOperatorWatch(p)
    p.log.info('worker running', { healthPort: port })
    shutdown(async () => {
      p.log.info('worker stopping, after the jobs in hand')
      await watch.stop()
      await loop.stop()
      await beat.stop()
      health.close()
      boxes.close()
      await p.close()
      p.log.info('worker stopped')
    })
    // no waiting for the job in hand: the process is not to be trusted with it any more, and the queue hands it on
    exitOnCrash(p.log, async () => {
      void loop.stop()
      health.close()
      boxes.close()
      await p.close()
    })
  } else if (cmd === 'create-owner') {
    const email = opt('email') ?? die('--email is required')
    const password = flag('password-stdin') ? await readStdin() : process.env.AP_OWNER_PASSWORD
    if (!password) die('Give the password on stdin with --password-stdin, or in AP_OWNER_PASSWORD. It is never taken from the command line.')
    const root = await openRoot()
    try {
      await new AccountService(root).createUser({ email, name: opt('name') ?? '', password, role: 'agency-owner' }, { onlyIfEmpty: !flag('another'), actor: 'cli' })
      log(`created agency owner ${email}`)
    } catch (e) {
      if (e instanceof AuthError) die(e.message + (e.code === 'setup_done' ? ' (use --another to add one more owner)' : ''))
      throw e
    }
    await root.close()
  } else if (cmd === 'reset-link') {
    const email = opt('email') ?? die('--email is required')
    const root = await openRoot()
    const acc = new AccountService(root, { consoleUrl: process.env.AP_CONSOLE_URL ?? process.env.AP_PUBLIC_URL })
    const u = await acc.userByEmail(email)
    if (!u) die('no such user')
    const r = await acc.resetLinkFor(u!.id, 'cli')
    log(`${r.link}\n(valid until ${r.expiresAt}; works once)`)
    await root.close()
  } else if (cmd === 'two-factor-reset') {
    const email = opt('email') ?? die('--email is required')
    const root = await openRoot()
    const acc = new AccountService(root)
    const u = await acc.userByEmail(email)
    if (!u) die('no such user')
    await acc.resetTwoFactor(u!.id, 'cli')
    log(`two-step sign-in is off for ${u!.email}; they sign in with the password and can set it up again`)
    await root.close()
  } else if (cmd === 'two-factor-off') {
    const root = await openRoot()
    await new AccountService(root).setTwoFactorRule('off', 'cli')
    log('two-step sign-in is no longer required of anyone; people who have it on still use it')
    await root.close()
  } else if (cmd === 'status') {
    const root = await openRoot()
    const report = await statusReport(root)
    log(report.text)
    await root.close()
    // a script or a cron job can act on the exit code
    if (report.critical) process.exitCode = 1
  } else if (cmd === 'outbox') {
    const root = await openRoot()
    const rows = await new AccountService(root).outbox()
    if (!rows.length) log('nothing held')
    for (const r of rows) log(`${r.createdAt}  ${r.kind.padEnd(10)} ${r.status.padEnd(6)} ${r.to}\n    ${r.link}${r.error ? '\n    error: ' + r.error : ''}`)
    await root.close()
  } else if (cmd === 'backup') {
    const out = opt('out') ?? die('--out FILE is required')
    const root = await openRoot()
    const dump = await dumpLogical(root)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(dump), { mode: 0o600 })
    try {
      chmodSync(out, 0o600)
    } catch {
      // not every file system has modes
    }
    log(`wrote ${out}: ${Object.keys(dump.tables).length} tables, ${Object.values(dump.tables).reduce((n, r) => n + r.length, 0)} rows. It holds password hashes and client data; keep it private.`)
    await root.close()
  } else if (cmd === 'restore') {
    const file = opt('in') ?? die('--in FILE is required')
    const root = await openRoot()
    await migrateAll(root)
    const r = await restoreLogical(root, JSON.parse(readFileSync(file, 'utf8')))
    log(`restored ${r.rows} rows in ${r.tables} tables`)
    await root.close()
  } else if (cmd === 'export-workflow') {
    const o = { tenant: need('workspace'), workflow: need('workflow'), out: need('out'), label: flag('label') ? need('label') : undefined, deployment: flag('deployment') ? need('deployment') : undefined }
    if (o.label && o.deployment) die('Give --label or --deployment, not both.')
    const { deployment, pkg, out } = await exportToFile({ ...o, dataDir: dataDir() }).catch((e: Error) => die(e.message))
    log(`Exported deployment ${deployment} of ${pkg.workflow} to ${out}`)
    log(`Boxes: ${Object.keys(pkg.ir.nodes).length}. Prompts: ${list(Object.keys(pkg.prompts))}. Custom code: ${list(Object.keys(pkg.code?.components ?? {}))}.`)
    log(`The other installation needs connections: ${list(pkg.needs.connections)}. Models: ${list(pkg.needs.models)}. Data tables: ${list(pkg.needs.tables)}.`)
    log(`Hash: ${pkg.hash}`)
  } else if (cmd === 'import-workflow') {
    refuseTemplateValues()
    const dry = flag('dry-run')
    const r = await importFromFile({ tenant: need('workspace'), file: need('in'), dryRun: dry, dataDir: dataDir() }).catch((e: Error) => die(e.message))
    log(dry ? `Dry run: nothing was saved. This would import ${r.workflow} as a draft.` : `Imported ${r.workflow} as draft ${r.deployment}. What is live did not change.`)
    log(`Prompts: ${r.prompts.added.length} new (${list(r.prompts.added)}), ${r.prompts.reused.length} already here (${list(r.prompts.reused)}).`)
    if (r.missing.length) log(`Still to set up in this workspace:\n${r.missing.map((m) => `  - ${m}`).join('\n')}`)
    else log('Every connection, model and data table it needs is here.')
  } else {
    die('usage: ops migrate [--status] | api | worker | status | create-owner --email E | reset-link --email E | two-factor-reset --email E | two-factor-off | outbox | backup --out FILE | restore --in FILE | version | export-workflow --workspace W --workflow N --out FILE [--label L | --deployment ID] | import-workflow --workspace W --in FILE [--dry-run]')
  }
}

// one plain line instead of a stack trace: a stack from the database driver can carry the address and password
await main().catch((e) => die(maskSecrets(e instanceof Error ? e.message : String(e))))
