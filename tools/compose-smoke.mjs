// Starts the compose stack from nothing with generated secrets and checks that it works: a workflow runs, waits for a
// person, survives a restart of the api and worker, is approved and finishes; files can be written; a dump restores
// onto an empty database server. Only stand-ins: no model is called and nothing leaves the machine.
//
//   node tools/compose-smoke.mjs
//
// Needs Docker with the compose plugin, ports 18080 and 18443, and no .env file in the repository (it writes its own
// and removes it). It runs as the compose project codehands-smoke and removes that project's volumes at the end.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const envFile = join(root, '.env')
const BASE = 'http://localhost:18080'
const PROJECT = 'codehands-smoke'

if (existsSync(envFile)) {
  console.error('There is a .env here. This script writes its own, so run it in a clean checkout.')
  process.exit(2)
}

const secret = () => randomBytes(24).toString('hex')
const secrets = { POSTGRES_PASSWORD: secret(), AP_SETUP_TOKEN: secret(), AP_API_KEY: secret(), AP_EXECUTION_KEY: randomBytes(32).toString('hex') }
const ownerPassword = secret()
const hidden = [...Object.values(secrets), ownerPassword]
if (process.env.GITHUB_ACTIONS) for (const s of hidden) console.log(`::add-mask::${s}`)
const hide = (text) => hidden.reduce((t, s) => t.split(s).join('***'), text)

const settings = { ...secrets, SITE_ADDRESS: ':80', AP_PUBLIC_URL: BASE, AP_CONSOLE_URL: BASE, HTTP_PORT: '18080', HTTPS_PORT: '18443' }
const env = readFileSync(join(root, 'deploy/env/agency-cloud.env.example'), 'utf8')
  .split('\n')
  .map((line) => {
    const key = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]
    return key && key in settings ? `${key}=${settings[key]}` : line
  })
  .join('\n')

function run(command, args, o = {}) {
  console.log(`$ ${command} ${args.join(' ')}`)
  const r = spawnSync(command, args, { cwd: root, env: { ...clean, COMPOSE_PROJECT_NAME: PROJECT }, stdio: 'inherit', ...o })
  if (r.status !== 0) throw new Error(`${command} ${args[0]} failed (${r.status})`)
}

