import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { FakeBroker, FakeMailbox } from '@ap/adapters'
import { createApp, createPlatform, resolveBindHost, loadEmails, registerDemoSystems, seedOrderIntake, prepareBuildJobs, WORKFLOW_FILE } from '@ap/control-api'
import { parseWorkflowYaml } from '@ap/core'
import { readFileSync } from 'node:fs'
import type { Platform } from '@ap/control-api'
import { createBlueprintRegistry } from '../../../blueprints/index.ts'

const T = 'demo-shop'
/** The part of a run's output that tests compare: what was read and checked for each attachment. */
const pickOrders = (o: any) => o.nodes.each_file.items.map((i: any) => ({ read: i.nodes.read, verify: i.nodes.verify }))
const args = process.argv.slice(2)
const cmd = args[0] ?? 'demo'
const flag = (n: string) => args.includes(`--${n}`)
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 ? args[i + 1] : undefined
}

const line = (s = '') => console.log(s)
const h = (s: string) => console.log(`\n== ${s}`)

async function statusTable(p: Platform, runs: { messageId: string; runId: string }[]) {
  for (const r of runs) {
    const d = (await p.services.runs.get(T, r.runId))!
    const boxes = d.nodes.map((n) => `${n.nodeId}${n.status === 'ok' ? '' : '(' + n.status + ')'}`).join(' > ')
    line(`  ${r.messageId.padEnd(28)} ${d.run.status.padEnd(9)} ${boxes}`)
  }
}

async function demo() {
  const dataDir = opt('data-dir') ?? (flag('keep') ? join('.data', 'demo') : undefined)
  if (dataDir) mkdirSync(dataDir, { recursive: true })
  const p = await createPlatform({ dataDir: dataDir ? join(dataDir, 'db') : undefined, documentsDir: dataDir ? join(dataDir, 'files') : undefined })
  const seed = await seedOrderIntake(p, T)
  const s = p.services

  h('1. Six synthetic emails arrive in the orders mailbox (one is delivered twice)')
  const mailbox = new FakeMailbox(true)
  const mails = loadEmails()
  mailbox.deliver(...mails, mails[0])
  const polled = await s.ingress.pollMailbox(T, 'orders-mailbox', mailbox)
  const runs = [...new Map(polled.map((x) => [x.messageId, x])).values()]
  line(`  ${polled.length} messages seen, ${runs.length} runs started, ${polled.filter((x) => x.deduped).length} duplicate ignored by its dedupe key`)

  h('2. The worker runs them (fake model, fake ERP, nothing outside)')
  await p.worker.drain()
  await statusTable(p, runs)
  line(`  ERP orders created so far: ${seed.erpApi.orders.map((o) => o.body.reference + '=' + o.id).join(', ')}`)

  h('3. Two runs are paused on the Review box. The order desk answers.')
  for (const r of await s.runs.openReviews(T)) {
    const failed = (r.data as any).lines.filter((l: any) => !l.found)
    line(`  review ${r.id.slice(-14)} on ${(r.data as any).poNumber}: ${failed.length ? 'unknown product ' + failed.map((l: any) => l.sku).join(', ') : 'total ' + (r.data as any).total + ' is above the limit'}`)
    const changes = failed.length ? { lines: (r.data as any).lines.filter((l: any) => l.found) } : undefined
    await s.runs.answerReview(T, r.id, { decision: 'approved', by: 'dana (order desk)', changes, comment: failed.length ? 'dropped the line we do not stock' : 'approved by finance' })
  }
  await p.worker.drain()
  await statusTable(p, runs)
  line(`  ERP orders now: ${seed.erpApi.orders.map((o) => o.body.reference + '=' + o.id).join(', ')}`)

  h('4. One finished run is marked correct and becomes a test case')
  const clean = runs[0]
  const caseId = await s.tests.createCaseFromRun(T, clean.runId, { name: 'clean order PO-1042', pick: pickOrders })
  line(`  test case ${caseId}`)

  h('5. Replay: same run, one prompt changed, no outside calls')
  const base = (await s.prompts.versions(T, 'read-order.main'))[0].text
  const modelBefore = p.fake.calls.length
  const apiBefore = seed.erpApi.requests.length
  const rep = await p.engine.replay({ tenantId: T, sourceRunId: clean.runId, promptTexts: { 'read-order.main': base + '\nThis customer writes quantities in boxes of 10 pieces.' } })
  const rd = (await s.runs.get(T, rep.runId))!
  const calls = rd.events.filter((e) => e.type.startsWith('call.')).map((e) => `${e.nodeId}:${e.type.slice(5)}:${e.data.noop ? 'no-op' : e.data.replayed ? 'from record' : 'LIVE'}`)
  line(`  replay ${rep.status}: qty ${((await s.runs.get(T, clean.runId))!.nodes.find((n) => n.nodeId === 'read')!.output.lines[0].qty)} -> ${rd.nodes.find((n) => n.nodeId === 'read')!.output.lines[0].qty}`)
  line(`  calls: ${calls.join(', ')}`)
  line(`  model calls made: ${p.fake.calls.length - modelBefore} (the changed box only); new requests to the ERP API: ${seed.erpApi.requests.length - apiBefore}`)

  h('6. Deployments: change the prompt for real = a new bundle, score it on the test set, the score gate decides')
  const live = (await s.deployments.labels(T, 'order-intake')).live.bundleId
  await s.prompts.addVersion(T, 'read-order.main', base + '\nThis customer writes quantities in boxes of 10 pieces.', { by: 'demo', note: 'experiment' })
  const snap = await s.prompts.snapshot(T, 'draft')
  const nb = await s.deployments.retune(T, live, { prompts: { 'read-order.main': snap['read-order.main'] } }, 'demo')
  const score = await s.tests.scoreBundle(T, 'order-intake', nb.id, { pick: pickOrders })
  line(`  candidate bundle scores ${score.score} on ${score.results.length} case(s); live bundle is unchanged`)
  try {
    await s.deployments.promote(T, 'order-intake', nb.id, 'live', { by: 'demo', minScore: 0.9 })
  } catch (e) {
    line(`  promotion refused: ${(e as Error).message}`)
  }

  h('7. Numbers from the event log')
  const sum = await s.monitoring.workflowSummary(T, 'order-intake')
  line(`  runs ${sum.runs}, finished ${sum.finished}, failed ${sum.failed}, success rate ${sum.successRate === null ? 'n/a' : Math.round(sum.successRate * 100) + '%'}, cost ${sum.costUsd.toFixed(4)} USD`)
  for (const b of (await s.monitoring.byBox(T, { workflow: 'order-intake' })).slice(0, 12)) line(`  ${b.nodeId.padEnd(8)} runs ${String(b.runs).padStart(2)} ok ${b.ok} failed ${b.failed} retries ${b.retries} avg ${b.avgMs.toFixed(0)} ms cost ${b.costUsd.toFixed(5)}`)

  h('8. Builder stub: a workflow that points at a component that does not exist yet')
  const ir = parseWorkflowYaml(readFileSync(WORKFLOW_FILE, 'utf8'))
  ir.nodes.send_mail = { use: 'actions/send-reply', label: 'Reply to the sender', config: { template: 'received' }, in: { to: '$.trigger.from', summary: '$.nodes.kind.label' } } as any
  ir.nodes.kind.in = ir.nodes.kind.in
  for (const j of prepareBuildJobs(ir, p.registry)) line(`  needs code: ${j.use} for box "${j.nodeId}": inputs ${j.contract.input.map((i) => i.field).join(', ')}; closest: ${j.closest.map((c) => c.name).join(', ') || 'none'}`)

  line('\nDone. Everything above ran in this process; no network call was made.')
  await p.close()
}

