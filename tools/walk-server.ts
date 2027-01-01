/**
 * A copy of the console for looking at every screen without spending anything: stand-in Claude Code and Codex programs
 * (slow on purpose, so the progress shows), a scripted model for Build it, a stand-in network for connection tests,
 * and a client folder that is already built, deployed and run once.
 *
 *   pnpm console:build, or build elsewhere so a running pnpm start keeps its files:
 *   pnpm --filter @ap/console exec vite build --outDir ../../../.data/walk-dist --emptyOutDir
 *   npx tsx tools/walk-server.ts --port 8791 --data .data/walk --dist .data/walk-dist   (add --desktop for the desktop app's projects mode)
 *
 * Sign in as owner@codehands.local with the password printed on start. It never calls a real model or system, and it uses its own
 * data folder, so it can run next to `pnpm start`.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { ScriptedProvider } from '@ap/ai-providers'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../packages/builder/test/fixture.ts'
import { fakeFetch } from '../tests/connectors-helpers.ts'
import { seedOperate } from './walk-operate.ts'
import { seedRunPages } from './walk-runs.ts'
import { seedJudges } from './walk-judges.ts'
import { createConsoleApp, createConsoleContext, defaultRepoRoot, ensureFirstOwner } from '../apps/console/src/index.ts'

const args = process.argv.slice(2)
const opt = (n: string, d: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d)
const port = Number(opt('port', '8791'))
const data = resolve(defaultRepoRoot, opt('data', '.data/walk'))
const delay = opt('delay', '6000')
/** `--desktop` turns on the desktop app's projects mode, with one project already made, so the project screens and switcher can be looked at. */
const desktop = args.includes('--desktop')
/** `--keep` starts on the data of the last time, with the runs that were made since, and seeds nothing again. */
const kept = args.includes('--keep') && existsSync(join(data, 'console'))
if (!kept) rmSync(data, { recursive: true, force: true })
mkdirSync(data, { recursive: true })

const REPLY = JSON.stringify({
  say: 'I understood the process: customers write in and a person answers.',
  spec_patch: { trigger: { kind: 'email', description: 'A customer writes in' } },
  checklist: { trigger: { status: 'known', note: 'email' } },
  questions: [{ topic: 'systems', text: 'Which helpdesk do you use today?', why: 'Only you know which system holds your tickets.' }],
  ready: false,
})
const fake = join(defaultRepoRoot, 'packages', 'ai-providers', 'test', 'fake-cli.mjs')
const net = fakeFetch((r) => (r.url.includes('hubapi') ? { json: { results: [] } } : r.url.includes('slack.com') ? { json: { ok: true, user: 'jiffy-bot' } } : { json: { ok: true } }))
const scripted = new ScriptedProvider([...SCRIPT_REPLIES, { files: [{ path: 'components/code/summarise-order/component.ts', content: COMPONENT_TS }], notes: 'Wrote the summary component.' }])

const c = await createConsoleContext({
  dataDir: join(data, 'console'), clientsDir: join(data, 'clients'), connectorFetch: net.fetch, extraProviders: [scripted],
  env: { PATH: process.env.PATH, PORT: String(port), FAKE_MODE: 'claude', FAKE_ANSWER: REPLY, FAKE_DELAY_MS: delay, FAKE_API_KEY_SOURCE: 'ANTHROPIC_API_KEY', ANTHROPIC_BASE_URL: undefined } as NodeJS.ProcessEnv,
  claude: { command: process.execPath, prefixArgs: [fake] },
  ...(desktop ? { projects: { registryFile: join(data, 'projects.json') } } : {}),
  codex: { command: 'definitely-not-installed' },
})
const owner = await ensureFirstOwner(c)
const app = createConsoleApp(c, { staticDir: resolve(defaultRepoRoot, opt('dist', 'apps/console/dist')) })
const T = c.tenant
const token = kept ? '' : (await c.p.accounts.login(owner.email, owner.password!)).token
const call = async (method: string, path: string, body?: unknown, tenant = T) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': tenant }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json() as Promise<any>
}

let runPages: unknown = 'the ones of the last time'
let judges: unknown = runPages
if (!kept) {
  if (desktop) await call('POST', '/api/projects', { name: 'Acme orders', location: join(data, 'projects'), identity: { name: 'Walk User', email: 'walk@example.com' } })

  // a client folder, built, deployed and run once, so the Code tab, the canvas and Runs have something to show
  const first = await call('POST', '/api/interviews', { client: 'Demo Orders', provider: 'scripted', blueprint: 'none', text: 'Orders come in by email and we put them into our ERP.' })
  const id = first.interview.id
  await call('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q1', text: 'An ERP we read, and write orders to' }, { questionId: 'q2', text: 'Safe when all products exist and the total is under 10000' }] })
  await call('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q3', text: 'Stop and retry' }] })
  await call('POST', `/api/interviews/${id}/generate`)
  const b = await call('POST', '/api/clients/demo-orders/builds', { provider: 'scripted', boxes: 'all' })
  await c.buildsFor(T).idle()
  await call('POST', `/api/builds/${b.id}/accept`)
  await call('POST', '/api/clients/demo-orders/deploy')
  const samples = await call('GET', '/api/clients/demo-orders/samples')
  await call('POST', '/api/clients/demo-orders/run', { input: samples[0].input })
  await c.p.worker.drain()
  await seedOperate(c)
  runPages = await seedRunPages(c)
  judges = await seedJudges(c)
  await c.p.accounts.createWorkspace({ id: 'acme-support', name: 'Acme Support' }, 'walk')
  await c.p.accounts.createUser({ email: 'client@jiffy.local', password: 'a long walkthrough phrase', role: 'client-admin', tenantId: 'acme-support' })
  // the client's own workspace has tickets too, so its Runs, Review and Playground are not empty
  const tickets = '/api/workflows/support-ticket-triage'
  const { samples: acme } = await call('GET', `${tickets}/samples`, undefined, 'acme-support')
  for (const x of acme.slice(0, 5)) await call('POST', `${tickets}/test-run`, { sample: x.id }, 'acme-support')
  await c.p.worker.drain()
}

const loop = c.p.worker.loop(300)
const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' })
console.log(`Walk server on http://127.0.0.1:${port}`)
console.log(`Runs to look at: ${JSON.stringify(runPages)}`)
console.log(`Judges to look at: ${JSON.stringify(judges)}`)
if (!kept) console.log(`Owner: ${owner.email} / ${owner.password}   Client admin: client@jiffy.local / a long walkthrough phrase (workspace acme-support)`)
const stop = async () => {
  await loop.stop()
  server.close()
  await c.close()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
