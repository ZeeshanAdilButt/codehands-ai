import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScriptedProvider } from '@ap/ai-providers'
import { SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

/** What happens to work that is still going on in one project when the owner opens another. */
const T = 'demo-shop'
let scratch: string
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let token: string
let a: { root: string; key: string }
let b: { root: string; key: string }
let replies: (object | string)[]
/** Set by a test: the model waits here, so the test can switch projects while it answers. */
let hold: { asked: () => void; until: Promise<void> } | undefined

const call = async (method: string, path: string, body?: unknown) => {
  const r = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': T, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, body: (await r.json()) as any }
}
const open = (p: { root: string }) => call('POST', '/api/projects/open', { root: p.root })
const saved = (p: { key: string }) => {
  const d = join(scratch, 'data', 'projects', p.key, 'interviews')
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.json')) : []
}
const read = (p: { key: string }, id: string) => JSON.parse(readFileSync(join(scratch, 'data', 'projects', p.key, 'interviews', `${id}.json`), 'utf8'))
const clients = (p: { root: string }) => {
  const d = join(p.root, 'clients', T)
  return existsSync(d) ? readdirSync(d) : []
}
/** Runs `during` while the model is answering the request that `ask` sends. */
const whileAnswering = async <R>(ask: () => Promise<R>, during: () => Promise<unknown>): Promise<R> => {
  let asked!: () => void
  let go!: () => void
  const waiting = new Promise<void>((r) => (asked = r))
  hold = { asked, until: new Promise<void>((r) => (go = r)) }
  const answer = ask()
  try {
    await waiting
    await during()
  } finally {
    hold = undefined
    go()
  }
  return answer
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'jiffy-switch-'))
  const cfg = join(scratch, 'gitconfig')
  writeFileSync(cfg, '')
  const env = { PATH: process.env.PATH, Path: process.env.Path, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: scratch, USERPROFILE: scratch }
  const model = new ScriptedProvider(async () => {
    const wait = hold
    wait?.asked()
    await wait?.until
    return replies.shift()!
  })
  c = await createConsoleContext({ dataDir: join(scratch, 'data'), memory: true, env, extraProviders: [model], projects: { registryFile: join(scratch, 'data', 'projects.json'), gitEnv: env } })
  app = createConsoleApp(c)
  const login = { email: 'owner@test.local', password: 'a long test passphrase' }
  await ensureFirstOwner(c, login)
  token = (await c.p.accounts.login(login.email, login.password)).token
  const make = async (name: string) => (await call('POST', '/api/projects', { name, location: join(scratch, 'projects'), identity: { name: 'Test Owner', email: 'owner@example.com' } })).body.project
  a = await make('First')
  b = await make('Second')
})
beforeEach(async () => {
  replies = [...SCRIPT_REPLIES]
  await open(a)
})
afterAll(async () => {
  await c?.close()
  rmSync(scratch, { recursive: true, force: true })
})

const start = (client: string) => call('POST', '/api/interviews', { client, provider: 'scripted', blueprint: 'none', text: 'Orders come in by email and we put them into our ERP.' })

describe('switching projects while Ask AI answers', () => {
  it('saves a new conversation in the project it was started in', async () => {
    const r = await whileAnswering(() => start('new-one'), () => open(b))
    expect(r.status).toBe(200)
    expect(c.projects.current?.key).toBe(b.key)
    expect(saved(a)).toContain(`${r.body.interview.id}.json`)
    expect(saved(b)).toEqual([])
    expect((await call('GET', `/api/interviews/${r.body.interview.id}`)).status).toBe(404)
    await open(a)
    expect((await call('GET', `/api/interviews/${r.body.interview.id}`)).body.interview.turn).toBe(1)
  })

  it('saves a reply, and a message whose reply failed, in that project', async () => {
    const { id } = (await start('replies')).body.interview
    const turn = (text: string) => call('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', text })
    expect((await whileAnswering(() => turn('Some more about it.'), () => open(b))).status).toBe(200)
    expect(read(a, id).turn).toBe(2)
    await open(a)
    // two replies that cannot be used: the turn fails, and the message is kept
    replies = ['not what was asked for', 'nor this']
    expect((await whileAnswering(() => turn('A message to keep.'), () => open(b))).status).toBe(502)
    expect(JSON.stringify(read(a, id).messages)).toContain('A message to keep.')
    expect(saved(b)).toEqual([])
    expect(clients(b)).toEqual([])
  })

  it('finishes the reply when the project was closed, and says so when none is open', async () => {
    const r = await whileAnswering(() => start('closed'), () => call('POST', '/api/projects/close'))
    expect(r.status).toBe(200)
    expect(saved(a)).toContain(`${r.body.interview.id}.json`)
    expect(await call('GET', '/api/interviews')).toMatchObject({ status: 409, body: { noProject: true } })
  })

  it('answers the request that opens a project with that project', async () => {
    expect((await open(b)).body.project.key).toBe(b.key)
    expect((await call('GET', '/api/projects/current')).body.project.key).toBe(b.key)
  })
})

describe('a request keeps its project to the end', () => {
  it('in folders, state and names, and does not load its code into the one that is open now', async () => {
    let go!: () => void
    const wait = new Promise<void>((r) => (go = r))
    const job = c.projects.during(async () => {
      await wait
      return { clients: c.clientsDir, data: c.projectData, ref: c.projects.codeRef(T, 'x'), load: await c.projects.loadWorkspace(T) }
    })
    await c.projects.open(b.root)
    go()
    expect(await job).toEqual({ clients: join(a.root, 'clients'), data: join(scratch, 'data', 'projects', a.key), ref: `projects/${a.key}/clients/${T}/x`, load: { loaded: [], failed: [] } })
    expect(c.clientsDir).toBe(join(b.root, 'clients'))
  })
})