/** Tags a copy of this commit with another version number, goes back, and lets the script upgrade to it. */
function upgrade(version) {
  const git = (...args) => run('git', ['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.test', ...args])
  const file = join(root, 'package.json')
  writeFileSync(file, readFileSync(file, 'utf8').replace(/"version": "[^"]*"/, `"version": "${version}"`))
  git('commit', '--quiet', '-am', 'smoke: a next version')
  git('tag', `v${version}`)
  git('checkout', '--quiet', 'HEAD~1')
  run('sh', ['deploy/upgrade.sh', `v${version}`])
}

/** Variables of this shell would win over the .env written here. */
const clean = { ...process.env }
for (const k of [...Object.keys(settings), 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DATABASE_URL', 'SMTP_URL', 'APP_IMAGE', 'APP_IMAGE_REPO']) delete clean[k]

function compose(args, o = {}) {
  console.log(`$ docker compose ${args.join(' ')}`)
  const r = spawnSync('docker', ['compose', '-p', PROJECT, ...args], { cwd: root, env: clean, input: o.input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(`docker compose ${args[0]} failed (${r.status}):\n${hide(String(r.stderr)).slice(-4000)}`)
  return r.stdout
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function until(what, check, seconds = 180) {
  const end = Date.now() + seconds * 1000
  let last
  while (Date.now() < end) {
    try {
      const out = await check()
      if (out) return out
    } catch (e) {
      last = e
    }
    await sleep(2000)
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${hide(last.message)}` : ''}`)
}

let token
async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-tenant-id': 'smoke', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${hide(text).slice(0, 500)}`)
  return text ? JSON.parse(text) : undefined
}

const workerReady = ['exec', '-T', 'worker', 'node', '-e', "fetch('http://127.0.0.1:8788/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
async function ready() {
  await until('the api', async () => (await fetch(`${BASE}/readyz`, { signal: AbortSignal.timeout(5000) })).ok)
  await until('the worker', async () => (compose(workerReady), true))
}
const status = async (runId) => (await api('GET', `/v1/runs/${runId}`)).run.status
const step = (s) => console.log(`\n== ${s}`)

let failed = false
try {
  writeFileSync(envFile, env, { mode: 0o600 })
  compose(['config', '--quiet'])

  step('build and start from nothing')
  compose(['up', '-d', '--build'])
  await ready()

  step('first owner, a workspace and a workflow with a review step')
  token = (await api('POST', '/v1/auth/setup', { email: 'smoke@example.test', password: ownerPassword, setupToken: secrets.AP_SETUP_TOKEN })).token
  await api('POST', '/v1/workspaces', { id: 'smoke', name: 'Smoke' })
  const yaml = readFileSync(join(root, 'tools/compose-smoke.workflow.yaml'), 'utf8')
  const bundle = await api('POST', '/v1/workflows/smoke/bundles', { yaml })
  await api('POST', '/v1/workflows/smoke/labels', { label: 'live', bundleId: bundle.id })
  const { runId } = await api('POST', '/v1/workflows/smoke/runs', { input: { messageId: 'smoke-1', from: 'sender@example.test', subject: 'please check', body: 'smoke' } })
  await until('the run to wait for a person', async () => (await status(runId)) === 'waiting')

  step('the api and worker can write to the files volume')
  for (const s of ['api', 'worker']) compose(['exec', '-T', s, 'sh', '-c', `echo ${s} > /data/files/.smoke-${s} && cat /data/files/.smoke-${s}`])

  step('restart the api and worker, then approve')
  compose(['restart', 'api', 'worker'])
  await ready()
  if (!String(compose(['logs', '--no-color', 'worker'])).includes('worker stopped')) throw new Error('the worker was not stopped cleanly: the stop signal did not reach it')
  if ((await status(runId)) !== 'waiting') throw new Error('the run did not keep waiting over the restart')
  const review = (await api('GET', '/v1/reviews')).find((r) => r.runId === runId)
  if (!review) throw new Error('the review is not listed')
  await api('POST', `/v1/reviews/${review.id}/answer`, { decision: 'approved' })
  await until('the run to finish', async () => (await status(runId)) === 'finished')

  step('back up, check the dump, and restore it onto an empty database server')
  compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', '/bin/sh', 'backup', '/deploy/backup.sh'])
  compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', '/bin/sh', 'backup', '/deploy/restore-test.sh'])
  // the dump, the copy of the files, and the checksum of each
  const saved = compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', '/bin/sh', 'backup', '-c', 'cd /backups && n="$(ls -1t *.dump | head -n 1)" && n="${n%.dump}" && tar -cf - "$n".*'])
  compose(['down', '-v'])
  compose(['up', '-d', '--wait', 'postgres'])
  const restore = ['run', '--rm', '-T', '--no-deps', '-v', `${PROJECT}_files:/restore`, '--entrypoint', '/bin/sh', 'backup', '-c']
  const last = 'sh /deploy/restore.sh "$(ls -1t /backups/*.dump | head -n 1)"'
  compose([...restore, `tar -xf - -C /backups && ${last}`], { input: saved })
  // and once more over a database that holds tables, which is the other path through the script
  compose([...restore, last])
  compose(['up', '-d'])
  await ready()
  compose(['exec', '-T', 'api', 'sh', '-c', 'cat /data/files/.smoke-worker && echo again > /data/files/.smoke-api'])
  token = undefined
  token = (await api('POST', '/v1/auth/login', { email: 'smoke@example.test', password: ownerPassword })).token
  if ((await status(runId)) !== 'finished') throw new Error('the restored database does not have the finished run')

  // only on a CI runner: it commits and tags in the checkout to make a next version to upgrade to
  if (process.env.GITHUB_ACTIONS) {
    step('upgrade to a next version with deploy/upgrade.sh')
    upgrade('999.0.0')
    await ready()
    if (!String(compose(['exec', '-T', 'api', 'node', '--import', 'tsx', 'apps/cli/src/ops.ts', 'version'])).includes('999.0.0')) throw new Error('the upgraded api is not the new version')
    token = (await api('POST', '/v1/auth/login', { email: 'smoke@example.test', password: ownerPassword })).token
    if ((await status(runId)) !== 'finished') throw new Error('the upgraded stack does not have the finished run')
  }

  console.log('\nCOMPOSE SMOKE TEST PASSED')
} catch (e) {
  failed = true
  console.error(`\nCOMPOSE SMOKE TEST FAILED: ${hide(e.message)}`)
  try {
    console.error(hide(String(compose(['logs', '--no-color', '--tail', '200']))))
  } catch (logs) {
    console.error(`no logs: ${hide(logs.message)}`)
  }
} finally {
  try {
    compose(['down', '-v', '--remove-orphans'])
  } finally {
    rmSync(envFile, { force: true })
  }
}
process.exit(failed ? 1 : 0)
