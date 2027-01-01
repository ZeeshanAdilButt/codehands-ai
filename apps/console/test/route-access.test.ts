import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createApp, isKeyGate, ROUTES } from '@ap/control-api'
import { createHostedApp } from '../../cli/src/web.ts'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'
import { TABLE, type Entry, type Fixtures } from './route-access.table.ts'
import { readTotals, usageFile } from '../src/phases.ts'

/**
 * Every route the server registers, checked for one thing: it gives nothing of one workspace to a request made for
 * another. The list comes from the apps themselves, never from a list kept by hand.
 */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
const A = 'ws-a'
const B = 'ws-b'
const MARKER = `ZZB-${Math.random().toString(36).slice(2, 10)}`

const KNOWN = Object.fromEntries(['trigger', 'inputs', 'systems', 'decisions', 'review', 'outputs', 'failures'].map((t) => [t, { status: 'known', note: 'taken from the blueprint' }]))
const REPLY = { say: 'I started from the support blueprint.', spec_patch: {}, checklist: KNOWN, questions: [], ready: true }

let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let registered: { method: string; path: string }[]
const tokens: Record<string, string> = {}
const fx = {} as Fixtures

const call = async (who: 'owner' | 'clientA', tenant: string, method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}`, 'x-tenant-id': tenant }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    /* not every answer is JSON */
  }
  return { status: res.status, text, body: json }
}
const must = async (tenant: string, method: string, path: string, body?: unknown) => {
  const r = await call('owner', tenant, method, path, body)
  if (r.status >= 300) throw new Error(`seeding ${tenant}: ${method} ${path} answered ${r.status} ${r.text.slice(0, 300)}`)
  return r.body
}

/** The same names in both workspaces; the marker only in B's content, never in a name or an id. */
async function seed(tenant: string, said: string) {
  const first = await must(tenant, 'POST', '/api/interviews', { client: 'Acme', provider: 'scripted', text: `We answer support emails. ${said}` })
  const interview = first.interview.id as string
  // Both interviews use the scripted provider. Give their model labels distinct markers.
  const usage = usageFile(c.projectData, tenant, 'acme')
  const totals = readTotals(usage)
  totals[0].model = said
  writeFileSync(usage, JSON.stringify(totals))
  await must(tenant, 'POST', `/api/interviews/${interview}/generate`)
  const dir = join(c.clientsDir, tenant, 'acme')
  writeFileSync(join(dir, 'notes.md'), `${said}\n`)
  mkdirSync(join(dir, 'components', 'code', 'own-box'), { recursive: true })
  writeFileSync(join(dir, 'components', 'code', 'own-box', 'component.ts'), `// ${said}\n`)
  const folderCase = String((await must(tenant, 'POST', '/api/clients/acme/cases', { name: 'noted', input: { subject: said } })).cases.length - 1)
  await must(tenant, 'POST', '/api/clients/acme/deploy')
  const samples = await must(tenant, 'GET', '/api/clients/acme/samples')
  const sample = samples.find((s: any) => /Blueprint sample/.test(s.label)) ?? samples[0]
  const started = await must(tenant, 'POST', '/api/clients/acme/run', { input: { ...sample.input, subject: said, body: said, text: said } })
  await c.p.worker.drain()
  const view = await must(tenant, 'GET', `/v1/runs/${started.runId}`)
  const wf = view.run.workflow as string
  const bundle = view.run.bundleId as string
  await must(tenant, 'POST', `/v1/workflows/${wf}/labels`, { label: 'live', bundleId: bundle })
  const live = await c.p.services.ingress.api(tenant, wf, view.run.input)
  await c.p.worker.drain()
  const waiting = (await must(tenant, 'GET', '/v1/reviews')).find((x: any) => String(x.id).includes((live as { runId: string }).runId))
  if (waiting) await must(tenant, 'POST', `/v1/reviews/${waiting.id}/answer`, { decision: 'rejected', comment: said })
  await c.p.worker.drain()
  const box = (view.nodes.find((n: any) => n.model) ?? view.nodes[0]).nodeId as string

  await must(tenant, 'POST', '/v1/prompts/shared-prompt/versions', { text: said })
  await must(tenant, 'PUT', '/v1/prompts/shared-prompt/layers/shared-customer', { text: said })
  await must(tenant, 'POST', '/v1/customers', { id: 'shared-customer', name: 'Shared customer', note: said, values: { tone: said }, match: [{ kind: 'domain', value: 'shared.example' }] })
  await must(tenant, 'POST', '/v1/knowledge', { name: 'shared-base', title: said })
  // sent twice with other words, so there is an earlier content to read and to bring back
  await must(tenant, 'POST', '/v1/knowledge/shared-base/documents', { id: 'shared-document', title: 'Shared', data: `The document said ${said} at first.` })
  await must(tenant, 'POST', '/v1/knowledge/shared-base/documents', { id: 'shared-document', title: 'Shared', data: `The document says ${said}.` })
  await must(tenant, 'POST', '/v1/knowledge/shared-base/questions', { question: said, documents: ['shared-document'] })
  await must(tenant, 'POST', '/v1/knowledge/shared-base/bench', { a: {}, b: { search: { take: 3 } }, save: true })
  // an assistant with a conversation, and a key for other products
  await must(tenant, 'POST', '/v1/assistants', { name: 'shared-assistant', title: said, settings: { instructions: said, knowledge: ['shared-base'], model: 'fake-fast' } })
  const conversation = (await must(tenant, 'POST', '/v1/assistants/shared-assistant/ask', { message: `What does the document say? ${said}` })).conversation.id as string
  const apiKey = (await must(tenant, 'POST', '/v1/api-keys', { name: said, scopes: ['chat'] })).id as string
  // and what the routes for other products are called with: a collection and an assistant that are open to them
  await must(tenant, 'POST', '/v1/knowledge', { name: 'open-base', title: said, api: true })
  await must(tenant, 'POST', '/v1/knowledge/open-base/documents', { id: 'open-document', title: 'Open', data: `The open document says ${said}.` })
  await must(tenant, 'POST', '/v1/assistants', { name: 'open-assistant', title: said, settings: { instructions: said, knowledge: ['open-base'], model: 'fake-fast', api: true } })
  const openConversation = (await must(tenant, 'POST', '/v1/assistants/open-assistant/ask', { message: `What does the open document say? ${said}` })).conversation.id as string
  await c.p.worker.drain()
  const memory = (await must(tenant, 'POST', '/v1/memories', { scope: 'workflow', scopeRef: wf, text: said })).id
  const testCase = (await must(tenant, 'POST', `/v1/workflows/${wf}/tests`, { name: 'shared-case', input: { subject: said }, expected: { nodes: { [box]: { note: said } } } })).caseId
  const judge = (await must(tenant, 'POST', '/v1/judges', { workflow: wf, nodeId: box, name: 'shared-judge', model: 'fake-fast', prompt: `${said} {{input}} {{output}}` })).id
  const rule = (await must(tenant, 'POST', '/v1/alert-rules', { workflow: wf, type: 'success_drop', channels: [{ kind: 'email', to: [`${said}@x.test`] }] })).id
  const schedule = (await must(tenant, 'POST', '/v1/schedules', { workflow: wf, name: 'shared-schedule', intervalSeconds: 3600, input: { note: said } })).id
  const budget = (await must(tenant, 'PUT', '/v1/cost/budgets', { scope: 'workflow', scopeRef: wf, period: 'month', maxCostUsd: 100 })).id
  await must(tenant, 'PUT', '/v1/connections/shared-conn', { kind: 'rest', settings: { baseUrl: `http://127.0.0.1:9/${said}` } })
  await must(tenant, 'PUT', '/v1/mcp-sources/shared-mcp', { transportType: 'http', url: `http://127.0.0.1:9/${said}` })
  await must(tenant, 'PUT', '/v1/sources/shared-source', { kind: 'webhook', workflow: wf, settings: { note: said } })
  await must(tenant, 'PUT', '/v1/review-notices', { emails: [`${said}@x.test`] })
  await must(tenant, 'PUT', '/v1/recording-policy', { fields: [said] })

  // what only real run figures or a model would make, written as their rows: corrections, proposals, an alert
  const row = (table: string, values: Record<string, unknown>) => {
    const columns = Object.keys(values)
    const marks = columns.map((_, i) => '$' + (i + 1)).join(', ')
    return c.p.root.query(`insert into ${table} (${columns.join(', ')}) values (${marks})`, Object.values(values))
  }
  await row('feedback', { id: `fb-${tenant}`, tenant_id: tenant, review_id: waiting?.id ?? 'no-review', run_id: started.runId, node_id: box, before: JSON.stringify({ said }), after: JSON.stringify({ said: `${said} corrected` }) })
  const proposal = async (id: string) => {
    await row('prompt_proposals', { id, tenant_id: tenant, workflow: wf, prompt_key: 'shared-prompt', base_text: said, candidate_text: `${said} better`, rationale: said })
    return id
  }
  const document = `${tenant}/mail/shared/order.txt`
  await c.p.documents.put(document, said, { contentType: 'text/plain' })
  await row('documents', { tenant_id: tenant, key: document, filename: 'order.txt', content_type: 'text/plain', run_id: started.runId })
  const alert = `alert-${tenant}`
  await row('alerts', { id: alert, tenant_id: tenant, rule_id: rule, type: 'success_drop', workflow: wf, alert_key: 'seeded', message: said })

  // a review to answer: take one that is waiting, else there is none and the id is a made-up one
  const open = await must(tenant, 'GET', '/v1/reviews')
  const review = (open[0]?.id as string | undefined) ?? 'no-review'
  // a finished build of the client folder, as the build manager keeps it
  const build = `b${tenant.replace('-', '')}build`
  c.buildsFor(tenant)
  writeFileSync(join(c.projectData, 'tenants', tenant, 'builds', `${build}.json`), JSON.stringify({ id: build, client: 'acme', status: 'failed', startedAt: new Date().toISOString(), boxes: [], note: said, log: [said], files: [], checks: [] }))
  return { wf, run: started.runId as string, liveRun: (live as { runId: string }).runId, review, bundle, box, testCase, folderCase, memory, judge, rule, schedule, budget, interview, build, alert, document, conversation, apiKey, openConversation, proposal: await proposal(`approve-${tenant}`), otherProposal: await proposal(`reject-${tenant}`) }
}