async function serveApi() {
  const dataDir = opt('data-dir') ?? process.env.DATA_DIR ?? (process.env.DATABASE_URL ? undefined : join('.data', 'api'))
  if (dataDir) mkdirSync(dataDir, { recursive: true })
  const p = await createPlatform({ dataDir: dataDir ? join(dataDir, 'db') : undefined, documentsDir: dataDir ? join(dataDir, 'files') : undefined })
  if (flag('seed') || !(await p.services.admin.tenants()).length) await seedOrderIntake(p, T)
  else await registerDemoSystems(p) // the stand-in ERP lives in this process, so a restart registers it again
  const loop = p.worker.loop(500)
  const scheduleLoop = p.quality.schedules.loop(15_000)
  const alertTimer = setInterval(async () => {
    for (const t of await p.services.admin.tenants()) await p.quality.alerts.evaluate(t.id).catch((e) => console.error('alert check failed', e))
  }, 60_000)
  const port = Number(opt('port') ?? process.env.PORT ?? 8787)
  const host = resolveBindHost(opt('host') ?? process.env.HOST, process.env.AP_API_KEY)
  // local demo: a machine key so scripts can call it; people sign in through /v1/auth (see docs/accounts.md)
  const apiKey = process.env.AP_API_KEY ?? 'dev-key'
  const server = serve({ fetch: createApp(p, { apiKey, blueprints: createBlueprintRegistry() }).fetch, port, hostname: host })
  line(`control API on http://${host}:${port}  (curl -H "authorization: Bearer ${apiKey}" -H "x-tenant-id: ${T}" -H "x-role: agency-owner" ...)`)
  const stop = async () => {
    await loop.stop()
    clearInterval(alertTimer)
    await scheduleLoop.stop()
    server.close()
    await p.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  void FakeBroker
}

if (cmd === 'demo') await demo()
else if (cmd === 'serve') await serveApi()
else {
  console.error('usage: demo [--keep|--data-dir DIR] | serve [--port N] [--host ADDR] [--seed] [--data-dir DIR]')
  process.exit(1)
}
