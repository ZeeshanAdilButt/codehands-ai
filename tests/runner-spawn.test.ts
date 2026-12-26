import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { killTree, runCapture, startProcess } from '../packages/adapters/src/runner/spawn.ts'

// A program that starts another and keeps it holding the output, as `sh -c "pnpm test"` does with the test run it starts.
const unix = process.platform !== 'win32'
let dir: string
let script: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'spawn-test-'))
  script = join(dir, 'leaky.mjs')
  writeFileSync(
    script,
    `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' })
writeFileSync(process.argv[2], String(g.pid))
setTimeout(() => {}, 60000)
`,
  )
})
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const until = async (f: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end && !f(); ) await new Promise((r) => setTimeout(r, 50))
  return f()
}
const pidOf = async (file: string) => {
  await until(() => existsSync(file))
  return Number(readFileSync(file, 'utf8'))
}

describe.skipIf(!unix)('stopping a program with everything it started', () => {
  it('a test command that is stopped by its time limit ends, and what it started ends with it', async () => {
    const pidFile = join(dir, 'a.pid')
    const t0 = Date.now()
    const r = await runCapture(`"${process.execPath}" "${script}" "${pidFile}"`, [], { cwd: dir, shell: true, tree: true, timeoutMs: 700 })
    expect(r.timedOut).toBe(true)
    // by the group being stopped, not by the caller giving up after the grace time
    expect(Date.now() - t0).toBeLessThan(4000)
    const grandchild = await pidOf(pidFile)
    expect(await until(() => !alive(grandchild))).toBe(true)
  }, 15_000)

  it('an agent that is stopped leaves nothing running that it started', async () => {
    const pidFile = join(dir, 'b.pid')
    const child = startProcess({ command: process.execPath }, [script, pidFile], { cwd: dir, env: process.env as Record<string, string> })
    const closed = new Promise((res) => child.on('close', res))
    const grandchild = await pidOf(pidFile)
    expect(alive(grandchild)).toBe(true)
    killTree(child)
    await closed
    expect(await until(() => !alive(grandchild))).toBe(true)
  }, 15_000)

  it('a command that ends by itself is not stopped, and its output is kept', async () => {
    const r = await runCapture('echo hello', [], { cwd: dir, shell: true, tree: true, timeoutMs: 5000 })
    expect(r).toMatchObject({ code: 0, timedOut: false })
    expect(r.stdout.trim()).toBe('hello')
  })
})