const folderHash = (dir: string): string => {
  const h = createHash('sha256')
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else h.update(p).update(readFileSync(p))
    }
  }
  walk(dir)
  return h.digest('hex')
}
let tenantTables: string[] = []
/** Everything that is workspace B's: its rows in every table that has a workspace column, and its files. */
async function snapshot(without: string[] = []): Promise<string> {
  const out: string[] = []
  for (const t of tenantTables.filter((x) => !without.includes(x))) {
    const rows = await c.p.root.query(`select * from "${t}" where tenant_id = $1`, [B])
    out.push(`${t}:${rows.map((r) => JSON.stringify(r)).sort().join('\n')}`)
  }
  out.push(folderHash(join(c.clientsDir, B)), folderHash(join(c.projectData, 'tenants', B)))
  out.push(readFileSync(usageFile(c.projectData, B, 'acme'), 'utf8'))
  for (const s of c.interviews.list().filter((s) => s.tenant === B)) out.push(JSON.stringify(s))
  return out.join('\n')
}

/** The address of a route with every id filled from the fixtures. */
function fill(path: string, e: { params?: Record<string, (f: Fixtures) => string>; query?: (f: Fixtures) => string }, over: Record<string, string> = {}) {
  const url = path.replace(/:(\w+)/g, (_, name) => over[name] ?? encodeURIComponent(e.params![name](fx)).replace(/%2F/g, '/'))
  return e.query ? `${url}?${e.query(fx)}` : url
}
const workspaceRoutes = () =>
  Object.entries(TABLE).flatMap(([k, e]) => (e.kind === 'workspace' ? [{ key: k, method: k.split(' ')[0], path: k.split(' ')[1], e }] : []))
