import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../apps/console/src/index.ts'

/**
 * The browser test kit in tests/e2e/invoice-pdf, run the way the console runs it: an email with real PDF invoices
 * attached, a for-each over the attachments, the PDF reader, the invoice matching blueprint's stand-in model, ERP and
 * accounting API, and person reviews. Every case goes through POST /api/workflows/:name/test-run, as "Run a test" does.
 */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const kit = join(repoRoot, 'tests', 'e2e', 'invoice-pdf')
const T = 'e2e-test-co'
const FOLDER = 'invoice-pdf-test'
const WORKFLOW = 'invoice-pdf-test'
const PASS = 'a long test passphrase'
const cases = (parseYaml(readFileSync(join(kit, 'tests', 'cases.yaml'), 'utf8')) as any).cases as any[]

let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
let token = ''
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': T }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

/** Runs one case as "Run a test" does, answers its reviews in order, and reads back what the run did. */
async function runCase(index: number) {
  const r = await call('POST', `/api/workflows/${WORKFLOW}/test-run`, { sample: `case:${index}` })
  expect(r.status, JSON.stringify(r.body)).toBe(202)
  await c.p.worker.drain()
  for (const a of cases[index].answers ?? []) {
    const open = (await c.p.services.runs.openReviews(T)).find((x) => x.runId === r.body.runId)
    if (!open) break
    await c.p.services.runs.answerReview(T, open.id, a)
    await c.p.worker.drain()
  }
  const view = (await c.p.services.runs.get(T, r.body.runId))!
  const output = (key: string) => {
    const [nodeId, ...rest] = key.split('.')
    let cur: any = [...view.nodes].reverse().find((n) => n.nodeId === nodeId)?.output
    for (const seg of rest) cur = cur == null ? undefined : cur[seg]
    return cur
  }
  return { view, path: view.nodes.map((n) => n.nodeId), output, error: view.run.error, failed: view.nodes.filter((n) => n.status === 'failed').map((n) => [n.nodeId, n.error]) }
}

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'pdf-'))
  c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH } })
  app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  await c.p.accounts.createWorkspace({ id: T, name: 'E2E Test Co' }, 'test')
  token = (await c.p.accounts.login('owner@test.local', PASS)).token
  cpSync(kit, join(scratch, 'clients', T, FOLDER), { recursive: true })
}, 120000)
afterAll(async () => {
  await c?.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('invoice PDF test kit, through the console', () => {
  it('offers every case as a sample that fits the email trigger, linked to the blueprint', async () => {
    const s = (await call('GET', `/api/workflows/${WORKFLOW}/samples`)).body
    expect(s.blueprint).toBe('invoice-matching')
    expect(s.samples.map((x: any) => x.label)).toEqual(cases.map((k) => `Blueprint sample: ${k.name}`))
  })

  cases.forEach((k, i) => {
    it(k.name, async () => {
      const r = await runCase(i)
      expect({ status: r.view.run.status, path: r.path, failed: r.failed }).toEqual({ status: k.expect.status, path: k.expect.path, failed: [] })
      for (const [key, want] of Object.entries(k.expect.outputs ?? {})) expect(r.output(key), key).toEqual(want)
    }, 60000)
  })

  it('posted each approved or clean invoice once, to the stand-in accounting API', async () => {
    const rows = await c.p.root.forTenant(T).query(`select node_id, output from node_runs where node_id = 'post_bill' and status = 'ok'`)
    const posted = rows.map((x: any) => x.output?.status)
    expect(posted.length).toBe(cases.flatMap((k) => k.expect.path as string[]).filter((x) => x === 'post_bill').length)
    expect(new Set(posted)).toEqual(new Set(['created']))
  })
})
