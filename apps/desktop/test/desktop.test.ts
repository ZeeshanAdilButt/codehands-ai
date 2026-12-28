import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findExecutable } from '@ap/ai-providers'
import { DatabaseSetting } from '@ap/console'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { SettingsFile, ServerProcess, findFreePort, healthy, mintSession } from '../src/shell-lib.ts'
import { BLUEPRINT_REPLY, runFlow, runTestRunFlow, type Call } from './e2e-flow.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const fakes = join(fileURLToPath(new URL('.', import.meta.url)), 'fakes')
let scratch: string

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'jiffy-desktop-'))
})
afterAll(() => {
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  } catch {
    /* a log file may still be closing on Windows; the folder is in the temp area */
  }
})

describe('shell helpers', () => {
  it('finds a free port, skipping one that is taken', async () => {
    const taken = await new Promise<{ port: number; close: () => void }>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => resolve({ port: (s.address() as { port: number }).port, close: () => s.close() }))
    })
    const p = await findFreePort([taken.port])
    expect(p).not.toBe(taken.port)
    expect(p).toBeGreaterThan(1023)
    taken.close()
  })

  it('keeps the shell settings, start on login off by default', () => {
    const s = new SettingsFile(join(scratch, 'shell', 'settings.json'))
    expect(s.get()).toEqual({ startOnLogin: false })
    s.set({ lastPort: 8855 })
    expect(s.get()).toEqual({ startOnLogin: false, lastPort: 8855 })
    s.set({ startOnLogin: true })
    expect(new SettingsFile(join(scratch, 'shell', 'settings.json')).get()).toEqual({ startOnLogin: true, lastPort: 8855 })
    writeFileSync(join(scratch, 'shell', 'broken.json'), '{nope')
    expect(new SettingsFile(join(scratch, 'shell', 'broken.json')).get()).toEqual({ startOnLogin: false })
  })
})