/** The routes for other products: they open to a key and to nothing else. */
const keyRoutes = () =>
  Object.entries(TABLE).flatMap(([k, e]) => (e.kind === 'key' ? [{ key: k, method: k.split(' ')[0], path: k.split(' ')[1], e }] : []))

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'ra-'))
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [new ScriptedProvider([REPLY])] })
  const page = join(scratch, 'dist')
  mkdirSync(page, { recursive: true })
  writeFileSync(join(page, 'index.html'), '<!doctype html><title>x</title>')
  app = createConsoleApp(c)
  registered = [
    createConsoleApp(c, { staticDir: page, desktop: { secret: 'x'.repeat(32), origin: 'http://127.0.0.1:1' } as any }),
    createHostedApp(c.p, page),
    createApp(c.p, {}),
  ].flatMap((a) => a.routes.map((r) => ({ method: r.method, path: r.path })))

  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  const acc = c.p.accounts
  await acc.createWorkspace({ id: A, name: 'Alpha' }, 'test')
  await acc.createWorkspace({ id: B, name: 'Beta' }, 'test')
  await acc.createUser({ email: 'client-a@test.local', password: PASS, role: 'client-admin', tenantId: A })
  tokens.owner = (await acc.login('owner@test.local', PASS)).token
  tokens.clientA = (await acc.login('client-a@test.local', PASS)).token

  await seed(A, 'alpha-words')
  Object.assign(fx, await seed(B, MARKER))
  fx.user = await acc.createUser({ email: 'client-b@test.local', password: PASS, role: 'client-admin', tenantId: B })
  tenantTables = (await c.p.root.query<{ table_name: string }>(`select table_name from information_schema.columns where column_name = 'tenant_id' and table_schema = 'public' order by 1`)).map((r) => r.table_name)
}, 300000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('every route has a rule', () => {
  const named = () => [...new Set(registered.filter((r) => r.method !== 'ALL' && !r.path.includes('*')).map((r) => `${r.method} ${r.path}`))].sort()

  it('a new route has no rule until someone writes one, and no rule is left without a route', () => {
    expect(named().filter((k) => !TABLE[k])).toEqual([])
    expect(Object.keys(TABLE).filter((k) => !named().includes(k))).toEqual([])
  })

  it('has no other catch-all than the guards, the body limits and the web page', () => {
    const wild = [...new Set(registered.filter((r) => r.method === 'ALL' || r.path.includes('*')).map((r) => `${r.method} ${r.path}`))].sort()
    expect(wild).toEqual(['ALL /*', 'ALL /api/*', 'ALL /hooks/*', 'ALL /hr/*', 'ALL /v1/*', 'ALL /v1/auth/password*', 'GET /*'])
  })

  it('agrees with the permission table about what needs no sign-in, and what belongs to a workspace', () => {
    const wrong: string[] = []
    for (const [k, e] of Object.entries(TABLE)) {
      const path = k.split(' ')[1]
      const gate = ROUTES[k]
      if (!/^\/(v1|api)\//.test(path)) {
        if (e.kind !== 'public') wrong.push(`${k}: outside /v1 and /api it can only be public`)
        continue
      }
      if ((gate === 'public') !== (e.kind === 'public')) wrong.push(`${k}: public in one table only`)
      if (gate === 'session' && e.kind !== 'self') wrong.push(`${k}: a session route is the person's own`)
      if (typeof gate === 'object' && !gate.tenantless && e.kind === 'self') wrong.push(`${k}: has a permission, so it is not a person's own`)
      // a route that takes a key for other products is one in both tables, with the same scope, and it is under /v1/x
      if (isKeyGate(gate) !== (e.kind === 'key')) wrong.push(`${k}: a route for other products in one table only`)
      if (isKeyGate(gate) && e.kind === 'key' && gate.key !== e.scope) wrong.push(`${k}: asks for the scope ${gate.key}, and this table says ${e.scope}`)
      if (isKeyGate(gate) !== path.startsWith('/v1/x/')) wrong.push(`${k}: the routes under /v1/x, and only they, take a key`)
      if (e.kind === 'workspace' || e.kind === 'key') for (const [, name] of path.matchAll(/:(\w+)/g)) if (!e.params?.[name]) wrong.push(`${k}: nothing fills :${name}`)
    }
    expect(wrong).toEqual([])
  })

  it('has row level security on every table with a workspace column', async () => {
    // a table goes in here only with the reason it may not have it
    const WITHOUT: Record<string, string> = {}
    const rls = await c.p.root.query<{ relname: string; relrowsecurity: boolean }>(`select relname, relrowsecurity from pg_class where relkind = 'r'`)
    const open = tenantTables.filter((t) => !rls.find((r) => r.relname === t)?.relrowsecurity && !WITHOUT[t])
    expect(open).toEqual([])
  })
})

