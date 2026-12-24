import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { preflight } from '../src/isolation/preflight.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const read = (p: string) => readFileSync(join(root, p), 'utf8')

/** A server started with `options`, whose child asks it to open the inspector. Prints the inspector's address. */
function inspectorAfterAsk(options: string): string {
  const child = 'try { process._debugProcess(process.ppid) } catch {}'
  const server = `require('child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(child)}]); setTimeout(() => { process.stdout.write(String(require('inspector').url())); process.exit(0) }, 1500)`
  const env = { ...process.env, NODE_OPTIONS: options }
  return execFileSync(process.execPath, ['-e', server], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

describe('the server is started so another process cannot open its inspector', () => {
  it('pnpm scripts and the server image start node that way', () => {
    const fromNpmrc = /^node-options=(.*)$/m.exec(read('.npmrc'))?.[1] ?? ''
    const fromImage = /NODE_OPTIONS=(\S+)/.exec(read('deploy/Dockerfile'))?.[1] ?? ''
    expect(inspectorAfterAsk(fromNpmrc)).toBe('undefined')
    expect(inspectorAfterAsk(fromImage)).toBe('undefined')
  })

  it('isolation refuses a server without the flag, and does not hand the option to the programs it starts', () => {
    expect(preflight({ execArgv: [], env: {} })).toMatch(/--disable-sigusr1/)
    const env = { NODE_OPTIONS: '--no-warnings --disable-sigusr1' }
    expect(preflight({ execArgv: [], env })).toBeUndefined()
    expect(env.NODE_OPTIONS).toBe('--no-warnings')
    const only = { NODE_OPTIONS: '--disable-sigusr1' }
    expect(preflight({ execArgv: [], env: only })).toBeUndefined()
    expect('NODE_OPTIONS' in only).toBe(false)
    expect(preflight({ execArgv: ['--disable-sigusr1'], env: {} })).toBeUndefined()
  })
})
