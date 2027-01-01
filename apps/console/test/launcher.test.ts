import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Nothing is started here: the test only looks at what a terminal window would be given. */
const started = vi.hoisted(() => [] as { file: string; args: string[]; env?: Record<string, string> }[])
const cli = vi.hoisted(() => ({ help: '', shellExit: 0 }))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (file: string, a: unknown, b?: { env?: Record<string, string> }) => {
    started.push({ file, args: Array.isArray(a) ? a : [], env: (Array.isArray(a) ? b : (a as typeof b))?.env })
    const output = () => Object.assign(new EventEmitter(), {
      setEncoding() {},
    })
    const child = Object.assign(new EventEmitter(), {
      unref() {},
      kill() {},
      stdout: output(),
      stderr: output(),
      stdin: Object.assign(new EventEmitter(), {
        end() {},
        write() {},
      }),
    })
    setImmediate(() => {
      if (Array.isArray(a) && a[0] === '--help') child.stdout.emit('data', cli.help)
      child.emit('close', file.endsWith('powershell.exe') ? cli.shellExit : 0)
    })
    return child
  },
}))
const { systemLauncher } = await import('../src/launcher.ts')

const bin = mkdtempSync(join(tmpdir(), 'launcher-'))
for (const name of ['claude.cmd', 'codex.cmd']) writeFileSync(join(bin, name), '')
afterAll(() => rmSync(bin, { recursive: true, force: true }))
beforeEach(() => {
  started.length = 0
  cli.help = ''
  cli.shellExit = 0
})

describe.runIf(process.platform === 'win32')('the terminal of a coding assistant', () => {
  // Windows spells some names its own way, and a copy of its environment keeps that spelling
  const env = {
    Path: bin, SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\me', HTTPS_PROXY: 'http://proxy.example:8080',
    CODEX_HOME: 'C:\\codex', CLAUDE_CONFIG_DIR: 'C:\\claude',
    JIFFY_VAULT_KEY: 'x', AP_EXECUTION_KEY: 'x', DATABASE_URL: 'x', CRM_TOKEN: 'x',
  }
  const none = ['JIFFY_VAULT_KEY', 'AP_EXECUTION_KEY', 'DATABASE_URL', 'CRM_TOKEN']

  it('gets the names every program needs and its own settings, and none of the server', async () => {
    systemLauncher.openClaude('C:\\work', env)
    await systemLauncher.openCodex('C:\\work', { ...env, SystemRoot: undefined, SYSTEMROOT: 'C:\\Windows' })
    expect(started).toHaveLength(2)
    const [claude, codex] = started.map((s) => s.env!)
    expect(claude).toMatchObject({ Path: bin, HTTPS_PROXY: env.HTTPS_PROXY, CLAUDE_CONFIG_DIR: 'C:\\claude' })
    expect(codex).toMatchObject({ Path: bin, HTTPS_PROXY: env.HTTPS_PROXY, CODEX_HOME: 'C:\\codex', CODEHANDS_PROJECT: 'C:\\work' })
    for (const given of [claude, codex]) for (const name of none) expect(given, name).not.toHaveProperty(name)
    expect(claude).not.toHaveProperty('CODEX_HOME')
    expect(codex).not.toHaveProperty('CLAUDE_CONFIG_DIR')
    expect(started[1]!.args.at(-1)).not.toContain('--no-daemon')
  })

  it.each([true, false])('checks for standalone mode in the VS Code CLI (supported: %s)', async (supported) => {
    const extensions = join(bin, '.vscode', 'extensions')
    const folder = 'openai.chatgpt-1.2.3-win32-' + process.arch
    const tools = join(extensions, folder, 'bin', process.arch === 'x64' ? 'windows-x86_64' : 'windows-aarch64')
    mkdirSync(tools, { recursive: true })
    const exe = join(tools, 'codex.exe')
    writeFileSync(exe, '')
    writeFileSync(join(extensions, 'extensions.json'), JSON.stringify([{ identifier: { id: 'openai.chatgpt' }, relativeLocation: folder }]))
    cli.help = supported ? 'Options:\r\n      --no-daemon\r\n' : 'Options:\n  --help'
    const project = 'C:\\My work & files'
    await systemLauncher.openCodex(project, { ...env, USERPROFILE: bin, Path: '' })
    expect(started).toHaveLength(2)
    expect(started[0]).toMatchObject({ file: exe, args: ['--help'] })
    expect(started[1]!.env).toMatchObject({ CODEHANDS_CLI: exe, CODEHANDS_PROJECT: project })
    const script = started[1]!.args.at(-1)!
    expect(script.includes('--no-daemon')).toBe(supported)
    expect(script).not.toContain(project)
    expect(script).not.toContain(exe)
    for (const call of started) for (const name of none) expect(call.env).not.toHaveProperty(name)
  })

  it('reports an unsuccessful Codex startup', async () => {
    cli.shellExit = 1
    await expect(systemLauncher.openCodex('C:\\work', env)).rejects.toThrow(/Could not open Codex/)
    expect(started[0]!.args.at(-1)).toContain('WaitForExit')
  })
})

describe('opening a folder on Linux', () => {
  const real = process.platform
  beforeEach(() => void Object.defineProperty(process, 'platform', { value: 'linux' }))
  afterEach(() => { Object.defineProperty(process, 'platform', { value: real }); vi.unstubAllEnvs() })

  it('says so when nothing can open it, and starts nothing', () => {
    vi.stubEnv('PATH', '')
    expect(() => systemLauncher.openFolder('/work')).toThrow(/xdg-open/)
    expect(started).toHaveLength(0)
  })

  it('opens it with xdg-open', () => {
    writeFileSync(join(bin, 'xdg-open'), '')
    vi.stubEnv('PATH', bin)
    systemLauncher.openFolder('/work')
    expect(started.map((s) => s.file)).toEqual(['xdg-open'])
  })
})