describe('workspaces stay apart on every route', () => {
  it('gives nothing of B to a request for A that carries B ids, and changes nothing of B', async () => {
    const before = await snapshot()
    const problems: string[] = []
    for (const { key, method, path, e } of workspaceRoutes()) {
      const body = e.body?.(fx)
      const tries = [fill(path, e)]
      // an id that climbs from A's folder into B's, for the places where an id becomes a file name
      for (const [, name] of path.matchAll(/:(id)\b/g)) tries.push(fill(path, e, { [name]: `..%2F..%2F${B}%2Fbuilds%2F${e.params![name](fx)}` }))
      for (const url of tries) {
        const r = await call('owner', A, method, url, body)
        if (r.status >= 500) problems.push(`${method} ${url}: ${r.status} ${r.text.slice(0, 160)}`)
        if (r.text.includes(MARKER)) problems.push(`${method} ${url}: the answer carries B's content`)
      }
    }
    expect(problems).toEqual([])
    expect(await snapshot()).toBe(before)
  }, 300000)

  it('refuses a client of A who asks for B', async () => {
    const allowed: string[] = []
    for (const { method, path, e } of workspaceRoutes()) {
      const r = await call('clientA', B, method, fill(path, e), e.body?.(fx))
      if (r.status !== 403) allowed.push(`${method} ${path}: ${r.status}`)
    }
    expect(allowed).toEqual([])
  }, 120000)

  it('says nothing to A of what the builder is doing on an interview of B', async () => {
    // the answer holds no content, so the search for B's marker above cannot see this one
    const path = `/api/interviews/${fx.interview}/progress`
    expect((await call('owner', B, 'GET', path)).body).toHaveProperty('provider', 'scripted')
    expect((await call('owner', A, 'GET', path)).body).toEqual({ busy: false, events: [], elapsedMs: 0 })
  })

  it('answers the same calls for B itself, so the refusals above are not wrong addresses', async () => {
    const failed: string[] = []
    // reads first, then writes, and what removes something last
    const order = (m: string) => (m === 'GET' ? 0 : m === 'DELETE' ? 2 : 1)
    for (const { method, path, e } of workspaceRoutes().filter((r) => !r.e.noControl).sort((x, y) => order(x.method) - order(y.method))) {
      if (path.includes('/reviews/:id') && fx.review === 'no-review') continue
      const url = fill(path, e)
      const before = method === 'GET' || e.reads ? '' : await snapshot()
      const r = await call('owner', B, method, url, e.body?.(fx))
      const want = e.control ?? [200, 201, 202]
      if (!want.includes(r.status)) failed.push(`${method} ${url}: ${r.status} ${r.text.slice(0, 160)}`)
      else if (method === 'GET' && !e.same && !r.text.includes(MARKER) && r.text === (await call('owner', A, method, fill(path, e), e.body?.(fx))).text) failed.push(`${method} ${url}: answers B and A the same, so it shows nothing was kept apart`)
      else if (before && r.status < 300 && (await snapshot()) === before) failed.push(`${method} ${url}: answered ${r.status} and changed nothing of B`)
      await c.p.worker.drain()
    }
    expect(failed).toEqual([])
  }, 300000)
})

