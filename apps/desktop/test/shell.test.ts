import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPlatform } from '@ap/control-api'
import { DatabaseSetting, DatabaseStartError, openOnChosenDatabase } from '@ap/console'
import { ServerProcess, lockFolder, loginItemOn, rotate, setLoginItem, storeDataDir, useBuiltInDatabase, type LoginApp, type ServerOptions } from '../src/shell-lib.ts'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'jiffy-shell-'))
})
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  } catch {
    /* in the temp area */
  }
})

/** A stand-in server: prints what `body` says, and leaves when told to stop. */
const fakeServer = (name: string, body: string, o: Partial<ServerOptions> = {}) => {
  const script = join(dir, `${name}.mjs`)
  writeFileSync(script, `const say = (t) => process.stdout.write(t + '\\n')
const ready = () => say('JIFFY_READY {"port":1234}')
process.stdin.on('data', (d) => { const t = String(d); if (t.includes('stop')) process.exit(0); if (t.includes('busy?')) say('JIFFY_BUSY 2') })
process.stdin.on('end', () => process.exit(0))
${body}
`)
  return new ServerProcess({ execPath: process.execPath, script, env: {}, ...o })
}

describe('one server per data folder', () => {
  it('is held by a lock the system lets go of, not by a remembered process id', async () => {
    const data = join(dir, 'locked')
    const release = await lockFolder(data)
    expect(release).toBeTypeOf('function')
    expect(await lockFolder(data)).toBeUndefined()
    expect(await lockFolder(join(dir, 'another'))).toBeTypeOf('function')
    release!()
    await new Promise((r) => setTimeout(r, 100))
    expect(await lockFolder(data)).toBeTypeOf('function')
  })

  it('starts although server.pid names a running process that is not a server', async () => {
    const data = join(dir, 'stale')
    mkdirSync(data, { recursive: true })
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    writeFileSync(join(data, 'server.pid'), String(other.pid))
    // a saved database nothing listens on ends the start early, after the lock was taken
    await new DatabaseSetting(data).save('postgres://jiffy:hunter2@127.0.0.1:1/jiffy')
    const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
    const s = new ServerProcess({
      execPath: process.execPath, execArgs: ['--import', 'tsx'], script: join(root, 'apps', 'desktop', 'src', 'server-main.ts'), cwd: root,
      env: { ...process.env, DATABASE_URL: '', JIFFY_VAULT_KEY: '', JIFFY_DATA_DIR: data, JIFFY_PORT: '8947', JIFFY_DESKTOP_SECRET: 'x'.repeat(32), JIFFY_STATIC_DIR: join(dir, 'web') },
    })
    try {
      await expect(s.start()).rejects.toThrow(/could not be used/)
      expect(s.exitCode).toBe(5)
      // the reason alone, without the lines the server logged before it
      expect(s.lastError).toMatch(/^The server stopped while starting \(exit code 5\)\. The saved database [^|]+$/)
    } finally {
      other.kill()
    }
  }, 120_000)
})

describe('waiting for a slow start', () => {
  it('waits as long as the server keeps saying which step it is on', async () => {
    const s = fakeServer('slow', `let n = 0; const t = setInterval(() => { if (++n < 8) say('JIFFY_STEP step ' + n); else { clearInterval(t); ready() } }, 800)`, { readyTimeoutMs: 4000 })
    const steps: string[] = []
    s.on('step', (t: string) => steps.push(t))
    expect(await s.start()).toBe(1234)
    expect(steps[0]).toBe('step 1')
    expect(steps).toHaveLength(7)
    expect(await s.stop()).toBe(0)
  })

  it('still gives up on a silent start, and on one that never ends', async () => {
    await expect(fakeServer('silent', 'setInterval(() => {}, 1000)', { readyTimeoutMs: 300 }).start()).rejects.toThrow(/did not start in time/)
    await expect(fakeServer('endless', `setInterval(() => say('JIFFY_STEP again'), 100)`, { readyTimeoutMs: 2000, readyCapMs: 3000 }).start()).rejects.toThrow(/did not start in time/)
  })

  it('says how much work is running', async () => {
    const s = fakeServer('busy', 'ready()')
    await s.start()
    expect(await s.busy()).toBe(2)
    await s.stop()
    expect(await s.busy()).toBe(0)
  })
})

