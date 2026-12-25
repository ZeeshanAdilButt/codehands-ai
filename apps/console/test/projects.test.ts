import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findExecutable, runProcess, ScriptedProvider } from '@ap/ai-providers'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { gitOnlyDir, prependPath, writeStandInGh } from '../../../packages/builder/test/standins.ts'
import { createConsoleApp, createConsoleContext, type ConsoleContext, type Launcher } from '../src/index.ts'
import { focus } from '../src/phases.ts'
import { workflowFiles } from '../web/src/workflow-files.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const OWNER = { name: 'Test Owner', email: 'owner@example.com' }
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let plain: ConsoleContext
let plainApp: ReturnType<typeof createConsoleApp>
let scratch: string
let env: NodeJS.ProcessEnv
let token = ''
let projectRoot = ''
const launched: string[] = []
const launcher: Launcher = {
  openFolder: (r) => void launched.push('folder:' + r),
  openEditor: (r, f) => void launched.push('editor:' + (f ?? r)),
  openClaude: (r) => void launched.push('claude:' + r),
  openCodex: async (r) => void launched.push('codex:' + r),
  installed: () => ({ editor: true, claude: true, codex: false }),
}

const call = async (method: string, path: string, body?: unknown, a = app, tenant = 'demo-shop') => {
  const res = await a.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': tenant, authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const git = async (root: string, ...args: string[]) => (await runProcess(findExecutable('git', env)!, args, { cwd: root, env })).stdout.trim()
const listAll = (dir: string, base = dir, out: string[] = []): string[] => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue
    if (e.isDirectory()) listAll(join(dir, e.name), base, out)
    else out.push(join(dir, e.name).slice(base.length + 1).replace(/\\/g, '/'))
  }
  return out.sort()
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'jiffy-pc-'))
  const cfg = join(scratch, 'gitconfig')
  writeFileSync(cfg, '')
  env = { PATH: process.env.PATH, Path: process.env.Path, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: scratch, USERPROFILE: scratch, JIFFY_PROJECTS_DIR: join(scratch, 'Documents', 'projects') }
  // only git on the PATH: no real gh and no real claude can be reached from these tests
  const gitDir = gitOnlyDir(scratch)
  env.PATH = gitDir
  env.Path = gitDir
  const scripted = new ScriptedProvider([...SCRIPT_REPLIES, { files: [{ path: 'components/code/summarise-order/component.ts', content: COMPONENT_TS }], notes: 'Wrote the summary component.' }, 'Review the rounding.'])
  c = await createConsoleContext({
    repoRoot, dataDir: join(scratch, 'appdata'), memory: true, env, extraProviders: [scripted], launcher,
    projects: { registryFile: join(scratch, 'appdata', 'projects.json'), gitEnv: env },
  })
  app = createConsoleApp(c)
  await c.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
  token = (await c.p.accounts.login('owner@test.local', 'a long test passphrase')).token
  // the hosted / pnpm start shape: no projects, the repository's own clients folder
  plain = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'plaindata'), clientsDir: join(scratch, 'plainclients'), memory: true, env: { PATH: process.env.PATH } })
  plainApp = createConsoleApp(plain)
  await plain.p.accounts.createUser({ email: 'owner@test.local', password: 'a long test passphrase', role: 'agency-owner' })
}, 90000)
afterAll(async () => {
  await c.close()
  await plain.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('project root resolution', () => {
  it('is the repository clients folder without projects, and never creates a project there', async () => {
    expect(plain.projects.enabled).toBe(false)
    expect(plain.clientsDir).toBe(join(scratch, 'plainclients'))
    const login = (await plain.p.accounts.login('owner@test.local', 'a long test passphrase')).token
    const r = await plainApp.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login}` }, body: JSON.stringify({ name: 'x' }) })
    expect(r.status).toBe(400)
    const list = await plainApp.request('/api/projects', { headers: { authorization: `Bearer ${login}` } })
    expect((await list.json()).enabled).toBe(false)
    const about = await plainApp.request('/api/about', { headers: { authorization: `Bearer ${login}`, 'x-tenant-id': 'demo-shop' } })
    expect((await about.json()).desktop).toBe(false)
  })

  it('asks for a project before anything reads or writes clients', async () => {
    const r = await call('GET', '/api/clients')
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ noProject: true })
    expect((await call('GET', '/api/interviews')).status).toBe(409)
    expect((await call('GET', '/api/about')).body).toMatchObject({ desktop: true, project: null })
    expect((await call('GET', '/api/projects/current')).status).toBe(409)
    expect(existsSync(join(repoRoot, 'clients', 'demo-shop', 'demo-orders'))).toBe(false)
  })
})

describe('Projects: new, open, recent', () => {
  it('lists the default location and asks for a git identity when git has none', async () => {
    const l = (await call('GET', '/api/projects')).body
    expect(l).toMatchObject({ enabled: true, current: null, recent: [], git: { installed: true, identity: {} } })
    expect(l.defaultLocation).toBe(join(scratch, 'Documents', 'projects'))
    const r = await call('POST', '/api/projects', { name: 'Acme Orders', blueprint: 'support-ticket-triage' })
    expect(r.status).toBe(409)
    expect(r.body.needsIdentity).toBe(true)
    expect(existsSync(join(scratch, 'Documents', 'projects', 'acme-orders'))).toBe(false)
  })

  it('creates a project: folder, scaffold, git init, first commit under the owner identity', async () => {
    const r = await call('POST', '/api/projects', { name: 'Acme Orders', blueprint: 'support-ticket-triage', identity: OWNER })
    expect(r.status).toBe(201)
    projectRoot = r.body.project.root
    expect(projectRoot).toBe(join(scratch, 'Documents', 'projects', 'acme-orders'))
    expect(r.body.status).toMatchObject({ branch: 'main', clean: true, hasCommits: true })
    expect(r.body.log).toHaveLength(1)
    expect(await git(projectRoot, 'log', '-1', '--pretty=%an <%ae>|%s')).toBe('Test Owner <owner@example.com>|Start the Acme Orders project')
    expect(existsSync(join(projectRoot, 'CLAUDE.md'))).toBe(true)
    expect(existsSync(join(projectRoot, 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(projectRoot, '.jiffy', 'sdk', 'node_modules', 'zod', 'package.json'))).toBe(true)
    // the same name again does not overwrite anything
    expect((await call('POST', '/api/projects', { name: 'Acme Orders', identity: OWNER })).status).toBe(409)
    const cur = (await call('GET', '/api/projects/current')).body
    expect(cur.project).toMatchObject({ name: 'Acme Orders', blueprint: 'support-ticket-triage' })
    expect(cur.status.clean).toBe(true)
    expect((await call('GET', '/api/about')).body.project.root).toBe(projectRoot)
  })

  it('remembers recent projects, closes, and opens an existing folder (and refuses other folders)', async () => {
    expect((await call('GET', '/api/projects')).body.recent.map((p: any) => p.name)).toEqual(['Acme Orders'])
    expect((await call('POST', '/api/projects/close')).status).toBe(200)
    expect((await call('POST', '/api/projects/current/open-codex')).status).toBe(409)
    expect((await call('GET', '/api/clients')).status).toBe(409)
    mkdirSync(join(scratch, 'plain-folder'))
    expect((await call('POST', '/api/projects/inspect', { root: join(scratch, 'plain-folder') })).body).toEqual({ isProject: false })
    expect((await call('POST', '/api/projects/inspect', { root: projectRoot })).body).toEqual({ isProject: true, name: 'Acme Orders' })
    const bad = await call('POST', '/api/projects/open', { root: join(scratch, 'plain-folder') })
    expect(bad.status).toBe(409)
    expect(bad.body.error).toMatch(/not a Code Hands AI project/)
    const ok = await call('POST', '/api/projects/open', { root: projectRoot })
    expect(ok.status).toBe(200)
    expect((await call('GET', '/api/clients')).body).toEqual([])
  })
})

describe('everything works inside the selected project', () => {
  let ivId = ''
  const ws = () => join(projectRoot, 'clients', 'demo-shop', 'demo-orders')

  it('an interview generates files into the project, not into the app folder', async () => {
    const chat = vi.spyOn(ScriptedProvider.prototype, 'chat')
    const first = await call('POST', '/api/interviews', { client: 'Demo Orders', provider: 'scripted', text: 'Orders come by email.', blueprint: 'none' })
    expect(first.status).toBe(200)
    ivId = first.body.interview.id
    await call('POST', `/api/interviews/${ivId}/turn`, { provider: 'scripted', answers: [{ questionId: 'q1', text: 'An ERP' }, { questionId: 'q2', text: 'Under 10000' }] })
    await call('POST', `/api/interviews/${ivId}/turn`, { provider: 'scripted', phase: 'analyze', answers: [{ questionId: 'q3', text: 'Stop and retry' }] })
    // the start and a normal reply carry no phase instruction; a phase the person chose does
    const prompts = chat.mock.calls.map(([req]) => req.prompt)
    chat.mockRestore()
    expect(prompts).toHaveLength(3)
    expect(prompts.map((p) => p.includes('NOTE:'))).toEqual([false, false, true])
    expect(prompts[2]).toContain(focus.analyze)
    expect((await call('PUT', `/api/interviews/${ivId}/lock`, { box: 'kind', locked: true })).status).toBe(200)
    const gen = await call('POST', `/api/interviews/${ivId}/generate`)
    expect(gen.status).toBe(200)
    expect(gen.body.check.needsCode.map((n: any) => n.nodeId)).toEqual(['summary'])
    expect(existsSync(join(ws(), 'workflow.yaml'))).toBe(true)
    expect(existsSync(join(repoRoot, 'clients', 'demo-shop', 'demo-orders'))).toBe(false)
    // interviews and working copies are the app's, kept under its data folder keyed by the project, not in the project
    const key = c.projects.current!.key
    expect(existsSync(join(scratch, 'appdata', 'projects', key, 'interviews', ivId + '.json'))).toBe(true)
    expect(listAll(projectRoot).some((f) => f.includes(ivId))).toBe(false)
    const st = (await call('GET', '/api/projects/current')).body.status
    expect(st.clean).toBe(false)
    expect(st.files.every((f: any) => f.path.startsWith('clients/demo-shop/demo-orders/'))).toBe(true)
  })

  it('an interview of another project is not listed here', async () => {
    const other = (await call('POST', '/api/projects', { name: 'Other', identity: OWNER })).body.project.root
    expect((await call('GET', '/api/interviews')).body).toEqual([])
    expect((await call('GET', '/api/clients')).body).toEqual([])
    await call('POST', '/api/projects/open', { root: projectRoot })
    expect((await call('GET', '/api/interviews')).body.map((i: any) => i.id)).toEqual([ivId])
    expect(other).toBe(join(scratch, 'Documents', 'projects', 'other'))
  })

  it('Build it type-checks against the vendored SDK, Accept writes into the project, Commit commits only those files', async () => {
    const b = await call('POST', '/api/clients/demo-orders/builds', { provider: 'scripted', boxes: 'all' })
    expect(b.status).toBe(202)
    await c.buildsFor('demo-shop').idle()
    const rec = (await call('GET', `/api/builds/${b.body.id}`)).body
    expect(rec.status).toBe('review')
    expect(rec.checks.find((x: any) => x.name === 'Type check')).toMatchObject({ status: 'pass' })
    expect(existsSync(join(ws(), 'components', 'code', 'summarise-order', 'component.ts'))).toBe(false) // nothing is written before Accept
    // the working copy is in the app data folder, not in the project
    expect(rec.sandbox.startsWith(join(scratch, 'appdata', 'projects'))).toBe(true)
    const task = readFileSync(join(rec.sandbox, 'BUILD_TASK.md'), 'utf8')
    expect(task).toContain('An order email arrives')
    expect(task).not.toContain('Orders come by email.')
    const costs = () => call('GET', '/api/ai/phase-usage/demo-orders')
    const before = (await costs()).body
    expect(before.map((entry: any) => entry.phase)).toEqual(['understand', 'plan', 'analyze', 'implement'])
    expect((await costs()).body).toEqual(before)
    const review = await call('POST', `/api/builds/${b.body.id}/review`, { provider: 'scripted' })
    expect(review.body.text).toContain('Review the rounding')
    expect((await costs()).body.at(-1)).toMatchObject({ phase: 'review', calls: 1, unknownCalls: 1 })
    expect((await call('GET', `/api/builds/${b.body.id}`)).body.status).toBe('review')
    expect(existsSync(join(ws(), 'components/code/summarise-order/component.ts'))).toBe(false)
    const acc = await call('POST', `/api/builds/${b.body.id}/accept`)
    expect(acc.status).toBe(200)
    expect(acc.body.loaded.failed).toEqual([])
    expect(acc.body.build.accepted).toEqual(['components/code/summarise-order/component.ts'])
    expect(existsSync(join(ws(), 'components', 'code', 'summarise-order', 'component.ts'))).toBe(true)

    // nothing is committed by accepting
    expect(await git(projectRoot, 'rev-list', '--count', 'HEAD')).toBe('1')
    const accepted = acc.body.build.accepted.map((p: string) => `clients/demo-shop/demo-orders/${p}`)
    const selected = workflowFiles((await call('GET', '/api/projects/current')).body.status.files, 'demo-shop', 'demo-orders').map(f => f.path)
    expect(selected).toEqual(expect.arrayContaining([...accepted, 'clients/demo-shop/demo-orders/workflow.yaml', 'clients/demo-shop/demo-orders/spec.json', 'clients/demo-shop/demo-orders/.jiffy/manifest.json']))
    const none = await call('POST', '/api/projects/current/commit', { message: '', files: accepted })
    expect(none.status).toBe(409)
    expect(none.body.error).toMatch(/message/)
    // the project's own git config holds the identity from the first commit; take it away and the commit button asks for one
    await git(projectRoot, 'config', '--unset-all', 'user.name')
    await git(projectRoot, 'config', '--unset-all', 'user.email')
    const done = await call('POST', '/api/projects/current/commit', { message: 'Add the order summary box', files: accepted })
    expect(done.status).toBe(409)
    expect(done.body.needsIdentity).toBe(true)
    const r = await call('POST', '/api/projects/current/commit', { message: 'Add the order summary box', files: accepted, identity: OWNER })
    expect(r.status).toBe(201)
    expect(r.body.commit.files).toEqual(accepted)
    expect(await git(projectRoot, 'log', '-1', '--pretty=%an <%ae>|%B')).toBe('Test Owner <owner@example.com>|Add the order summary box')
    expect(await git(projectRoot, 'show', '--name-only', '--pretty=', 'HEAD')).toBe(accepted.join('\n'))
    // the other generated files are still waiting, uncommitted
    const left = r.body.status.files.map((f: any) => f.path)
    expect(left).toContain('clients/demo-shop/demo-orders/workflow.yaml')
    expect(left).not.toContain(accepted[0])
  }, 180000)

  it('commits the remaining workflow files without touching another workflow, a sibling workspace or local secrets', async () => {
    writeFileSync(join(ws(), '.env'), 'EXAMPLE=test')
    const cur = (await call('GET', '/api/projects/current')).body
    const files = workflowFiles([...cur.status.files, { path: 'clients/demo-shop/demo-orders-2/workflow.yaml' }, { path: 'clients/other/demo-orders/spec.json' }], 'demo-shop', 'demo-orders').map(f => f.path)
    expect(files).toContain('clients/demo-shop/demo-orders/workflow.yaml')
    expect(files.every(p => p.startsWith('clients/demo-shop/demo-orders/'))).toBe(true)
    expect(files.some(p => p.endsWith('/.env'))).toBe(false)
    const wrong = await call('POST', '/api/projects/current/commit', { projectKey: 'another-project', files, message: 'Wrong folder' })
    expect(wrong.status).toBe(409)
    const saved = await call('POST', '/api/projects/current/commit', { projectKey: cur.project.key, files, message: 'Save the workflow' })
    expect(saved.status).toBe(201)
    expect(saved.body.commit.files).toEqual(files)
    expect(saved.body.status.clean).toBe(true)
    expect(await git(projectRoot, 'show', 'HEAD:clients/demo-shop/demo-orders/workflow.yaml')).toContain('summarise-order')
  }, 60000)

  it('deploys and runs from the project files, and keeps an index of the runs by project', async () => {
    const dep = await call('POST', '/api/clients/demo-orders/deploy')
    expect([dep.status, dep.body.error]).toEqual([201, undefined])
    const samples = (await call('GET', '/api/clients/demo-orders/samples')).body
    const run = await call('POST', '/api/clients/demo-orders/run', { input: samples[0].input })
    expect(run.status).toBe(202)
    await c.p.worker.drain()
    const detail = (await call('GET', `/v1/runs/${run.body.runId}`)).body
    expect([detail.run.status, detail.run.error]).toEqual(['finished', null])
    const runs = (await call('GET', '/api/projects/current/runs')).body
    expect(runs.map((r: any) => r.kind)).toEqual(['run', 'deploy'])
    expect(existsSync(join(scratch, 'appdata', 'projects', c.projects.current!.key, 'runs.jsonl'))).toBe(true)
    expect(readFileSync(join(projectRoot, '.gitignore'), 'utf8')).toMatch(/\.data\//)
  }, 120000)

  it('continues from a Git clone without transferring a conversation, overwriting changes or calling AI', async () => {
    const original = (await call('GET', `/api/interviews/${ivId}`)).body.interview
    const project = (await call('GET', '/api/projects/current')).body
    expect(project.status.clean).toBe(true)
    expect(await git(projectRoot, 'ls-files', 'clients/demo-shop/demo-orders/.jiffy/rebuild.json')).toBe('clients/demo-shop/demo-orders/.jiffy/rebuild.json')
    const copy = join(scratch, 'teammate')
    await git(projectRoot, 'clone', '--quiet', projectRoot, copy)
    const dir = join(copy, 'clients', 'demo-shop', 'demo-orders')
    expect(existsSync(join(dir, 'components/code/summarise-order/component.ts'))).toBe(true)
    const record = JSON.parse(readFileSync(join(dir, '.jiffy/rebuild.json'), 'utf8'))
    expect(Object.keys(record.handoff).sort()).toEqual(['locked', 'topics'])
    expect(record.handoff.locked).toEqual(['kind'])
    expect(record.handoff.topics.trigger).toBe('known')
    expect(JSON.stringify(record.handoff)).not.toContain('Orders come by email.')
    try {
      expect((await call('POST', '/api/projects/open', { root: copy })).status).toBe(200)
      expect((await call('GET', '/api/interviews')).body).toEqual([])
      expect((await call('GET', '/api/ai/phase-usage/demo-orders')).body).toEqual([])
      const path = '/api/clients/demo-orders/continue'
      expect((await call('POST', path, { projectKey: project.project.key })).status).toBe(409)
      const result = await call('POST', path)
      expect(result.status).toBe(201)
      const url = `/api/interviews/${result.body.id}`
      const restored = (await call('GET', url)).body
      expect(restored.interview).toMatchObject({ tenant: 'demo-shop', client: 'demo-orders', messages: [], questions: [], turn: 0 })
      expect(restored.interview.spec).toEqual(original.spec)
      expect(restored.interview.provider).toBeUndefined()
      expect(restored.interview.session).toBeUndefined()
      expect(restored.locked).toEqual(expect.arrayContaining(['kind', 'summary']))
      expect(await git(copy, 'status', '--porcelain')).toBe('')
      const yaml = join(dir, 'workflow.yaml')
      const edited = readFileSync(yaml, 'utf8') + '\n# Changed on another branch\n'
      writeFileSync(yaml, edited)
      expect((await call('POST', url + '/generate')).status).toBe(409)
      const refused = await call('POST', path)
      expect(refused.status).toBe(409)
      expect(JSON.stringify(refused.body)).toContain('This workflow was edited after it was generated')
      expect(readFileSync(yaml, 'utf8')).toBe(edited)
    } finally {
      await call('POST', '/api/projects/open', { root: projectRoot })
    }
    expect((await call('GET', '/api/interviews')).body.map((s: any) => s.id)).toEqual([ivId])
  }, 120000)

  it('opens the selected project in Explorer, Claude Code and Codex, ignoring supplied paths', async () => {
    expect((await call('POST', '/api/projects/current/open-folder')).status).toBe(200)
    expect((await call('POST', '/api/projects/current/open-claude')).status).toBe(200)
    expect((await call('POST', '/api/projects/current/open-codex', { root: scratch })).status).toBe(200)
    expect(launched).toEqual([`folder:${projectRoot}`, `claude:${projectRoot}`, `codex:${projectRoot}`])
  })

  it('does not unload shipped components and unloads the closed project components', async () => {
    expect(c.p.registry.scoped('demo-shop').has('code/summarise-order')).toBe(true)
    await call('POST', '/api/projects/close')
    expect(c.p.registry.scoped('demo-shop').has('code/summarise-order')).toBe(false)
    expect(c.p.registry.scoped('demo-shop').has('agents/read-order')).toBe(true)
    await call('POST', '/api/projects/open', { root: projectRoot })
    expect(c.p.registry.scoped('demo-shop').has('code/summarise-order')).toBe(true)
  })
})

describe('GitHub is opt in', () => {
  let withGh: NodeJS.ProcessEnv
  let log: string
  beforeAll(() => {
    const bin = join(scratch, 'ghbin')
    log = join(scratch, 'gh.log')
    writeStandInGh(bin, log, { account: 'test-owner', url: 'https://github.com/test-owner/acme-orders', afterRepo: 'git remote add origin https://github.com/test-owner/acme-orders' })
    withGh = { ...env, PATH: prependPath(bin, env.PATH) }
  })

  it('without gh it says what to install and creates nothing', async () => {
    const r = await call('POST', '/api/projects/current/github/plan', {})
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/not installed/)
  })

  it('needs the confirmed plan, refuses a changed account, and never pushes by itself', async () => {
    ;(c.projects as any).o.gitEnv = withGh
    const plan = (await call('POST', '/api/projects/current/github/plan', {})).body
    expect(plan).toEqual({ account: 'test-owner', name: 'acme-orders', visibility: 'private', full: 'test-owner/acme-orders' })
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toMatch(/repo create/)
    expect((await call('POST', '/api/projects/current/github', { name: plan.name, visibility: 'private', account: plan.account })).status).toBe(400) // no confirmed flag
    expect((await call('POST', '/api/projects/current/github', { name: plan.name, visibility: 'private', account: 'someone-else', confirmed: true })).status).toBe(409)
    expect(readFileSync(log, 'utf8')).not.toMatch(/repo create/)
    const made = await call('POST', '/api/projects/current/github', { ...plan, confirmed: true })
    expect(made.status).toBe(201)
    expect(readFileSync(log, 'utf8')).toMatch(/repo create test-owner\/acme-orders --private --source \. --remote origin --push/)
    expect((await call('POST', '/api/projects/current/github', { ...plan, confirmed: true })).status).toBe(409) // already has a remote
  })
})

describe('data tables belong to the project, not to the path it sits at', () => {
  const YAML = 'tables:\n  orders:\n    columns: { order_no: text }\n    key: [order_no]\n'
  const newProject = async (name: string) => {
    const root: string = (await call('POST', '/api/projects', { name, identity: OWNER })).body.project.root
    mkdirSync(join(root, 'clients', 'demo-shop', 'shop'), { recursive: true })
    return root
  }
  const save = async (content: string) => (await call('PUT', '/api/clients/shop/tables', { content })).body
  const apply = (hash: string) => call('POST', '/api/clients/shop/tables/apply', { hash })

  it('keeps them when the folder is moved, and still walls off another project', async () => {
    const made = await newProject('Movable')
    expect((await apply((await save(YAML)).plan.hash)).status).toBe(200)

    await call('POST', '/api/projects/close')
    const moved = join(scratch, 'elsewhere', 'renamed-project')
    mkdirSync(dirname(moved), { recursive: true })
    renameSync(made, moved)
    expect((await call('POST', '/api/projects/open', { root: moved })).status).toBe(200)

    const view = (await call('GET', '/api/clients/shop/tables')).body
    expect(view.tables.map((t: any) => t.name)).toEqual(['orders'])
    expect(view.history).toHaveLength(1)
    expect(view.plan).toMatchObject({ refused: [], statements: [] })
    const wider = await save(YAML.replace('order_no: text', 'order_no: text, note: text'))
    expect(wider.plan.refused).toEqual([])
    expect((await apply(wider.plan.hash)).status).toBe(200)

    // the same workspace and folder name in another project does not take the table over
    await newProject('Another')
    expect((await save(YAML)).plan.refused).toEqual([expect.stringMatching(/table "orders" belongs to /)])
    await call('POST', '/api/projects/close')
  }, 60000)
})

describe('a project to start with', () => {
  it('makes "My workspace" once, comes back to the last one used, and makes nothing while git has no name', async () => {
    const { ProjectManager } = await import('../src/projects.ts')
    const { ProjectRegistry } = await import('@ap/builder')
    const { ComponentRegistry } = await import('@ap/core')
    const place = join(scratch, 'first')
    const start = async (data: string, gitEnv: NodeJS.ProcessEnv) => {
      const m = new ProjectManager({ enabled: true, fixedClientsDir: '', dataDir: join(scratch, data), registry: new ProjectRegistry(join(scratch, data, 'projects.json')), sdk: c.projects.sdk, components: new ComponentRegistry(), gitEnv })
      await m.restore()
      await m.openAny(place)
      return m
    }
    expect((await start('first-a', env)).current).toBeUndefined()
    expect(existsSync(place)).toBe(false)

    const cfg = join(scratch, 'gitconfig-named')
    writeFileSync(cfg, `[user]\n\tname = ${OWNER.name}\n\temail = ${OWNER.email}\n`)
    const named = { ...env, GIT_CONFIG_GLOBAL: cfg }
    const m = await start('first-a', named)
    expect([m.current?.name, m.current?.root]).toEqual(['My workspace', join(place, 'my-workspace')])
    expect((await git(m.current!.root, 'log', '--format=%an')).split('\n')).toEqual([OWNER.name])

    const mine = await m.create({ name: 'Mine', location: place })
    m.close()
    expect((await start('first-a', named)).current?.root).toBe(mine.root)
    // new app data beside an old project folder: it is opened, never written over
    expect((await start('first-b', named)).current?.root).toBe(join(place, 'my-workspace'))
  }, 60000)
})