describe('the routes for other products open to a key, and to nothing else', () => {
  const keys: Record<string, string> = {}
  const withKey = async (key: string, header: string, method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-tenant-id': header }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, text: await res.text() }
  }

  beforeAll(async () => {
    const scopes = [...new Set(keyRoutes().map((r) => r.e.scope))]
    // the admin view, which is given the most: what leaks would show here first
    for (const [name, tenant] of [['a', A], ['b', B]] as const) keys[name] = (await c.p.apiKeys.create(tenant, { name: 'walks every route', scopes, view: 'admin' }, 'test')).key
  })

  it('refuses a signed-in person, whoever it is and whichever workspace is named', async () => {
    const before = await snapshot()
    const opened: string[] = []
    for (const { method, path, e } of keyRoutes()) {
      for (const [who, tenant] of [['owner', A], ['owner', B], ['clientA', A]] as const) {
        const r = await call(who, tenant, method, fill(path, e), e.body?.(fx))
        if (r.status !== 401) opened.push(`${method} ${path} as ${who} under ${tenant}: ${r.status}`)
        if (r.text.includes(MARKER)) opened.push(`${method} ${path} as ${who} under ${tenant}: the answer carries B's content`)
      }
    }
    expect(opened).toEqual([])
    expect(await snapshot()).toBe(before)
  }, 120000)

  it('gives a key of A nothing of B when it carries B names and ids and asks for B in the header, and changes nothing of B', async () => {
    const before = await snapshot()
    const problems: string[] = []
    for (const { method, path, e } of keyRoutes()) {
      const url = fill(path, e)
      const body = e.body?.(fx)
      const r = await withKey(keys.a, B, method, url, body)
      if (r.status >= 500) problems.push(`${method} ${url}: ${r.status} ${r.text.slice(0, 160)}`)
      if (r.text.includes(MARKER)) problems.push(`${method} ${url}: the answer carries B's content`)
      // a conversation has an id of its own, which A has none of: it is not there
      if (JSON.stringify([url, body]).includes(fx.openConversation) && r.status !== 404) problems.push(`${method} ${url}: ${r.status} for a conversation of B`)
    }
    expect(problems).toEqual([])
    expect(await snapshot()).toBe(before)
  }, 300000)

  it('answers the same calls to a key of B, so the refusals above are not wrong addresses', async () => {
    const failed: string[] = []
    // when a key was last used is written by the guard, whatever the route does: it is no sign that a route changed something
    const kept = () => snapshot(['api_keys'])
    const order = (m: string) => (m === 'GET' ? 0 : m === 'DELETE' ? 2 : 1)
    for (const { method, path, e } of keyRoutes().sort((x, y) => order(x.method) - order(y.method))) {
      const url = fill(path, e)
      const before = method === 'GET' || e.reads ? '' : await kept()
      // the header names A: the workspace is the one of the key
      const r = await withKey(keys.b, A, method, url, e.body?.(fx))
      const want = e.control ?? [200, 201, 202]
      if (!want.includes(r.status)) failed.push(`${method} ${url}: ${r.status} ${r.text.slice(0, 160)}`)
      else if (method === 'GET' && !r.text.includes(MARKER) && r.text === (await withKey(keys.a, A, method, url)).text) failed.push(`${method} ${url}: answers B and A the same, so it shows nothing was kept apart`)
      else if (before && r.status < 300 && (await kept()) === before) failed.push(`${method} ${url}: answered ${r.status} and changed nothing of B`)
      await c.p.worker.drain()
    }
    expect(failed).toEqual([])
  }, 300000)
})
