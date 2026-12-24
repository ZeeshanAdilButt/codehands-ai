/**
 * Realistic fake data for the Operate screens (runs, review, tests, deployments, schedules, alerts, cost, judges, prompt
 * proposals, models, memory): a few hundred runs over thirty days with failures of several causes, a review queue with
 * overdue and answered items, test cases scored on four deployments, judges with a confusion table, proposals, budgets,
 * schedules, alerts and memories. It calls nothing outside this process. Used by tools/walk-server.ts.
 */
import { FakeMailbox } from '@ap/adapters'
import { loadEmails } from '@ap/control-api'
import type { ConsoleContext } from '../apps/console/src/index.ts'

const mulberry = (a: number) => () => {
  a |= 0
  a = (a + 0x6d2b79f5) | 0
  let t = Math.imul(a ^ (a >>> 15), 1 | a)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

type Col = string | [string, 'json']
/** Multi-row insert in chunks. `[name, 'json']` columns are cast to jsonb. */
async function insert(c: ConsoleContext, table: string, cols: Col[], rows: unknown[][]) {
  const db = c.p.root.forTenant(c.tenant)
  const names = cols.map((x) => (typeof x === 'string' ? x : x[0]))
  for (let i = 0; i < rows.length; i += 150) {
    const chunk = rows.slice(i, i + 150)
    const args: unknown[] = []
    const values = chunk.map((r) => `(${cols.map((col, j) => { args.push(Array.isArray(col) ? JSON.stringify(r[j] ?? null) : r[j]); return `$${args.length}${Array.isArray(col) ? '::jsonb' : ''}` }).join(',')})`)
    await db.query(`insert into ${table} (${names.join(',')}) values ${values.join(',')}`, args)
  }
}

const CUSTOMERS = ['acme', 'globex', 'initech', 'umbrella', 'hooli', null]
const TRIGGERS: [string, number][] = [['email', 0.5], ['api', 0.2], ['webhook', 0.15], ['schedule', 0.15]]
const FAILURES: { node: 'model' | 'last'; error: (n: number) => string; attempts: number }[] = [
  { node: 'model', error: () => 'upstream timeout after 30 s calling the model', attempts: 3 },
  { node: 'model', error: () => 'the answer did not match the schema: sku is missing', attempts: 3 },
  { node: 'last', error: (n) => `order ${4000 + (n % 900)} was not found in the ERP`, attempts: 1 },
  { node: 'last', error: () => 'connection refused by the order API', attempts: 2 },
  { node: 'model', error: () => 'run budget of 0.50 dollars used up', attempts: 1 },
]

export async function seedOperate(c: ConsoleContext) {
  const T = c.tenant
  const p = c.p
  const db = p.root.forTenant(T)
  const rand = mulberry(20261116)
  const pick = <X,>(xs: X[]) => xs[Math.floor(rand() * xs.length)]
  const weighted = (xs: [string, number][]) => { let r = rand(); for (const [v, w] of xs) { if ((r -= w) < 0) return v } return xs[0][0] }
  const live = (await p.services.deployments.labels(T, 'order-intake')).live
  if (!live) return console.warn('walk-operate: order-intake has no live bundle, nothing seeded')
  const baseBundle = (await p.services.deployments.get(T, live.bundleId))!

  // ---- more models, so the cost and model screens have something to compare -----------------------------------
  await p.services.admin.upsertModel(T, { name: 'claude-haiku', provider: 'anthropic', inputPerMTok: 0.8, outputPerMTok: 4, fallback: 'fake-fast' })
  await p.services.admin.upsertModel(T, { name: 'claude-sonnet', provider: 'anthropic', inputPerMTok: 3, outputPerMTok: 15, enabled: true, fallback: 'claude-haiku' })
  await p.services.admin.upsertModel(T, { name: 'gpt-mini', provider: 'openai', inputPerMTok: 0.15, outputPerMTok: 0.6, enabled: false })

  // ---- real runs: six emails through the engine, some answered, some left waiting -------------------------------
  const mb = new FakeMailbox()
  mb.deliver(...loadEmails())
  await p.services.ingress.pollMailbox(T, 'orders-mailbox', mb)
  await p.worker.drain()
  const open = await p.services.runs.openReviews(T)
  if (open[0]) await p.services.runs.answerReview(T, open[0].id, { decision: 'approved', by: 'dana', changes: { lines: (open[0].data?.lines ?? []).filter((l: any) => l.found) } })
  if (open[1]) await p.services.runs.answerReview(T, open[1].id, { decision: 'rejected', by: 'dana', comment: 'This customer is not on our list yet.' })
  await p.worker.drain()
  const real = await p.services.runs.list(T, { workflow: 'order-intake', limit: 50 })
  const template = await p.services.runs.get(T, real.find((r: any) => r.status === 'finished')?.id ?? '')
  if (!template) return console.warn('walk-operate: no finished template run, bulk runs skipped')

  // ---- the bulk: about 420 synthetic runs over 30 days, cloned from the shape of a real one -------------------------
  const nodes = template.nodes
  const modelIdx = Math.max(0, nodes.findIndex((n: any) => n.model))
  const promptVersions = nodes[modelIdx].promptVersions as string[] | null
  const now = Date.now()
  const runs: unknown[][] = []
  const nodeRows: unknown[][] = []
  const eventRows: unknown[][] = []
  const ids: { id: string; status: string; at: number; customer: string | null; bundle: string }[] = []
  const N = 420
  for (let i = 0; i < N; i++) {
    const age = rand() < 0.35 ? rand() * 86400e3 : rand() * 30 * 86400e3
    const at = now - age
    const r = rand()
    const status = i < 14 ? 'waiting' : r < 0.8 ? 'finished' : r < 0.9 ? 'failed' : r < 0.93 ? 'waiting' : r < 0.95 ? 'cancelled' : 'finished'
    const live = i < 2 ? (i === 0 ? 'running' : 'queued') : status
    const id = `run_seed_${String(i).padStart(4, '0')}${Math.floor(rand() * 1e6).toString(36)}`
    const customer = pick(CUSTOMERS)
    const trigger = weighted(TRIGGERS)
    const fail = FAILURES[i % FAILURES.length]
    const isReplay = i > 380 && live === 'finished'
    let cost = 0
    let tokens = 0
    const model = pick(['fake-reader', 'fake-reader', 'fake-reader', 'claude-haiku', 'claude-sonnet'])
    const upto = live === 'finished' ? nodes.length : live === 'waiting' ? Math.min(nodes.length, modelIdx + 3) : live === 'failed' ? (fail.node === 'model' ? modelIdx + 1 : nodes.length) : live === 'running' ? modelIdx : live === 'cancelled' ? modelIdx + 3 : 0
    let t = at
    let seq = 1
    const ev = (type: string, node: string | null, data: unknown, dt = 0) => { t += dt; eventRows.push([T, id, seq++, type, node, new Date(t).toISOString(), data]) }
    ev('run.requested', null, { workflow: 'order-intake', trigger, mode: isReplay ? 'replay' : 'live' })
    if (live !== 'queued') ev('run.started', null, { bundleId: live === 'finished' ? baseBundle.id : baseBundle.id }, 40)
    for (let k = 0; k < Math.min(upto, nodes.length); k++) {
      const n = nodes[k]
      const isModel = k === modelIdx
      const failing = live === 'failed' && k === upto - 1
      const ms = Math.round(isModel ? 700 + rand() * 4200 : 5 + rand() * 120)
      const ti = isModel ? Math.round(380 + rand() * 900) : 0
      const to = isModel ? Math.round(80 + rand() * 260) : 0
      const price = model === 'claude-sonnet' ? [3, 15] : model === 'claude-haiku' ? [0.8, 4] : [3, 15]
      const c1 = isModel ? (ti * price[0] + to * price[1]) / 1e6 * (model === 'fake-reader' ? 0.35 : 1) : 0
      cost += failing ? c1 * 0.4 : c1
      tokens += isModel ? ti + to : 0
      const attempt = failing ? fail.attempts : isModel && rand() < 0.07 ? 2 : 1
      const start = t
      ev('node.started', n.nodeId, { visit: 1, use: n.nodeId }, 6)
      if (isModel) {
        ev('call.model', n.nodeId, { kind: 'model', name: model, input: { model, system: 'You read an order email and return the lines.', prompt: `Read this order email.\n\nFrom: ${customer ?? 'unknown'}\n\n${JSON.stringify(template.run.input).slice(0, 260)}` }, output: n.output, ms, costUsd: c1, tokensIn: ti, tokensOut: to, visit: 1 }, 4)
        for (let a = 1; a < attempt; a++) ev('node.retried', n.nodeId, { visit: 1, attempt: a, error: failing ? fail.error(i) : 'the answer did not match the schema: qty is not a number' }, 30)
      }
      const done = failing ? 'node.failed' : 'node.finished'
      ev(done, n.nodeId, failing ? { visit: 1, error: fail.error(i) } : { visit: 1, port: n.port, ms, attempts: attempt }, ms)
      nodeRows.push([`nr_${id}_${k}`, T, id, n.nodeId, n.visit ?? 1, attempt, failing ? 'failed' : 'ok', failing ? n.input : n.input, failing ? null : n.output, failing ? fail.error(i) : null, failing ? null : n.port, new Date(start).toISOString(), new Date(t).toISOString(), ms, isModel ? model : null, isModel ? promptVersions : null, ti, to, failing ? c1 * 0.4 : c1])
    }
    const finished = live === 'finished' || live === 'failed' || live === 'cancelled'
    if (live === 'finished') ev('run.finished', null, { costUsd: cost, tokens, steps: upto }, 8)
    if (live === 'failed') ev('run.failed', null, { error: fail.error(i) }, 8)
    if (live === 'waiting') ev('run.waiting', nodes[Math.min(nodes.length - 1, modelIdx + 2)]?.nodeId ?? null, { reason: 'review' }, 8)
    if (live === 'cancelled') ev('run.cancelled', null, {}, 8)
    const input = { ...(template.run.input as object), customer: customer ?? undefined, note: `seed ${i}` }
    runs.push([id, T, 'order-intake', baseBundle.id, live, isReplay ? 'replay' : 'live', trigger, customer, input, live === 'finished' ? template.run.output : null, live === 'failed' ? fail.error(i) : null, isReplay ? template.run.id : null, cost, tokens, upto, new Date(at).toISOString(), live === 'queued' ? null : new Date(at + 40).toISOString(), finished ? new Date(t).toISOString() : null])
    ids.push({ id, status: live, at, customer, bundle: baseBundle.id })
  }
  await insert(c, 'runs', ['id', 'tenant_id', 'workflow', 'bundle_id', 'status', 'mode', 'trigger_kind', 'customer', ['input', 'json'], ['output', 'json'], 'error', 'parent_run_id', 'cost_usd', 'tokens', 'steps', 'created_at', 'started_at', 'finished_at'], runs)
  await insert(c, 'node_runs', ['id', 'tenant_id', 'run_id', 'node_id', 'visit', 'attempt', 'status', ['input', 'json'], ['output', 'json'], 'error', 'port', 'started_at', 'finished_at', 'ms', 'model', ['prompt_versions', 'json'], 'tokens_in', 'tokens_out', 'cost_usd'], nodeRows)
  await insert(c, 'events', ['tenant_id', 'run_id', 'seq', 'type', 'node_id', 'ts', ['data', 'json']], eventRows)

  // ---- the review queue: open items (some overdue) and answered ones ---------------------------------------------
  const waiting = ids.filter((x) => x.status === 'waiting')
  const reviewKinds = [
    { q: 'Order desk: check the lines of this order', data: () => ({ customer: 'Acme Ltd', lines: [{ sku: 'BX-100', qty: 10, found: true }, { sku: 'BX-1OO', qty: 5, found: false }], total: 1840.5, confidence: { customer: 0.97, lines: 0.64, total: 0.88 } }), src: (i: number) => ({ from: `purchasing@acme.example`, subject: `PO ${5100 + i}`, body: `Hello,\n\nPlease ship 10 boxes of BX-100 and 5 boxes of BX-1OO (the new blue ones) to our warehouse by Friday.\n\nThanks,\nMarta\nAcme purchasing` }) },
    { q: 'Finance: check the fields read from this invoice', data: () => ({ docType: 'invoice', fields: { supplier: 'Northwind Traders', invoiceNumber: 'INV-20931', total: 2210.4, currency: 'USD', dueDate: null }, missing: ['dueDate'], missingCount: 1, confidence: 0.71 }), src: (i: number) => ({ filename: `invoice-${20931 + i}.pdf`, text: `INVOICE INV-${20931 + i}\nNorthwind Traders\nTotal due: USD 2,210.40\nPlease pay within 30 days.` }) },
    { q: 'Support: confirm the category and priority', data: () => ({ category: 'billing', priority: 'urgent', confidence: 0.58 }), src: (i: number) => ({ from: 'ops@globex.example', subject: 'Charged twice this month', body: 'We were charged twice for the March plan. Please fix this today, our finance team is waiting.' }) },
  ]
  const asks: unknown[][] = []
  const srcUpdates: Promise<unknown>[] = []
  waiting.forEach((w, i) => {
    const k = reviewKinds[i % reviewKinds.length]
    const hours = i < 3 ? 40 + i * 9 : i < 6 ? 26 : rand() * 20
    asks.push([`rev_${w.id}`, T, w.id, 'desk', 'order-intake', 'asked', k.q, k.data(), ['approved', 'rejected'], null, null, new Date(now - hours * 3600e3).toISOString(), null])
    srcUpdates.push(db.query('update runs set input = $2::jsonb where id = $1', [w.id, JSON.stringify(k.src(i))]))
  })
  await Promise.all(srcUpdates)
  await insert(c, 'reviews', ['id', 'tenant_id', 'run_id', 'node_id', 'workflow', 'status', 'question', ['data', 'json'], ['options', 'json'], ['answer', 'json'], 'answered_by', 'asked_at', 'answered_at'], asks)
  const done = ids.filter((x) => x.status === 'finished').slice(0, 46)
  const answered: unknown[][] = []
  const fb: unknown[][] = []
  const people = ['dana', 'sam', 'priya', 'lee']
  done.forEach((d, i) => {
    const corrected = i % 4 === 1
    const rejected = i % 9 === 4
    const askedAt = d.at + 120e3
    const waited = (0.2 + rand() * 9) * 3600e3
    const by = pick(people)
    answered.push([`rev_${d.id}`, T, d.id, 'desk', 'order-intake', 'answered', 'Order desk: check the lines of this order', { customer: 'Acme Ltd', lines: [{ sku: 'BX-100', qty: 10 }] }, ['approved', 'rejected'], { decision: rejected ? 'rejected' : 'approved', by, ...(corrected ? { changes: { total: 1790.0 } } : {}), ...(rejected ? { comment: 'Duplicate of an order we already have.' } : {}) }, by, new Date(askedAt).toISOString(), new Date(askedAt + waited).toISOString()])
    if (corrected) fb.push([`fb_${d.id}`, T, `rev_${d.id}`, d.id, 'desk', { total: 1840.5 }, { total: 1790.0 }, i % 8 === 1 ? 3 : 0, new Date(askedAt + waited).toISOString()])
  })
  await insert(c, 'reviews', ['id', 'tenant_id', 'run_id', 'node_id', 'workflow', 'status', 'question', ['data', 'json'], ['options', 'json'], ['answer', 'json'], 'answered_by', 'asked_at', 'answered_at'], answered)
  await insert(c, 'feedback', ['id', 'tenant_id', 'review_id', 'run_id', 'node_id', ['before', 'json'], ['after', 'json'], 'used_later', 'created_at'], fb)

  // ---- memories: proposed, approved and used, forgotten, at every scope ------------------------------------------
  const texts: [string, string, string | undefined][] = [
    ['customer', 'acme', 'Acme writes quantities in boxes of 10, not single items.'], ['customer', 'globex', 'Globex orders are always in euros, even when the email says dollars.'],
    ['workflow', 'order-intake', 'A chargeback is a refund, route it to the refund desk.'], ['global', '', 'Never invent a SKU. If a code is not in the catalogue, say it is missing.'],
    ['node', 'order-intake/read', 'SKUs with the letter O and a zero look alike. BX-1OO is BX-100.'], ['customer', 'initech', 'Initech orders above 5,000 must be checked by finance.'],
    ['workflow', 'order-intake', 'Delivery dates written as 12/03 are day then month.'], ['customer', 'umbrella', 'Umbrella uses its own part numbers. Map them with the table in the ERP.'],
  ]
  const memIds: string[] = []
  for (let i = 0; i < 42; i++) {
    const [scope, ref, text] = texts[i % texts.length]
    const run = i < 8 ? done[i * 2 % Math.max(1, done.length)]?.id : undefined
    const id = await p.services.memory.propose(T, { scope: scope as any, scopeRef: ref || undefined, text: i < texts.length ? text! : `${text} (variant ${i})`, by: pick(people), sourceRunId: run })
    memIds.push(id)
    // a waiting one is approved or rejected, and only an approved one is retired
    if (i % 11 === 5) await p.services.memory.setStatus(T, id, 'rejected', 'owner@codehands.local')
    else if (i % 3 !== 0 || i % 7 === 0) await p.services.memory.approve(T, id, 'owner@codehands.local')
    if (i % 7 === 0 && i % 11 !== 5) await p.services.memory.setStatus(T, id, 'retired', 'owner@codehands.local')
  }
  await db.query(`update memories set uses = (abs(hashtext(id)) % 40) where status in ('approved', 'retired')`)
  await db.query(`update memories set created_at = now() - (abs(hashtext(id)) % 25 || ' days')::interval where true`)

  // ---- deployments and tests: four bundles, one with a prompt change, one on another model ---------------------------
  const key = 'read-order.main'
  const v0 = (await p.services.prompts.versions(T, key))[0]
  const v1 = await p.services.prompts.addVersion(T, key, `${v0.text}\n\nIf a quantity is written as "a box of 10", the quantity is 10.`, { by: 'dana', note: 'handle boxes' })
  const v2 = await p.services.prompts.addVersion(T, key, `${v0.text}\n\nAlways return SKUs in upper case and trim spaces.`, { by: 'sam', note: 'normalise SKUs' })
  const bB = await p.services.deployments.retune(T, baseBundle.id, { prompts: { [key]: v1.id } }, 'dana')
  const bC = await p.services.deployments.retune(T, baseBundle.id, { nodeConfig: { read: { model: 'fake-fast' } } }, 'sam')
  const bD = await p.services.deployments.retune(T, bB.id, { prompts: { [key]: v2.id } }, 'sam')
  await db.query(`update bundles set created_at = now() - interval '9 days' where id = $1`, [baseBundle.id])
  await db.query(`update bundles set created_at = now() - interval '5 days', code_ref = 'git a41c9e2' where id = $1`, [bB.id])
  await db.query(`update bundles set created_at = now() - interval '2 days', code_ref = 'git a41c9e2' where id = $1`, [bC.id])
  await db.query(`update bundles set created_at = now() - interval '3 hours', code_ref = 'git 7be3d10' where id = $1`, [bD.id])
  await p.services.deployments.promote(T, 'order-intake', bB.id, 'live', { by: 'owner@codehands.local' })
  await p.services.deployments.promote(T, 'order-intake', bC.id, 'staging', { by: 'sam' })
  await p.services.deployments.promote(T, 'order-intake', bD.id, 'draft', { by: 'sam' })
  const finishedReal = (await p.services.runs.list(T, { workflow: 'order-intake', status: 'finished', limit: 50 })).filter((r: any) => !String(r.id).startsWith('run_seed'))
  const caseIds: string[] = []
  for (const r of finishedReal.slice(0, 5)) caseIds.push(await p.services.tests.createCaseFromRun(T, r.id, { name: `Order ${String(r.id).slice(-6)} reads right`, tags: caseIds.length % 2 ? ['pdf'] : ['email'] }))
  if (caseIds.length) {
    for (const b of [baseBundle.id, bB.id, bC.id]) await p.services.tests.scoreBundle(T, 'order-intake', b).catch(() => undefined)
    // make the before and after readable: the first deployment misses a field, the second fixes it, the staging one still misses two
    const rate = async (bundle: string, fails: Record<string, string[]>) => {
      for (const [i, cid] of caseIds.entries()) {
        const miss = fails[String(i)]
        await db.query(`update test_results set score = $3, details = $4::jsonb where bundle_id = $1 and case_id = $2`, [bundle, cid, miss ? 0.5 : 1, JSON.stringify({ misses: miss ?? [], status: 'finished' })])
      }
      const rows = await db.query('select avg(score)::float as s from test_results where bundle_id = $1', [bundle])
      await db.query('update bundles set test_score = $2 where id = $1', [bundle, rows[0].s])
    }
    await rate(baseBundle.id, { '1': ['lines[0].qty'] })
    await rate(bB.id, {})
    await rate(bC.id, { '1': ['lines[0].qty'], '3': ['total'] })
  }

  // ---- judges, calibrations, proposals ------------------------------------------------------------------------------
  const rid = (n: number) => done[n % Math.max(1, done.length)]?.id ?? 'run_none'
  await insert(c, 'judges', ['tenant_id', 'id', 'workflow', 'node_id', 'name', 'model', 'min_agreement', 'min_samples', 'current_version', 'active', 'created_by'], [[T, 'jdg_qty', 'order-intake', 'read', 'Quantities read right', 'claude-haiku', 0.8, 5, 1, true, 'dana'], [T, 'jdg_cust', 'order-intake', 'read', 'Customer matched', 'claude-haiku', 0.8, 5, 2, true, 'sam'], [T, 'jdg_new', 'order-intake', 'read', 'SKU format', 'fake-fast', 0.8, 5, 1, true, 'sam']])
  const jprompt = 'Input:\n{{input}}\n\nOutput:\n{{output}}\n\nIs the output correct? Answer pass or fail with a short reason.'
  await insert(c, 'judge_versions', ['tenant_id', 'judge_id', 'version', 'prompt', 'created_by'], [[T, 'jdg_qty', 1, jprompt, 'dana'], [T, 'jdg_cust', 1, jprompt, 'sam'], [T, 'jdg_cust', 2, jprompt + '\nBe strict about the customer name.', 'sam'], [T, 'jdg_new', 1, jprompt, 'sam']])
  await insert(c, 'judge_calibrations', ['tenant_id', 'id', 'judge_id', 'version', 'samples', 'agreement', 'kappa', ['confusion', 'json'], 'warning', ['disagreements', 'json'], 'created_at'], [
    [T, 'cal_1', 'jdg_qty', 1, 14, 12 / 14, 0.69, { pass_pass: 8, pass_fail: 2, fail_pass: 0, fail_fail: 4 }, false, [{ runId: rid(1), human: 'pass', judge: 'fail', reason: 'it read 10 boxes as 1 item' }, { runId: rid(3), human: 'pass', judge: 'fail', reason: 'the quantity looks too large' }], new Date(now - 2 * 86400e3).toISOString()],
    [T, 'cal_2', 'jdg_cust', 2, 13, 8 / 13, 0.21, { pass_pass: 5, pass_fail: 3, fail_pass: 2, fail_fail: 3 }, true, [{ runId: rid(2), human: 'fail', judge: 'pass', reason: 'the names are close enough' }, { runId: rid(5), human: 'pass', judge: 'fail', reason: 'Acme Ltd is not Acme' }, { runId: rid(6), human: 'fail', judge: 'pass', reason: 'the customer exists' }], new Date(now - 6 * 3600e3).toISOString()],
  ])
  const caseNames = (await p.services.tests.cases(T, 'order-intake')).map((x: any) => x.name)
  const delta = (better: boolean) => caseNames.map((n: string, i: number) => ({ caseId: `c${i}`, name: n, baseline: i === 1 ? 0.5 : 1, candidate: better ? 1 : i === 2 ? 0.5 : i === 1 ? 0.5 : 1, diff: better ? (i === 1 ? 0.5 : 0) : i === 2 ? -0.5 : 0 }))
  const proposal = (id: string, status: string, text: string, better: boolean, base: number, cand: number) => [T, id, 'order-intake', key, baseBundle.id, v0.id, v0.text, text, better ? 'Orders written as "a box of 10" were read as one item. The new wording says what a box means.' : 'Shorter wording to save tokens.', status, Math.max(3, caseNames.length), base, cand, cand - base, delta(better), status === 'approved' ? 3 : null, 'claude-sonnet', status === 'pending' ? null : 'owner@codehands.local', new Date(now - (status === 'pending' ? 5 : 30) * 3600e3).toISOString(), status === 'pending' ? null : new Date(now - 4 * 3600e3).toISOString()]
  await insert(c, 'prompt_proposals', ['tenant_id', 'id', 'workflow', 'prompt_key', 'bundle_id', 'base_version_id', 'base_text', 'candidate_text', 'rationale', 'status', 'cases', 'baseline_score', 'candidate_score', 'score_diff', ['details', 'json'], 'created_version', 'created_by', 'decided_by', 'created_at', 'decided_at'], [
    proposal('pp_1', 'pending', `${v0.text}\n\nA "box of 10" means a quantity of 10. Return the number of items, never the number of boxes.`, true, 0.9, 1),
    proposal('pp_2', 'pending', v0.text.split('\n').slice(0, Math.max(2, Math.floor(v0.text.split('\n').length / 2))).join('\n'), false, 0.9, 0.8),
    proposal('pp_3', 'approved', `${v0.text}\n\nReturn SKUs in upper case.`, true, 0.8, 0.9),
  ])

  // ---- schedules, alert rules and alerts, budgets ---------------------------------------------------------------------
  const sch = p.quality.schedules
  await sch.create(T, { workflow: 'order-intake', name: 'Morning inbox check', cron: '0 8 * * 1-5', timezone: 'UTC', input: { check: 'inbox' }, missedPolicy: 'run_one' })
  await sch.create(T, { workflow: 'order-intake', name: 'Hourly sync for Acme', intervalSeconds: 3600, customer: 'acme', input: {}, missedPolicy: 'skip' })
  await sch.create(T, { workflow: 'order-intake', name: 'Nightly catch-up', cron: '30 1 * * *', timezone: 'UTC', input: {}, missedPolicy: 'catch_up' })
  const paused = await sch.create(T, { workflow: 'order-intake-demo', name: 'Weekly report', cron: '0 9 * * 1', timezone: 'UTC', input: {} })
  await sch.setPaused(T, paused.id, true)
  const al = p.quality.alerts
  const r1 = await al.createRule(T, { type: 'review_waiting', params: { hours: 24 }, channels: [{ kind: 'console' }, { kind: 'email', to: ['ops@demo.example'] }], by: 'owner' })
  const r2 = await al.createRule(T, { type: 'success_drop', workflow: 'order-intake', params: { dropPoints: 5, minRuns: 5 }, channels: [{ kind: 'console' }], autoRollback: false, by: 'owner' })
  const r3 = await al.createRule(T, { type: 'budget', channels: [{ kind: 'console' }], by: 'owner' })
  const alertRows: unknown[][] = [
    [T, 'al_1', r1, 'review_waiting', 'order-intake', 'order-intake:reviews', 'order-intake: 3 review(s) have waited more than 24 h. The oldest has waited 49 h.', {}, [], null, false, new Date(now - 25 * 60e3).toISOString()],
    [T, 'al_2', r2, 'success_drop', 'order-intake', 'order-intake:sd', 'order-intake: success rate fell from 94% to 82% on the live deployment (11 and 20 runs).', {}, [], null, false, new Date(now - 5 * 3600e3).toISOString()],
    [T, 'al_3', r3, 'budget', null, 'budget:tenant', 'workspace has spent 4.31 of 5 USD today (86%).', {}, [], null, false, new Date(now - 9 * 3600e3).toISOString()],
    [T, 'al_4', r2, 'success_drop', 'order-intake', 'order-intake:sd2', 'order-intake: success rate fell from 97% to 88%.', {}, [], bB.id, true, new Date(now - 4 * 86400e3).toISOString()],
    [T, 'al_5', r1, 'review_waiting', 'order-intake', 'order-intake:reviews2', 'order-intake: 2 review(s) have waited more than 24 h.', {}, [], null, true, new Date(now - 6 * 86400e3).toISOString()],
  ]
  await insert(c, 'alerts', ['tenant_id', 'id', 'rule_id', 'type', 'workflow', 'alert_key', 'message', ['detail', 'json'], ['delivery', 'json'], 'rolled_back_to', 'acknowledged', 'fired_at'], alertRows)
  const spend = (await db.query(`select coalesce(sum(cost_usd),0)::float as s from runs where mode = 'live' and created_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'`))[0].s as number
  const month = (await db.query(`select coalesce(sum(cost_usd),0)::float as s from runs where mode = 'live' and created_at >= now() - interval '30 days'`))[0].s as number
  await p.quality.costs.setBudget(T, { scope: 'tenant', period: 'day', maxCostUsd: Math.max(0.05, Math.round((spend / 0.86) * 100) / 100), warnPercent: 80 })
  await p.quality.costs.setBudget(T, { scope: 'tenant', period: 'month', maxCostUsd: Math.max(1, Math.round(month * 3)), warnPercent: 80 })
  await p.quality.costs.setBudget(T, { scope: 'client', scopeRef: 'acme', period: 'day', maxCostUsd: Math.max(0.02, Math.round(spend * 0.1 * 100) / 100), warnPercent: 80 })
  void ids
}
