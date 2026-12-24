import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createConsoleApp, createConsoleContext, defaultRepoRoot, type ConsoleContext } from '../src/index.ts'

/** The Code tab: who may open programs, two workspaces kept apart, and the folder of a workflow that had none. */
const PASS = 'a-made-up-password-1'
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let scratch: string
const token: Record<string, string> = {}
let opened: unknown[][] = []

const from = (address?: string) => (address ? { incoming: { socket: { remoteAddress: address, remotePort: 5000, remoteFamily: address.includes(':') ? 'IPv6' : 'IPv4' } } } : undefined)
const call = async (who: string, tenant: string, method: string, path: string, o: { body?: unknown; address?: string; headers?: Record<string, string> } = {}) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': tenant, authorization: `Bearer ${token[who]}`, ...o.headers }, body: o.body === undefined ? undefined : JSON.stringify(o.body) }, from(o.address) as never)
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const HERE = '127.0.0.1'

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'code-tab-'))
  for (const [ws, says] of [['demo-shop', 'first'], ['second', 'second']]) put(join(scratch, 'clients', ws, 'orders', 'workflow.yaml'), `workflow: orders\ndescription: ${says}\nnodes:\n  start: { use: triggers/email }\nedges: []\n`)
  put(join(scratch, 'clients', 'second', 'only-second', 'workflow.yaml'), 'workflow: only-second\nnodes:\n  start: { use: triggers/email }\nedges: []\n')
  c = await createConsoleContext({
    repoRoot: defaultRepoRoot, dataDir: join(scratch, 'data'), clientsDir: join(scratch, 'clients'), memory: true, env: { PATH: process.env.PATH },
    launcher: {
      openFolder: (...a) => void opened.push(['folder', a[0]]), openEditor: (...a) => void opened.push(['editor', a[0], a[1]]),
      openClaude: (...a) => void opened.push(['claude', a[0]]), openCodex: async (...a) => void opened.push(['codex', a[0]]), installed: () => ({ editor: true, claude: true, codex: false }),
    },
  })
  app = createConsoleApp(c)
  await c.p.accounts.createWorkspace({ id: 'second', name: 'Second' }, 'test')
  for (const [who, role] of [['owner', 'agency-owner'], ['editor', 'agency-builder']] as const) {
    await c.p.accounts.createUser({ email: `${who}@test.local`, password: PASS, role })
    token[who] = (await c.p.accounts.login(`${who}@test.local`, PASS)).token
}
})
afterAll(async () => {
  await c.close()
  rmSync(scratch, { recursive: true, force: true })
})
beforeEach(() => { opened = [] })

describe('opening programs', () => {
  const open = (who: string, o: Parameters<typeof call>[4]) => call(who, 'demo-shop', 'POST', '/api/clients/orders/open', { body: { program: 'folder' }, ...o })

  it('works for the owner on this computer, with the folder as it is on the disk', async () => {
    expect((await open('owner', { address: HERE })).status).toBe(200)
    expect((await open('owner', { address: '::1' })).status).toBe(200)
    expect(opened).toEqual(Array(2).fill(['folder', join(scratch, 'clients', 'demo-shop', 'orders')]))
  })
  it.each([
    ['another computer', { address: '192.168.1.20' }],
    ['no connection to look at', {}],
    ['a proxy on this computer', { address: HERE, headers: { 'x-forwarded-for': '203.0.113.9' } }],
    ['a caller who writes the host itself', { address: '203.0.113.9', headers: { host: 'localhost' } }],
  ])('is refused from %s', async (_name, o) => {
    expect((await open('owner', o)).status).toBe(403)
    expect(opened).toEqual([])
  })
  it('is refused for everybody but the owner', async () => {
    expect((await open('editor', { address: HERE })).status).toBe(403)
    expect(opened).toEqual([])
  })
  it('opens a file of the folder and nothing else', async () => {
    expect((await open('owner', { address: HERE, body: { program: 'editor', path: 'workflow.yaml' } })).status).toBe(200)
    for (const path of ['../only-second/workflow.yaml', '..\\x', '--help', 'C:\\Windows\\win.ini', '']) expect((await open('owner', { address: HERE, body: { program: 'editor', path } })).status).toBe(404)
    expect((await open('owner', { address: HERE, body: { program: 'cmd' } })).status).toBe(400)
    expect(opened).toHaveLength(1)
  })
  it('says on the page whether it is possible', async () => {
    expect((await call('owner', 'demo-shop', 'GET', '/api/clients/orders/files', { address: HERE })).body.open).toMatchObject({ folder: true, editor: true })
    expect((await call('owner', 'demo-shop', 'GET', '/api/clients/orders/files')).body.open).toBeNull()
    expect((await call('editor', 'demo-shop', 'GET', '/api/clients/orders/files', { address: HERE })).body.open).toBeNull()
  })
})

