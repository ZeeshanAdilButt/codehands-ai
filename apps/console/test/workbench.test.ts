import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { createConsoleApp, createConsoleContext, type ConsoleContext } from '../src/index.ts'

/**
 * A client folder made the way Ask AI makes it (scripted model), built, accepted and deployed as a draft, with one sample run.
 * The Code tab, canvas editing and single-box rerun are all tested on it.
 */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PASS = 'a long test passphrase'
const T = 'demo-shop'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
const tokens: Record<string, string> = {}
let runId = ''

const call = async (who: string, method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, ...(tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const GET = (p: string) => call('owner', 'GET', p)
const POST = (p: string, b: unknown = {}) => call('owner', 'POST', p, b)
const clientDir = () => join(scratch, 'clients', T, 'demo-orders')
const SRC = 'code/summarise-order'

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'wb-'))
  const scripted = new ScriptedProvider([...SCRIPT_REPLIES, { files: [{ path: 'components/code/summarise-order/component.ts', content: COMPONENT_TS }], notes: 'Wrote the summary component.' }])
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH }, extraProviders: [scripted] })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: PASS, role: 'agency-owner' })
  await c.p.accounts.createUser({ email: 'builder@test.local', password: PASS, role: 'agency-builder' })
  tokens.owner = (await c.p.accounts.login('owner@test.local', PASS)).token
  tokens.builder = (await c.p.accounts.login('builder@test.local', PASS)).token

  const first = await POST('/api/interviews', { client: 'Demo Orders', provider: 'scripted', blueprint: 'none', text: 'Orders come in by email and we put them into our ERP.' })
  const id = first.body.interview.id
  await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q1', text: 'An ERP we read, and write orders to' }, { questionId: 'q2', text: 'Safe when all products exist and the total is under 10000' }] })
  await POST(`/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q3', text: 'Stop and retry' }] })
  await POST(`/api/interviews/${id}/generate`)
  const b = await POST('/api/clients/demo-orders/builds', { provider: 'scripted', boxes: 'all' })
  await c.buildsFor(T).idle()
  await POST(`/api/builds/${b.body.id}/accept`)
  expect((await POST('/api/clients/demo-orders/deploy')).status).toBe(201)
  const samples = (await GET('/api/clients/demo-orders/samples')).body
  runId = (await POST('/api/clients/demo-orders/run', { input: samples[0].input })).body.runId
  await c.p.worker.drain()
}, 240000)
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('Code tab: view and edit a component', () => {
  const edited = COMPONENT_TS.replace('line(s), total', 'item(s), total')
  let before = ''

  it('shows a client component as editable and a library component as read only', async () => {
    const mine = (await GET(`/api/components/source?name=${SRC}`)).body
    expect(mine).toMatchObject({ origin: 'client', editable: true, client: 'demo-orders' })
    before = mine.content
    expect(before).toContain('line(s), total')
    expect((await GET('/api/components/source?name=code/verify-erp')).body).toMatchObject({ origin: 'library', editable: false })
  })

  it('refuses to edit library code, and refuses an empty file or a client user', async () => {
    const lib = await call('owner', 'PUT', '/api/components/source', { name: 'code/verify-erp', content: 'x' })
    expect(lib.status).toBe(403)
    expect(lib.body.error).toMatch(/library component/)
    expect((await call('owner', 'PUT', '/api/components/source', { name: SRC, content: '   ' })).status).toBe(400)
    expect((await call('owner', 'PUT', '/api/components/source', { name: '../etc/passwd', content: 'x' })).status).toBe(400)
    expect((await call('owner', 'PUT', '/api/components/source', { name: 'code/not-built', content: 'x' })).status).toBe(404)
  })

  it('saves into the client folder, type checks, runs the cases, shows the diff, and the next deploy runs the new code', async () => {
    const r = await call('owner', 'PUT', '/api/components/source', { name: SRC, content: edited })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ saved: true, changed: true, client: 'demo-orders' })
    expect(r.body.file).toBe(`clients/${T}/demo-orders/components/${SRC}/component.ts`)
    expect(r.body.diff).toMatch(/-.*line\(s\), total/)
    expect(r.body.diff).toMatch(/\+.*item\(s\), total/)
    expect(r.body.checks.find((x: any) => x.name === 'Type check')).toMatchObject({ status: 'pass' })
    expect(r.body.checks.some((x: any) => /loads/.test(x.name) && x.status === 'pass')).toBe(true)
    expect(r.body.load.failed).toEqual([])
    expect(readFileSync(join(clientDir(), 'components', SRC, 'component.ts'), 'utf8')).toBe(edited)
    // nothing was committed or pushed: the folder is plain files, not a repository
    expect(existsSync(join(clientDir(), '.git'))).toBe(false)
    const samples = (await GET('/api/clients/demo-orders/samples')).body
    const summary = async () => {
      const run = (await POST('/api/clients/demo-orders/run', { input: samples[0].input })).body.runId
      await c.p.worker.drain()
      return (await GET(`/v1/runs/${run}`)).body.nodes.find((n: any) => n.nodeId === 'summary').output.summary
    }
    // the deployment keeps the code it was made with; deploying again takes the saved code
    expect(await summary()).toMatch(/line\(s\), total/)
    expect((await POST('/api/clients/demo-orders/deploy')).status).toBe(201)
    expect(await summary()).toMatch(/item\(s\), total/)
  }, 120000)

  it('a type error is reported in the checks, the file is kept so it can be fixed, and a revert works', async () => {
    const broken = edited.replace("return { summary:", "const oops: number = 'text'\n    return { summary:")
    const r = await call('owner', 'PUT', '/api/components/source', { name: SRC, content: broken })
    expect(r.status).toBe(200)
    const tc = r.body.checks.find((x: any) => x.name === 'Type check')
    expect(tc.status).toBe('fail')
    expect(tc.detail).toMatch(/component\.ts.*error TS2322/)
    expect(r.body.before).toBe(edited)
    const back = await call('owner', 'PUT', '/api/components/source', { name: SRC, content: r.body.before })
    expect(back.body.checks.find((x: any) => x.name === 'Type check').status).toBe('pass')
  }, 120000)

  it('a file that cannot be loaded is named in the answer', async () => {
    const r = await call('owner', 'PUT', '/api/components/source', { name: SRC, content: 'export default 1 +' })
    expect(r.status).toBe(200)
    expect(r.body.checks.some((x: any) => /loads/.test(x.name) && x.status === 'fail')).toBe(true)
    expect(r.body.load.failed.length).toBe(1)
    await call('owner', 'PUT', '/api/components/source', { name: SRC, content: before })
  }, 120000)

  it('an agency builder may save; the sandbox copies are cleaned up', async () => {
    expect((await call('builder', 'PUT', '/api/components/source', { name: SRC, content: before })).status).toBe(200)
    expect(existsSync(join(scratch, 'data', 'tenants', T, 'sandboxes'))).toBe(true)
    const left = (await import('node:fs')).readdirSync(join(scratch, 'data', 'tenants', T, 'sandboxes')).filter((n) => n.includes('save-'))
    expect(left).toEqual([])
  }, 120000)
})

void runId

describe('Canvas editing: palette, arrows and deleting a box change workflow.yaml and recompile', () => {
  const edit = (e: unknown) => call('owner', 'POST', '/api/clients/demo-orders/edit', { edit: e })
  const yaml = () => readFileSync(join(clientDir(), 'workflow.yaml'), 'utf8')
  let original: any
  let added = ''

  it('starts from a workflow that compiles', async () => {
    original = (await GET('/api/clients/demo-orders')).body
    expect(original.check.ok).toBe(true)
  })

  it('adds a box from the palette: it is in the file, on the canvas, and the compiler explains what it still needs', async () => {
    const r = await edit({ op: 'add-box', use: 'code/attachment-text', label: 'Read the attachment' })
    expect(r.status).toBe(200)
    added = r.body.id
    expect(added).toBe('read_the_attachment')
    expect(yaml()).toContain('read_the_attachment:')
    expect(r.body.graph.nodes.map((n: any) => n.id)).toContain(added)
    expect(r.body.check.ok).toBe(false)
    // plain words: the box is named by its label, no run-state jargon
    expect(r.body.check.errors.some((e: any) => /Read the attachment/.test(e.text))).toBe(true)
    expect(r.body.deployedNote).toMatch(/client folder only/)
  })

  it('does not touch the deployed draft until Deploy', async () => {
    const live = (await GET('/api/workflows/order-intake-demo/graph?label=draft')).body
    expect(live.graph.nodes.map((n: any) => n.id)).not.toContain(added)
  })

  it('connects by naming the exit when a box has several, and refuses to guess', async () => {
    const multi = original.graph.nodes.find((n: any) => n.exits.length > 1)
    expect(multi).toBeTruthy()
    const guess = await edit({ op: 'connect', from: multi.id, to: added })
    expect(guess.status).toBe(400)
    expect(guess.body.error).toContain(`several exits (${multi.exits.join(", ")})`)
    const ok = await edit({ op: 'connect', from: multi.id, port: multi.exits[0], to: added })
    expect(ok.status).toBe(200)
    expect(ok.body.graph.edges.some((e: any) => e.from === multi.id && e.port === multi.exits[0] && e.to === added)).toBe(true)
    expect(ok.body.notes.join(' ')).toMatch(/It now leads to read_the_attachment/)
  })

  it('refuses a change that makes no sense, in words, and leaves the file as it was', async () => {
    const before = yaml()
    const r = await edit({ op: 'connect', from: added, to: 'ghost' })
    expect(r).toMatchObject({ status: 400, body: { error: 'There is no box ghost.' } })
    expect((await edit({ op: 'add-box', use: 'code/not-in-the-library' })).status).toBe(400)
    expect(yaml()).toBe(before)
  })

  it('removes an arrow, then deletes the box with whatever touched it', async () => {
    const multi = original.graph.nodes.find((n: any) => n.exits.length > 1)
    expect((await edit({ op: 'disconnect', from: multi.id, port: multi.exits[0], to: added })).status).toBe(200)
    const del = await edit({ op: 'delete-box', id: added })
    expect(del.status).toBe(200)
    expect(yaml()).not.toContain('read_the_attachment:')
    expect(del.body.graph.nodes.length).toBe(original.graph.nodes.length)
  })

  it('a deleted box that others read from is explained by the compiler', async () => {
    const readers = original.ir.nodes
    const target = Object.keys(readers).find((id) => id !== 'start' && JSON.stringify(Object.values(readers).map((n: any) => n.in)).includes(`$.nodes.${id}.`))!
    const r = await edit({ op: 'delete-box', id: target })
    expect(r.body.check.ok).toBe(false)
    expect(r.body.notes.join(' ')).toMatch(/still read from/)
    // restore the folder for the tests after this one
    const fs = await import('node:fs')
    fs.writeFileSync(join(clientDir(), 'workflow.yaml'), (await import('yaml')).stringify(original.ir, { lineWidth: 0 }))
    expect((await GET('/api/clients/demo-orders')).body.check.ok).toBe(true)
  })

  it('needs build.write and a signed-in person', async () => {
    expect((await call('', 'POST', '/api/clients/demo-orders/edit', { edit: { op: 'delete-box', id: 'x' } })).status).toBe(401)
    expect((await call('builder', 'POST', '/api/clients/demo-orders/edit', { edit: { op: 'add-box', use: 'code/attachment-text' } })).status).toBe(200)
    await call('builder', 'POST', '/api/clients/demo-orders/edit', { edit: { op: 'delete-box', id: 'attachment_text' } })
  })

  it('updates box inputs and settings via set-input and set-config, and upserts test cases', async () => {
    const addedBox = await edit({ op: 'add-box', use: 'code/attachment-text', label: 'Temp attachment' })
    expect(addedBox.status).toBe(200)
    const id = addedBox.body.id
    const setIn = await edit({ op: 'set-input', id, in: { ref: '$.item.ref', filename: '$.item.filename', contentType: '$.item.contentType' } })
    expect(setIn.status).toBe(200)
    expect(setIn.body.ir.nodes[id].in).toEqual({ ref: '$.item.ref', filename: '$.item.filename', contentType: '$.item.contentType' })

    const setCfg = await edit({ op: 'set-config', id, label: 'Read attachment v2', config: { tries: 2, timeout: 45, on_fail: 'skip' } })
    expect(setCfg.status).toBe(200)
    expect(setCfg.body.ir.nodes[id].label).toBe('Read attachment v2')
    expect(setCfg.body.ir.nodes[id].config).toEqual({ tries: 2, timeout: 45, on_fail: 'skip' })

    await edit({ op: 'delete-box', id })

    expect((await call('', 'POST', '/api/clients/demo-orders/cases', { name: 'unauth', input: { subject: 'x' } })).status).toBe(401)
    const createdCase = await call('owner', 'POST', '/api/clients/demo-orders/cases', { name: 'Deterministic sample', input: { messageId: '<det-1>', from: 'buyer@acme.test', subject: 'PO 100', body: '10 widgets' }, expect: 'finished' })
    expect(createdCase.status).toBe(201)
    expect(createdCase.body.replaced).toBe(false)
    expect(createdCase.body.cases.some((c: any) => c.name === 'Deterministic sample')).toBe(true)

    const updatedCase = await call('builder', 'POST', '/api/clients/demo-orders/cases', { name: 'Deterministic sample', input: { messageId: '<det-1>', from: 'buyer@acme.test', subject: 'PO 101', body: '12 widgets' }, expect: 'finished' })
    expect(updatedCase.status).toBe(200)
    expect(updatedCase.body.replaced).toBe(true)

    const at = updatedCase.body.cases.findIndex((c: any) => c.name === 'Deterministic sample')
    const url = `/api/clients/demo-orders/cases/${at}`
    expect((await call('owner', 'POST', '/api/clients/demo-orders/cases', { name: 'Deterministic sample', input: { subject: 'other' }, fresh: true })).status).toBe(409)
    expect((await call('owner', 'GET', url)).body).toMatchObject({ name: 'Deterministic sample', input: { subject: 'PO 101' }, expect: 'finished' })
    expect((await call('builder', 'PUT', url, { was: 'an older name', name: 'x' })).status).toBe(409)
    const saved = await call('builder', 'PUT', url, { was: 'Deterministic sample', name: 'Twelve widgets', expect: { status: 'waiting', path: ['email'] } })
    expect(saved.status).toBe(200)
    expect(saved.body.cases[at]).toMatchObject({ name: 'Twelve widgets', input: { subject: 'PO 101' }, expect: { status: 'waiting', path: ['email'] } })
    expect((await call('owner', 'DELETE', `${url}?was=Twelve%20widgets`)).body.cases.some((c: any) => c.name === 'Twelve widgets')).toBe(false)
    expect((await call('owner', 'GET', '/api/clients/demo-orders/cases/999')).status).toBe(404)
  })
})

describe('Rerun from a single box', () => {
  const rerun = (b: unknown, id = runId) => call('owner', 'POST', `/api/runs/${id}/rerun-box`, b)
  let box: any
  let src: any

  it('shows what the box used: the prompt text it ran with, its model, and the models to pick from', async () => {
    src = (await GET(`/v1/runs/${runId}`)).body
    expect(src.run.status).toBe('finished')
    box = (await GET(`/api/runs/${runId}/box/read`)).body
    expect(box.prompts).toHaveLength(1)
    expect(box.prompts[0]).toMatchObject({ key: 'demo-orders.read-order.main' })
    expect(box.prompts[0].text.length).toBeGreaterThan(20)
    expect(box.models).toEqual(expect.arrayContaining(['fake-fast', 'fake-reader']))
  })

  it('reruns with a changed prompt: the earlier boxes are answered from the record, nothing real is called', async () => {
    const r = await rerun({ nodeId: 'read', promptKey: 'demo-orders.read-order.main', promptText: box.prompts[0].text + '\nBe brief.' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ from: 'read', changedPrompt: 'demo-orders.read-order.main' })
    const out = (await GET(`/v1/runs/${r.body.runId}`)).body
    expect(out.run.mode).toBe('replay')
    expect(out.run.parentRunId ?? out.run.parent_run_id).toBe(runId)
    expect(['finished', 'failed']).toContain(out.run.status)
    // the first boxes cost nothing: their calls came from the record
    const before = out.nodes.filter((n: any) => n.nodeId === 'start')
    expect(before.every((n: any) => Number(n.costUsd ?? 0) === 0)).toBe(true)
  })

  it('reruns with another model: a new tuned bundle is made, the source run is untouched', async () => {
    const other = box.models.find((m: string) => m !== box.model) ?? 'fake-fast'
    const r = await rerun({ nodeId: 'read', model: other })
    expect(r.status).toBe(200)
    expect(r.body.model).toBe(other)
    const out = (await GET(`/v1/runs/${r.body.runId}`)).body
    expect(out.run.bundleId).not.toBe(src.run.bundleId)
    expect((await GET(`/v1/runs/${runId}`)).body.run.status).toBe('finished')
    const bundle = (await c.p.services.deployments.get(T, out.run.bundleId))!
    expect(bundle.tuning.nodeConfig.read).toMatchObject({ model: other })
  })

  it('prices a rerun before it runs: this box and the ones after it, on the model each would use', async () => {
    const est = (b: unknown, id = runId) => call('owner', 'POST', `/api/runs/${id}/rerun-box/estimate`, b)
    const replaysBefore = (await GET(`/v1/runs/${runId}`)).body.replays.length
    const same = await est({ nodeId: 'read' })
    expect(same.status).toBe(200)
    expect(same.body.from).toBe('read')
    expect(same.body.boxes[0].nodeId).toBe('read')
    expect(same.body.skipped).toBeGreaterThanOrEqual(1) // the trigger answers from the record
    expect(same.body.estimateUsd).toBeGreaterThan(0)
    expect(same.body.real).toBe(false)
    const dearer = await est({ nodeId: 'read', model: 'fake-reader' })
    const cheaper = await est({ nodeId: 'read', model: 'fake-fast' })
    expect(dearer.body.estimateUsd).toBeGreaterThan(cheaper.body.estimateUsd)
    expect(cheaper.body.boxes[0].model).toBe('fake-fast')
    expect((await est({ nodeId: 'read', model: 'gpt-nonexistent' })).status).toBe(400)
    expect((await est({ nodeId: 'ghost' })).status).toBe(404)
    expect((await est({ nodeId: 'read' }, 'run_nothing')).status).toBe(404)
    expect((await call('', 'POST', `/api/runs/${runId}/rerun-box/estimate`, { nodeId: 'read' })).status).toBe(401)
    // asking costs nothing and writes nothing
    expect((await GET(`/v1/runs/${runId}`)).body.replays.length).toBe(replaysBefore)
  })

  it('says in words what is wrong with a request', async () => {
    expect(await rerun({ nodeId: 'read' })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/same answer/) } })
    expect((await rerun({ nodeId: 'read', model: 'gpt-nonexistent' })).body.error).toMatch(/There is no model called gpt-nonexistent/)
    expect((await rerun({ nodeId: 'ghost', model: 'fake-fast' })).status).toBe(404)
    expect((await rerun({ nodeId: 'read', promptKey: 'other.key', promptText: 'x' })).body.error).toBe('This step did not use that prompt.')
    expect((await rerun({ nodeId: 'read', model: 'fake-fast' }, 'run_nothing')).status).toBe(404)
    expect((await call('', 'POST', `/api/runs/${runId}/rerun-box`, { nodeId: 'read', model: 'fake-fast' })).status).toBe(401)
  })
})

describe('the prompts of a run, for the Replay dialog', () => {
  it('lists the prompt keys and the text the run really used', async () => {
    const p = (await GET(`/api/runs/${runId}/prompts`)).body
    expect(p.map((x: any) => x.key)).toContain('demo-orders.read-order.main')
    expect(p[0].text.length).toBeGreaterThan(20)
  })
})
