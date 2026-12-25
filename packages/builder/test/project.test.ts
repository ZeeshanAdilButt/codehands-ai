import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findExecutable, runProcess, ScriptedProvider } from '@ap/ai-providers'
import { createRegistry } from '@ap/components'
import {
  GITIGNORE, GitError, ProjectRegistry, catalogOf, cleanMessage, claudeMdText, createGithubRepo, createProject, generateClientFiles, gitCommit, gitIdentity, gitLog, gitPush, gitStatus,
  newInterview, openProject, planGithubRepo, projectKey, projectSlug, readProject, readmeText, safeRelative, sdkIsCurrent, takeTurn, validIdentity, writeClientFiles, type SdkSources,
} from '../src/index.ts'
import { COMPONENT_TS, SCRIPT_REPLIES } from './fixture.ts'
import { prependPath, writeStandInGh } from './standins.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')
const golden = join(here, 'golden', 'project')
const sdk: SdkSources = { root: repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod') }
let scratch: string
let cfg: string
/** A clean environment: no machine-wide git identity, so the tests do not depend on whoever runs them. */
let env: NodeJS.ProcessEnv
const OWNER = { name: 'Test Owner', email: 'owner@example.com' }

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'jiffy-proj-'))
  cfg = join(scratch, 'gitconfig')
  writeFileSync(cfg, '')
  env = { PATH: process.env.PATH, Path: process.env.Path, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: scratch, USERPROFILE: scratch }
})
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const git = async (root: string, ...args: string[]) => (await runProcess(findExecutable('git', env)!, args, { cwd: root, env })).stdout.trim()
const files = (dir: string, base = dir, out: string[] = []): string[] => {
  for (const n of readdirSync(dir)) {
    if (n === '.git' || n === 'node_modules') continue
    const p = join(dir, n)
    if (statSync(p).isDirectory()) files(p, base, out)
    else out.push(relative(base, p).replace(/\\/g, '/'))
  }
  return out.sort()
}

