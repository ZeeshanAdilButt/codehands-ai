import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { workerHealth } from '../apps/cli/src/health.ts'

const root = fileURLToPath(new URL('..', import.meta.url))

describe('worker health', () => {
  it('a worker in the middle of a long job is healthy; a loop that stopped turning is not', async () => {
    let now = 1_000_000
    const h = workerHealth(() => now)
    let finish!: () => void
    const job = h.tick(() => new Promise<boolean>((done) => (finish = () => done(true))))
    now += 10 * 60_000
    expect(h.alive()).toBe(true)
    // so that a job that hangs can be seen from outside
    expect(h.currentJobSeconds()).toBe(600)
    finish()
    expect(await job).toBe(true)
    expect(h.currentJobSeconds()).toBeNull()
    expect(h.alive()).toBe(true)
    now += 61_000
    expect(h.alive()).toBe(false)
  })
})

describe('an error nobody handled', () => {
  const run = (crash: string) => {
    const script = `import { createLogger, exitOnCrash } from './packages/adapters/src/log.ts'
      exitOnCrash(createLogger(), async () => { process.stdout.write('closed') }, { closeWithinMs: 2000 })
      ${crash}
      setInterval(() => {}, 1000)`
    return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', timeout: 60_000 })
  }

  it.each([
    ['unhandled rejection', `void Promise.reject(new Error('lost it, password=hunter2'))`],
    ['uncaught error', `setTimeout(() => { throw new Error('lost it, password=hunter2') }, 10)`],
  ])('%s: one masked log line, a clean close, then a failing exit', (event, crash) => {
    const r = run(crash)
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('closed')
    const lines = r.stderr.trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'error', event })
    expect(r.stderr).not.toContain('hunter2')
  })

  it('a close that hangs does not keep the process alive', () => {
    const script = `import { createLogger, exitOnCrash } from './packages/adapters/src/log.ts'
      exitOnCrash(createLogger(), () => new Promise(() => {}), { closeWithinMs: 200 })
      void Promise.reject(new Error('lost'))`
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', timeout: 60_000 })
    expect(r.status).toBe(1)
  })
})