describe('the logs', () => {
  it('a log that cannot be written does not stop the server, and it is said', async () => {
    const logFile = join(dir, 'blocked', 'server.log')
    mkdirSync(logFile, { recursive: true })
    const s = fakeServer('nolog', `say('hello'); ready()`, { logFile })
    const warnings: string[] = []
    s.on('warning', (w: string) => warnings.push(w))
    expect(await s.start()).toBe(1234)
    await s.stop()
    expect(warnings.join()).toMatch(/log .* could not be written/)
  })

  it('a log over the limit is set aside at start', async () => {
    const logFile = join(dir, 'big.log')
    writeFileSync(logFile, 'x'.repeat(11_000_000))
    const s = fakeServer('rotate', 'ready()', { logFile })
    await s.start()
    await s.stop()
    expect(statSync(logFile + '.1').size).toBe(11_000_000)
    expect(statSync(logFile).size).toBeLessThan(1000)
    rotate(logFile) // small: left alone
    expect(existsSync(logFile)).toBe(true)
  })
})

/** Electron's documented behaviour on Windows: one Run value per name, found again only with the same arguments. */
const stubApp = (userModelId = 'Code Hands AI') => {
  const run = new Map<string, string>()
  const app: LoginApp = {
    getLoginItemSettings: (o) => ({
      openAtLogin: run.get(userModelId) === ['app.exe', ...(o?.args ?? [])].join(' '),
      launchItems: [...run.keys()].map((name) => ({ name })),
    }),
    setLoginItemSettings: (s) => {
      const name = s.name ?? userModelId
      if (s.openAtLogin) run.set(name, ['app.exe', ...(s.args ?? [])].join(' '))
      else run.delete(name)
    },
  }
  return { app, run }
}

describe('Start with Windows', () => {
  it('shows as on after it was turned on, and can be turned off', () => {
    const { app, run } = stubApp()
    expect(loginItemOn(app)).toBe(false)
    setLoginItem(app, true)
    expect([...run]).toEqual([['Code Hands AI', 'app.exe --hidden']])
    expect(loginItemOn(app)).toBe(true)
    setLoginItem(app, false)
    expect(run.size).toBe(0)
    expect(loginItemOn(app)).toBe(false)
  })

  it('sees and removes the entry an older version made under another name', () => {
    const { app, run } = stubApp()
    run.set('electron.app.Code Hands AI', 'app.exe --hidden')
    expect(loginItemOn(app)).toBe(true)
    setLoginItem(app, false)
    expect(run.size).toBe(0)
  })
})

describe('the Microsoft Store version', () => {
  const local = join('C:', 'Users', 'a', 'AppData', 'Local')
  it('keeps its data in the package folder', () => {
    const exe = 'C:\\Program Files\\WindowsApps\\12345Someone.CodeHandsAI_1.1.0.0_x64__8wekyb3d8bbwe\\app\\Code Hands AI.exe'
    expect(storeDataDir(exe, local)).toBe(join(local, 'Packages', '12345Someone.CodeHandsAI_8wekyb3d8bbwe', 'LocalState'))
  })
  it('an unpacked folder is not a package', () => {
    expect(storeDataDir('C:\\Apps\\Code Hands AI-win32-x64\\Code Hands AI.exe', local)).toBeUndefined()
  })
})

describe('a database that cannot be reached', () => {
  it('DATABASE_URL: one plain sentence without the password', async () => {
    const opened = openOnChosenDatabase({ dataDir: join(dir, 'env-db'), env: { DATABASE_URL: 'postgres://u:hunter2@127.0.0.1:1/x' } }, (db) => createPlatform({ ...db, env: {} }))
    await expect(opened).rejects.toBeInstanceOf(DatabaseStartError)
    await opened.catch((e: Error) => {
      expect(e.message).toContain('DATABASE_URL')
      expect(e.message).toContain('postgres://u:****@127.0.0.1:1/x')
      expect(e.message).toMatch(/ECONNREFUSED|refused/)
      expect(e.message).not.toContain('hunter2')
      expect(e.message).not.toContain('\n')
    })
  })

  it('switching to the built-in one sets the saved choice aside and drops DATABASE_URL', async () => {
    const data = join(dir, 'switch')
    await new DatabaseSetting(data).save('postgres://jiffy@127.0.0.1:1/jiffy')
    const env: NodeJS.ProcessEnv = { DATABASE_URL: 'postgres://jiffy@127.0.0.1:1/jiffy' }
    useBuiltInDatabase(data, env)
    expect(env.DATABASE_URL).toBeUndefined()
    expect(await new DatabaseSetting(data).saved()).toBeUndefined()
    expect(readFileSync(join(data, 'database.enc.json.set-aside'), 'utf8')).not.toContain('postgres')
  })
})