describe('project scaffold', () => {
  it('has a slug that is safe for a folder name', () => {
    expect(projectSlug('Acme Orders / 2026!')).toBe('acme-orders-2026')
    expect(projectSlug('  Café Ünï  ')).toBe('cafe-uni')
    expect(projectSlug('../../etc')).toBe('etc')
    expect(projectSlug('???')).toBe('')
  })

  it('keeps documents and secrets out of git, and the samples of the tests in', async () => {
    const { root } = await createProject({ location: join(scratch, 'projects'), name: 'Documents', identity: OWNER, sdk, env })
    for (const f of ['invoice.pdf', 'clients/ws/orders/out/report.xlsx', 'clients/ws/orders/fixtures/order.pdf', 'clients/ws/orders/fixtures/.env', 'clients/ws/orders/fixtures/mail.key']) {
      mkdirSync(dirname(join(root, f)), { recursive: true })
      writeFileSync(join(root, f), 'x')
    }
    expect((await git(root, 'status', '--porcelain', '--untracked-files=all')).split('\n')).toEqual(['?? clients/ws/orders/fixtures/order.pdf'])
  })

  it('writes the scaffold, matches the golden files, and makes a first commit under the owner identity', async () => {
    const made = await createProject({ location: join(scratch, 'projects'), name: 'Acme Orders', blueprint: 'order-intake', identity: OWNER, sdk, env, now: new Date('2026-01-01T00:00:00Z') })
    expect(made.root).toBe(join(scratch, 'projects', 'acme-orders'))
    // every file except the vendored SDK (that has its own test) is compared with the golden copy
    const mine = files(made.root).filter((f) => !f.startsWith('.jiffy/sdk/'))
    expect(mine).toEqual(['.gitignore', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'clients/.gitkeep', 'jiffy.project.json', 'tsconfig.json'])
    for (const f of mine) {
      const g = join(golden, f)
      if (process.env.UPDATE_GOLDEN) {
        mkdirSync(dirname(g), { recursive: true })
        writeFileSync(g, readFileSync(join(made.root, f)))
      }
      expect(readFileSync(join(made.root, f), 'utf8'), f).toBe(readFileSync(g, 'utf8'))
    }
    expect(readProject(made.root)).toMatchObject({ name: 'Acme Orders', blueprint: 'order-intake', layout: 1 })

    // git: branch main, one commit, the owner's identity, no trailer, nothing left over
    expect(await git(made.root, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect((await git(made.root, 'rev-list', '--count', 'HEAD'))).toBe('1')
    const log = await git(made.root, 'log', '-1', '--pretty=%an|%ae|%cn|%ce')
    expect(log).toBe('Test Owner|owner@example.com|Test Owner|owner@example.com')
    const body = await git(made.root, 'log', '-1', '--pretty=%B')
    expect(body).toBe('Start the Acme Orders project')
    expect(body).not.toMatch(/co-authored|claude|anthropic|generated with/i)
    const st = await gitStatus(made.root, { env })
    expect(st).toMatchObject({ isRepo: true, branch: 'main', hasCommits: true, clean: true, remote: null })
    // the vendored SDK's sources are committed, its node_modules is not
    const tracked = (await git(made.root, 'ls-files')).split('\n')
    expect(tracked).toContain('.jiffy/sdk/core/component.ts')
    expect(tracked.some((f) => f.includes('node_modules'))).toBe(false)
  })

  it('refuses a folder that is not empty, and asks for an identity when git has none', async () => {
    mkdirSync(join(scratch, 'projects', 'taken'), { recursive: true })
    writeFileSync(join(scratch, 'projects', 'taken', 'x.txt'), 'hi')
    await expect(createProject({ location: join(scratch, 'projects'), name: 'Taken', identity: OWNER, sdk, env })).rejects.toThrow(/not empty/)
    await expect(createProject({ location: join(scratch, 'projects'), name: 'No Identity', sdk, env })).rejects.toThrow(/who you are/)
    await expect(createProject({ location: join(scratch, 'projects'), name: 'Bad Email', identity: { name: 'A', email: 'nope' }, sdk, env })).rejects.toThrow(/who you are/)
    expect(existsSync(join(scratch, 'projects', 'no-identity'))).toBe(false)
  })

  it('reads the identity from git config when it is set', async () => {
    writeFileSync(cfg, '[user]\n\tname = From Config\n\temail = config@example.com\n')
    try {
      expect(await gitIdentity(undefined, { env })).toEqual({ name: 'From Config', email: 'config@example.com' })
      const made = await createProject({ location: join(scratch, 'projects'), name: 'From Config Project', sdk, env })
      expect(await git(made.root, 'log', '-1', '--pretty=%an|%ae')).toBe('From Config|config@example.com')
    } finally {
      writeFileSync(cfg, '')
    }
  })

  it('keeps secrets, vault and local data out of git', () => {
    for (const p of ['.data/', 'vault.enc.json', 'vault.key', '.env', 'secrets/', '.jiffy/sdk/node_modules/']) expect(GITIGNORE).toContain(p)
    expect(readmeText('X')).not.toMatch(/claude|anthropic|codex|openai/i)
    expect(claudeMdText('X')).toMatch(/clients\/<workspace>/)
  })

  it('opens an existing project, refreshes an old SDK, and refuses a plain folder', async () => {
    const root = join(scratch, 'projects', 'acme-orders')
    rmSync(join(root, '.jiffy', 'sdk', 'node_modules'), { recursive: true, force: true })
    expect(sdkIsCurrent(root)).toBe(false)
    const o = await openProject(root, { sdk })
    expect(o.sdkRefreshed).toBe(true)
    expect(sdkIsCurrent(root)).toBe(true)
    expect((await openProject(root, { sdk })).sdkRefreshed).toBe(false)
    mkdirSync(join(scratch, 'plain'))
    await expect(openProject(join(scratch, 'plain'), { sdk })).rejects.toThrow(/not a Code Hands AI project/)
  })

  it('remembers recent projects and gives each folder one key', () => {
    const reg = new ProjectRegistry(join(scratch, 'data', 'projects.json'))
    const a = join(scratch, 'projects', 'acme-orders')
    reg.remember(a, 'Acme Orders', new Date('2026-01-01'))
    reg.remember(join(scratch, 'plain'), 'Plain', new Date('2026-01-02'))
    reg.remember(a, 'Acme Orders', new Date('2026-01-03'))
    expect(reg.recent().map((p) => p.name)).toEqual(['Acme Orders', 'Plain'])
    expect(reg.current()).toBe(a)
    reg.forget(a)
    expect(reg.recent().map((p) => p.name)).toEqual(['Plain'])
    expect(projectKey(a)).toMatch(/^acme-orders-[0-9a-f]{8}$/)
    expect(projectKey(a)).not.toBe(projectKey(join(scratch, 'projects', 'other')))
  })

  it('type-checks a generated workflow and its component with only the vendored SDK', async () => {
    const root = join(scratch, 'projects', 'acme-orders')
    const registry = createRegistry()
    const catalog = catalogOf(registry)
    const c = { provider: new ScriptedProvider(SCRIPT_REPLIES), catalog, now: () => new Date('2026-01-01T00:00:00Z') }
    let state = newInterview({ id: 'i1', client: 'Demo Shop' })
    for (const t of ['Orders come by email.', 'ERP, and these rules.', 'Stop and retry.']) state = await takeTurn(state, { text: t }, c)
    writeClientFiles(join(root, 'clients', 'demo'), 'demo-shop', generateClientFiles(state.spec, catalog).files)
    const comp = join(root, 'clients', 'demo', 'demo-shop', 'components', 'code', 'summarise-order')
    writeFileSync(join(comp, 'component.ts'), COMPONENT_TS)
    const tsc = join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
    const r = await runProcess(tsc, ['--noEmit', '-p', 'tsconfig.json', '--pretty', 'false'], { cwd: root, timeoutMs: 120_000 })
    expect(r.stdout + r.stderr).not.toMatch(/error TS/)
    expect(r.code).toBe(0)
    // a wrong component is caught by the same check
    writeFileSync(join(comp, 'component.ts'), COMPONENT_TS.replace('input.order.total', 'input.order.nope'))
    const bad = await runProcess(tsc, ['--noEmit', '-p', 'tsconfig.json', '--pretty', 'false'], { cwd: root, timeoutMs: 120_000 })
    expect(bad.code).not.toBe(0)
    expect(bad.stdout).toMatch(/error TS/)
  })
})

describe('git helpers', () => {
  let root: string
  beforeAll(async () => {
    root = (await createProject({ location: join(scratch, 'g'), name: 'Git Helpers', identity: OWNER, sdk, env })).root
  })

  it('reports a clean repo, then the changed files', async () => {
    expect((await gitStatus(root, { env })).clean).toBe(true)
    mkdirSync(join(root, 'clients', 'a', 'x'), { recursive: true })
    writeFileSync(join(root, 'clients', 'a', 'x', 'one.txt'), '1')
    writeFileSync(join(root, 'clients', 'a', 'x', 'two.txt'), '2')
    writeFileSync(join(root, 'README.md'), readFileSync(join(root, 'README.md'), 'utf8') + 'more\n')
    const st = await gitStatus(root, { env })
    expect(st.clean).toBe(false)
    expect(Object.fromEntries(st.files.map((f) => [f.path, f.state]))).toEqual({ 'README.md': 'modified', 'clients/a/x/one.txt': 'untracked', 'clients/a/x/two.txt': 'untracked' })
  })

  it('commits only the files named, under the owner identity, with the owner message', async () => {
    const r = await gitCommit(root, { files: ['clients/a/x/one.txt'], message: 'Add the first file\n\nBecause it is needed.', identity: OWNER, env })
    expect(r.files).toEqual(['clients/a/x/one.txt'])
    expect(await git(root, 'show', '--name-only', '--pretty=%an|%ae|%s', 'HEAD')).toBe('Test Owner|owner@example.com|Add the first file\n\nclients/a/x/one.txt')
    const st = await gitStatus(root, { env })
    expect(st.files.map((f) => f.path).sort()).toEqual(['README.md', 'clients/a/x/two.txt'])
  })

  it('does not take another staged file along, and strips any AI trailer from the message', async () => {
    await git(root, 'add', 'README.md')
    const msg = 'Add the second file\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>\nGenerated with Claude Code'
    await gitCommit(root, { files: ['clients/a/x/two.txt'], message: msg, identity: OWNER, env })
    expect(await git(root, 'log', '-1', '--pretty=%B')).toBe('Add the second file')
    expect(await git(root, 'show', '--name-only', '--pretty=', 'HEAD')).toBe('clients/a/x/two.txt')
    expect((await gitStatus(root, { env })).files.map((f) => `${f.path}:${f.code}`)).toEqual(['README.md:M '])
    const log = await gitLog(root, 3, { env })
    expect(log[0]).toMatchObject({ subject: 'Add the second file', author: 'Test Owner' })
  })

  it('refuses an empty message, no files, files outside the project and files with no changes', async () => {
    await expect(gitCommit(root, { files: ['README.md'], message: '   ', identity: OWNER, env })).rejects.toThrow(/message/)
    await expect(gitCommit(root, { files: [], message: 'x', identity: OWNER, env })).rejects.toThrow(/at least one file/)
    await expect(gitCommit(root, { files: ['../outside.txt'], message: 'x', identity: OWNER, env })).rejects.toThrow(GitError)
    await expect(gitCommit(root, { files: ['CLAUDE.md'], message: 'x', identity: OWNER, env })).rejects.toThrow(/no changes/)
    expect(() => safeRelative('C:/Windows/x')).toThrow()
    expect(() => safeRelative('.git/config')).toThrow()
    expect(safeRelative('clients\\a\\b.txt')).toBe('clients/a/b.txt')
    expect(cleanMessage('Fix it\r\n\r\nCo-authored-by: Ada <ada@example.com>')).toBe('Fix it\n\nCo-authored-by: Ada <ada@example.com>')
    expect(validIdentity({ name: 'A', email: 'a@b.co' })).toBe(true)
  })

  it('does not push without a remote, and uses gh only after a plan, with a stand-in gh', async () => {
    await expect(gitPush(root, { env })).rejects.toThrow(/no remote/)
    // no gh on the PATH
    await expect(planGithubRepo({ name: 'git-helpers', env: { ...env, PATH: '' } })).rejects.toThrow(/not installed/)
    // a stand-in gh that records what it was asked to do
    const bin = join(scratch, 'bin')
    const log = join(scratch, 'gh.log')
    writeStandInGh(bin, log, { account: 'test-owner', url: 'https://github.com/test-owner/git-helpers' })
    const withGh = { ...env, PATH: prependPath(bin, env.PATH) }
    const plan = await planGithubRepo({ name: 'git-helpers', env: withGh })
    expect(plan).toEqual({ account: 'test-owner', name: 'git-helpers', visibility: 'private', full: 'test-owner/git-helpers' })
    await expect(planGithubRepo({ name: 'bad name!', env: withGh })).rejects.toThrow(/letters, digits/)
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toMatch(/repo create/)
    const made = await createGithubRepo(root, plan, { env: withGh })
    expect(made.url).toBe('https://github.com/test-owner/git-helpers')
    expect(readFileSync(log, 'utf8')).toMatch(/repo create test-owner\/git-helpers --private --source \. --remote origin --push/)
  })
})
