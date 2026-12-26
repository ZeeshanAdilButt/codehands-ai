import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalRunner, fakeAgents, parseAgentLine, quoteForCmd, sanitizeEnv, type CodingJob, type RunnerEvent } from '@ap/adapters'

// These tests start the fake agent script in packages/adapters/src/runner/fake-agent.mjs. They never start the real `claude` or `codex`.
const agents = fakeAgents()

let root: string
let repo: string
let logFile: string
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' })

beforeAll(() => {
  // on a Mac the temp folder is a link, and a started program reports the real path
  root = realpathSync(mkdtempSync(join(tmpdir(), 'runner-test-')))
  repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q')
  writeFileSync(join(repo, 'check.js'), "const f = require('./farewell.js')\nif (f() !== 'bye') { console.error('expected bye, got ' + f()); process.exit(1) }\nconsole.log('ok')\n")
  writeFileSync(join(repo, 'README.md'), '# demo\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'start')
})
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
beforeEach(() => {
  logFile = join(root, `log-${Math.random().toString(36).slice(2)}.jsonl`)
})

const make = (o: Partial<ConstructorParameters<typeof LocalRunner>[0]> = {}) =>
  new LocalRunner({ repos: { demo: { path: repo, testCommand: 'node check.js' } }, workRoot: join(root, 'work'), agents, env: { FAKE_AGENT_LOG: logFile }, ...o })
const job = (o: Partial<CodingJob> = {}): CodingJob => ({ id: 'job-1', repo: 'demo', agent: 'claude', task: 'Add a farewell function [fake:greeting]', ...o })
const logged = () => readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

describe('local runner (fake agent executable)', () => {
  it('sends a Claude Code job with the non-interactive flags, in a private copy, and returns the diff and the test result', async () => {
    const events: RunnerEvent[] = []
    const r = await make().run(job({ model: 'sonnet', maxBudgetUsd: 2 }), (e) => void events.push(e))
    const call = logged()[0]
    expect(call.argv).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--no-session-persistence',
      '--allowedTools', 'Read,Glob,Grep,Edit,Write,Bash(git status:*),Bash(git diff:*),Bash(node check.js:*)',
      '--disallowedTools', 'WebFetch,WebSearch', '--model', 'sonnet', '--max-budget-usd', '2',
    ])
    // the agent worked in its own copy, not in the source repository
    expect(call.cwd).toBe(join(root, 'work', 'job-1'))
    expect(call.prompt).toMatch(/Add a farewell function/)
    expect(call.prompt).toMatch(/Run the tests with `node check.js`/)
    expect(call.prompt).toMatch(/Do not push/)
    expect(r).toMatchObject({ agentOk: true, exitCode: 0, branch: 'jiffy/job-1', files: ['farewell.js'], costUsd: 0.0123, summary: 'Added farewell.js.' })
    expect(r.tests).toMatchObject({ ran: true, passed: true, exitCode: 0, command: 'node check.js' })
    expect(r.diff).toMatch(/^diff --git a\/farewell.js b\/farewell.js/m)
    expect(r.diff).toMatch(/\+module.exports = \(\) => 'bye'/)
    // the source repository is untouched and the copy is gone
    expect(existsSync(join(repo, 'farewell.js'))).toBe(false)
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect(git(repo, 'branch', '--list')).not.toMatch(/jiffy/)
    expect(existsSync(join(root, 'work', 'job-1'))).toBe(false)
    // the agent's events, in order, in one shape
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1))
    expect(events.map((e) => e.kind)).toEqual(['start', 'start', 'text', 'tool', 'tool_result', 'tool', 'tool_result', 'text', 'result', 'diff', 'tests'])
    expect(events.find((e) => e.kind === 'tool')).toMatchObject({ agent: 'claude', text: 'Read' })
    expect(r.eventCount).toBe(events.length)
  })

  it('sends a Codex job with its own flags and reads its last message', async () => {
    const r = await make().run(job({ agent: 'codex', model: 'gpt-x' }))
    const call = logged()[0]
    const i = call.argv.indexOf('-o')
    expect(call.argv.slice(0, 7)).toEqual(['exec', '--json', '--sandbox', 'workspace-write', '--ephemeral', '--skip-git-repo-check', '-C'])
    expect(call.argv[7]).toBe(join(root, 'work', 'job-1'))
    expect(call.argv.slice(i + 2)).toEqual(['-m', 'gpt-x', '-'])
    expect(r).toMatchObject({ agent: 'codex', agentOk: true, summary: 'Added farewell.js.', files: ['farewell.js'] })
    expect(r.tests.passed).toBe(true)
  })

  it('reports failing tests with the output, and a second try is told what failed', async () => {
    const runner = make()
    const first = await runner.run(job({ id: 'try-1', task: 'Add farewell [fake:wrong-first]' }))
    expect(first.tests.passed).toBe(false)
    expect(first.tests.outputTail).toMatch(/expected bye, got goodbye/)
    const second = await runner.run(job({ id: 'try-2', task: 'Add farewell [fake:wrong-first]', previousFailure: first.tests.outputTail }))
    expect(second.tests.passed).toBe(true)
    const prompt = logged()[1].prompt
    expect(prompt).toMatch(/tests failed on the last try/i)
    expect(prompt).toMatch(/expected bye, got goodbye/)
  })

  it('stops an agent that runs too long', async () => {
    const t = Date.now()
    const r = await make().run(job({ id: 'slow', task: 'hang [fake:hang]', timeoutSec: 1 }))
    expect(Date.now() - t).toBeLessThan(15000)
    expect(r).toMatchObject({ timedOut: true, agentOk: false })
  })

  it('stops the agent when whoever asked for the job stops waiting', async () => {
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(new Error('the box timed out')), 1000)
    const t = Date.now()
    await expect(make().run(job({ id: 'abort', task: 'hang [fake:hang]', timeoutSec: 60 }), undefined, { signal: ctl.signal })).rejects.toThrow('the box timed out')
    expect(Date.now() - t).toBeLessThan(15000)
    expect(existsSync(join(root, 'work', 'abort'))).toBe(false)
  })

  it('notes a crash: exit code, stderr as an event, no diff', async () => {
    const events: RunnerEvent[] = []
    const r = await make().run(job({ id: 'crash', task: 'crash [fake:crash]' }), (e) => void events.push(e))
    expect(r).toMatchObject({ agentOk: false, exitCode: 3, files: [] })
    expect(events.some((e) => e.kind === 'stderr' && /crashed/.test(e.text ?? ''))).toBe(true)
    expect(r.tests.passed).toBe(false)
  })

  it('refuses a repository it was not told about, and a job id that is a path', async () => {
    const runner = make()
    await expect(runner.run(job({ repo: 'C:/Windows' }))).rejects.toThrow(/not one this runner may use/)
    await expect(runner.run(job({ id: '../escape' }))).rejects.toThrow()
    await expect(runner.run({ ...job(), agent: 'rm' as any })).rejects.toThrow()
  })

  it('does not show the agent secrets that are not its own credentials', async () => {
    process.env.GITHUB_TOKEN = 'ghp_test'
    process.env.MY_SECRET_TOKEN = 'shh'
    process.env.ANTHROPIC_API_KEY = 'sk-test'
    try {
      await make().run(job({ id: 'env', task: 'look [fake:env]' }))
      expect(logged()[0].seen).toEqual({ github: false, secret: false, anthropic: true })
    } finally {
      delete process.env.GITHUB_TOKEN
      delete process.env.MY_SECRET_TOKEN
      delete process.env.ANTHROPIC_API_KEY
    }
  })

  it('caps the events it writes, and still writes the diff and test events', async () => {
    const events: RunnerEvent[] = []
    const r = await make({ maxEvents: 20 }).run(job({ id: 'noisy', task: 'noisy [fake:noisy] [fake:greeting]' }), (e) => void events.push(e))
    expect(events.length).toBeLessThan(30)
    expect(events.some((e) => /more events were not written/.test(e.text ?? ''))).toBe(true)
    expect(events.at(-1)!.kind).toBe('raw')
    expect(events.filter((e) => e.kind === 'tests')).toHaveLength(1)
    expect(r.tests.passed).toBe(true)
  })

  it('can keep the working copy for a person to look at', async () => {
    const r = await make({ keepWorkdir: true }).run(job({ id: 'keep' }))
    expect(existsSync(join(r.workdir!, 'farewell.js'))).toBe(true)
    rmSync(r.workdir!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('says so when a repository has no test command', async () => {
    const r = await make({ repos: { demo: { path: repo } } }).run(job({ id: 'notests' }))
    expect(r.tests).toMatchObject({ ran: false, passed: false })
    expect(r.tests.outputTail).toMatch(/no test command/)
  })
})

describe('reading what the agents print', () => {
  it('reads Claude Code stream-json lines', () => {
    const l = (o: unknown) => parseAgentLine('claude', JSON.stringify(o))
    expect(l({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'a.ts' } }] } }).events.map((e) => e.kind)).toEqual(['text', 'tool'])
    expect(l({ type: 'user', message: { content: [{ type: 'tool_result', content: 'oops', is_error: true }] } }).events[0]).toMatchObject({ kind: 'tool_result', data: { isError: true } })
    expect(l({ type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.5 }).final).toEqual({ summary: 'done', costUsd: 0.5, isError: false })
    expect(l({ type: 'result', subtype: 'error_max_turns' }).final!.isError).toBe(true)
  })

  it('reads Codex JSONL lines', () => {
    const l = (o: unknown) => parseAgentLine('codex', JSON.stringify(o))
    expect(l({ type: 'item.completed', item: { type: 'agent_message', text: 'finished' } }).final).toEqual({ summary: 'finished' })
    expect(l({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 1, aggregated_output: 'fail' } }).events[0]).toMatchObject({ kind: 'tool_result', data: { exitCode: 1 } })
    expect(l({ type: 'item.started', item: { type: 'reasoning' } }).events).toEqual([])
    expect(l({ type: 'error', message: 'rate limited' }).final!.isError).toBe(true)
  })

  it('keeps anything it does not understand as a raw event instead of failing', () => {
    expect(parseAgentLine('claude', 'not json at all').events).toEqual([{ agent: 'claude', kind: 'raw', text: 'not json at all' }])
    expect(parseAgentLine('codex', JSON.stringify({ type: 'something.new' })).events[0].kind).toBe('raw')
    expect(parseAgentLine('codex', '   ').events).toEqual([])
  })
})

describe('small helpers', () => {
  it('quotes arguments for cmd.exe launchers', () => {
    expect(quoteForCmd('plain')).toBe('plain')
    expect(quoteForCmd('Bash(git diff:*)')).toBe('"Bash(git diff:*)"')
    expect(quoteForCmd('say "hi"')).toBe('"say ""hi"""')
  })
  it('drops secret-looking variables but keeps the agent credentials', () => {
    const env = sanitizeEnv({ PATH: '/bin', GITHUB_TOKEN: 'x', AWS_SECRET_ACCESS_KEY: 'y', DATABASE_URL: 'z', ANTHROPIC_API_KEY: 'k', HOME: '/h' })
    expect(env).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', HOME: '/h' })
  })
})