describe('two workspaces', () => {
  it('each sees its own files under the same name', async () => {
    const text = async (t: string) => (await call('owner', t, 'GET', '/api/clients/orders/file?path=workflow.yaml')).body.content
    expect(await text('demo-shop')).toContain('description: first')
    expect(await text('second')).toContain('description: second')
  })
  it('does not find the folder of the other', async () => {
    expect((await call('owner', 'demo-shop', 'GET', '/api/clients/only-second/files')).status).toBe(404)
    expect((await call('owner', 'demo-shop', 'GET', '/api/workflows/only-second/folder')).body).toEqual({ folder: null })
    expect((await call('owner', 'demo-shop', 'POST', '/api/workflows/only-second/folder', { body: {} })).status).toBe(404)
    expect((await call('owner', 'demo-shop', 'GET', `/api/clients/orders/file?path=${encodeURIComponent('../../second/only-second/workflow.yaml')}`)).status).not.toBe(200)
  })
})

describe('get the code', () => {
  const get = (name: string, tenant = 'demo-shop') => call('owner', tenant, 'POST', `/api/workflows/${name}/folder`, { body: {} })

  it('writes the folder of a blueprint workflow, which then compiles and deploys', async () => {
    const r = await get('invoice-matching')
    expect([r.status, r.body.folder]).toEqual([201, 'invoice-matching'])
    const dir = join(scratch, 'clients', 'demo-shop', 'invoice-matching')
    for (const f of ['workflow.yaml', 'prompts/read-invoice.main.md', 'schemas/index.ts', 'tests/cases.yaml', 'components/code/match-purchase-order-copy/component.ts']) expect(existsSync(join(dir, f)), f).toBe(true)
    const d = (await call('owner', 'demo-shop', 'GET', '/api/clients/invoice-matching')).body
    expect([d.check.ok, d.check.errors, d.check.needsCode]).toEqual([true, [], []])
    const deployed = await call('owner', 'demo-shop', 'POST', '/api/clients/invoice-matching/deploy', { body: {} })
    expect([deployed.status, deployed.body.promptConflicts]).toEqual([201, undefined])
  })
  it('does nothing the second time, so nothing of the owner is written over', async () => {
    const file = join(scratch, 'clients', 'demo-shop', 'invoice-matching', 'workflow.yaml')
    const mine = readFileSync(file, 'utf8') + '# mine\n'
    writeFileSync(file, mine)
    expect((await get('invoice-matching')).body).toEqual({ folder: 'invoice-matching', copied: [] })
    expect(readFileSync(file, 'utf8')).toBe(mine)
  })
  it('takes another name when a folder of that name holds something else', async () => {
    put(join(scratch, 'clients', 'demo-shop', 'lead-qualifying', 'notes.txt'), 'mine')
    expect((await get('lead-qualifying')).body.folder).toBe('lead-qualifying-2')
    expect(readFileSync(join(scratch, 'clients', 'demo-shop', 'lead-qualifying', 'notes.txt'), 'utf8')).toBe('mine')
  })
  it('makes one folder when it is asked twice at once', async () => {
    const both = await Promise.all([get('document-intake', 'second'), get('document-intake', 'second')])
    expect(both.map((r) => r.body.folder)).toEqual(['document-intake', 'document-intake'])
    expect(existsSync(join(scratch, 'clients', 'second', 'document-intake-2'))).toBe(false)
  })
})