describe('the console server as the desktop app runs it', () => {
  const secret = 'test-secret-'.padEnd(48, 'x')
  const identity = { name: 'Test Owner', email: 'owner@example.com' }
  let env: NodeJS.ProcessEnv
  let data: string
  let location: string
  let port: number

  const server = () =>
    new ServerProcess({
      execPath: process.execPath,
      execArgs: ['--import', 'tsx'],
      script: join(repoRoot, 'apps', 'desktop', 'src', 'server-main.ts'),
      cwd: repoRoot,
      env: { ...env, JIFFY_PORT: String(port) },
      logFile: join(scratch, 'server.log'),
      readyTimeoutMs: 120_000,
    })

  beforeAll(async () => {
    data = join(scratch, 'data')
    location = join(scratch, 'projects')
    const web = join(scratch, 'web')
    mkdirSync(web, { recursive: true })
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>Code Hands AI test</title>')
    const script = join(scratch, 'script.json')
    writeFileSync(script, JSON.stringify(SCRIPT_REPLIES))
    const component = join(scratch, 'component.ts')
    writeFileSync(component, COMPONENT_TS)
    const cfg = join(scratch, 'gitconfig')
    writeFileSync(cfg, '')
    const sys = process.env.SystemRoot ?? 'C:\\Windows'
    // the fake claude, git, node, and the system folder (cmd on Windows; sh, dirname and sed for the tsc shim elsewhere)
    const system = process.platform === 'win32' ? [join(sys, 'System32')] : ['/usr/bin', '/bin']
    const path = [fakes, dirname(findExecutable('git')!), dirname(process.execPath), ...system].join(delimiter)
    env = {
      PATH: path, Path: path, PATHEXT: process.env.PATHEXT, SystemRoot: sys, ComSpec: process.env.ComSpec, TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR,
      GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: scratch, USERPROFILE: scratch,
      JIFFY_DATA_DIR: data, JIFFY_DESKTOP_SECRET: secret, JIFFY_REPO_ROOT: repoRoot, JIFFY_STATIC_DIR: web, JIFFY_AI_SCRIPT: script, CLAUDE_FAKE_COMPONENT_FILE: component,
    }
    port = await findFreePort([], [8900, 8999])
  })

  it('starts, signs the shell in, does the whole job, refuses a second server, and stops cleanly', async () => {
    const s = server()
    expect(s.state).toBe('stopped')
    expect(await s.start()).toBe(port)
    expect(s.state).toBe('running')
    expect(await healthy(port)).toBe(true)
    // it listens on the loopback address only
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)
    // the packaged window can use the same address; another page cannot call it
    const cross = await fetch(`http://127.0.0.1:${port}/v1/auth/me`, { headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })
    expect(cross.status).toBe(403)
    expect((await fetch(`http://127.0.0.1:${port}/v1/auth/me`)).status).toBe(401)

    const logs: string[] = []
    // the shell shows the launch secret and gets a session; a wrong secret is refused
    const wrong = await fetch(`http://127.0.0.1:${port}/desktop/session`, { method: 'POST', headers: { 'x-jiffy-desktop-secret': 'x'.repeat(40) } })
    expect(wrong.status).toBe(403)
    const { token } = await mintSession(port, secret)
    const call: Call = async (method, path, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'demo-shop', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    }
    const r = await runFlow({ call, location, project: 'Acme Orders', identity, log: (m) => logs.push(m), gitEnv: env })
    expect(r.runStatus).toBe('finished')
    expect(r.root).toBe(join(location, 'acme-orders'))
    expect(r.buildChecks.find((c) => c.name === 'Type check')?.status).toBe('pass')
    expect(r.commitFiles).toEqual(r.accepted)

    // a second server on the same data folder must refuse to start (it would open the same database)
    const second = new ServerProcess({ ...(s as any).o, env: { ...env, JIFFY_PORT: String(await findFreePort([], [9000, 9099])) } })
    await expect(second.start()).rejects.toThrow(/Another Code Hands AI server/)

    // stop: the process exits with 0, the port is free and the lock is gone
    expect(await s.stop()).toBe(0)
    expect(s.state).toBe('stopped')
    expect(await healthy(port)).toBe(false)
    expect(existsSync(join(data, 'server.pid'))).toBe(false)
  }, 240_000)

  it('runs a test of a workflow from an empty data folder: blueprint interview, generated cases and fixtures, a finished run, and Add sample cases on a copy', async () => {
    const data2 = join(scratch, 'data-testrun')
    const script2 = join(scratch, 'script-testrun.json')
    writeFileSync(script2, JSON.stringify([BLUEPRINT_REPLY]))
    const port2 = await findFreePort([], [9100, 9199])
    const s = new ServerProcess({
      execPath: process.execPath,
      execArgs: ['--import', 'tsx'],
      script: join(repoRoot, 'apps', 'desktop', 'src', 'server-main.ts'),
      cwd: repoRoot,
      env: { ...env, JIFFY_DATA_DIR: data2, JIFFY_AI_SCRIPT: script2, JIFFY_PORT: String(port2) },
      logFile: join(scratch, 'server-testrun.log'),
      readyTimeoutMs: 120_000,
    })
    await s.start()
    try {
      const { token } = await mintSession(port2, secret)
      const call: Call = async (method, path, body) => {
        const res = await fetch(`http://127.0.0.1:${port2}${path}`, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'demo-shop', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
        const text = await res.text()
        return { status: res.status, body: text ? JSON.parse(text) : null }
      }
      const r = await runTestRunFlow({ call, location: join(scratch, 'projects-testrun'), project: 'Northwind Check', identity })
      expect(r.casesGenerated).toBe(10)
      expect(r.fixturesGenerated).toBe(9)
      expect(r.firstResult).toMatch(/Finished/)
      expect(r.waitResult).toMatch(/Waiting for a person/)
      expect(r.northwindBefore).toEqual({ samples: 0, canAdd: true })
      expect(r.northwindAdded).toBe(10)
      expect(r.northwindResult).toMatch(/Finished/)
      expect(r.pdfResult).toMatch(/^finished/)
    } finally {
      await s.stop()
    }
  }, 240_000)

  it('stops with a plain reason, and no password, when the saved database cannot be reached', async () => {
    const dir = join(scratch, 'data-saved-database')
    const closed = await findFreePort([], [9200, 9299])
    await new DatabaseSetting(dir).save(`postgres://jiffy:hunter2-secret@127.0.0.1:${closed}/jiffy`)
    const logFile = join(scratch, 'server-saved-database.log')
    const s = new ServerProcess({
      execPath: process.execPath,
      execArgs: ['--import', 'tsx'],
      script: join(repoRoot, 'apps', 'desktop', 'src', 'server-main.ts'),
      cwd: repoRoot,
      env: { ...env, DATABASE_URL: '', JIFFY_VAULT_KEY: '', JIFFY_DATA_DIR: dir, JIFFY_PORT: String(await findFreePort([], [9300, 9399])) },
      logFile,
      readyTimeoutMs: 120_000,
    })
    await expect(s.start()).rejects.toThrow(new RegExp(`saved database postgres://jiffy:\\*\\*\\*\\*@127\\.0\\.0\\.1:${closed}/jiffy could not be used`))
    expect(s.lastError).toContain('database.enc.json')
    expect(s.lastError).not.toContain('hunter2')
    await new Promise((done) => setTimeout(done, 200))
    expect(readFileSync(logFile, 'utf8')).not.toContain('hunter2')
    expect(existsSync(join(dir, 'server.pid'))).toBe(false)
  }, 180_000)

  it('starts again on the same data and keeps the owner, the project and what was built', async () => {
    const s = server()
    await s.start()
    const t = (await mintSession(port, secret)).token
    // the server answers the question the quit warning asks (no answer would take the whole wait)
    const asked = Date.now()
    expect(await s.busy(60_000)).toBe(0)
    expect(Date.now() - asked).toBeLessThan(50_000)
    const call = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${t}`, 'x-tenant-id': 'demo-shop' } })).json() as Promise<any>
    const projects = await call('/api/projects')
    expect(projects.current.name).toBe('Acme Orders') // the last open project comes back
    expect(projects.recent.map((p: any) => p.name)).toEqual(['Acme Orders'])
    const clients = await call('/api/clients')
    expect(clients.map((c: any) => c.name)).toEqual(['demo-orders'])
    expect(clients[0].ok).toBe(true) // the accepted component loaded again with the project
    const runs = await call('/api/projects/current/runs')
    expect(runs.map((r: any) => r.kind)).toEqual(['run', 'deploy'])
    expect(await s.stop()).toBe(0)
  }, 180_000)
})
