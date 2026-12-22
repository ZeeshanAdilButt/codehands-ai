import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import codeChange from '../blueprints/code-change/index.ts'

// The agent here is packages/adapters/src/runner/fake-agent.mjs. The real claude and codex are never started.
let p: Platform
let fakes: Record<string, any>
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, codeChange, T, codeChange.cases.find((c) => c.name.startsWith(name))!)
const agentRuns = () => readFileSync(fakes.agentLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))

beforeAll(async () => {
  p = await platformFor(codeChange)
  fakes = (await seedBlueprint(p, codeChange, T)).fakes
})
afterAll(async () => {
  await fakes.cleanup()
  await p.close()
})

describe('code change blueprint on the local runner', () => {
  it('streams the agent events into the run event log while the job works', async () => {
    const r = await run('a change goes from plan to pull request')
    const view = (await p.services.runs.get(T, r.runId))!
    const runner = view.events.filter((e) => e.type === 'runner.event')
    expect(runner.every((e) => e.nodeId === 'code' && e.data.tool === 'code-runner')).toBe(true)
    expect(runner.map((e) => e.data.kind)).toEqual(['start', 'start', 'text', 'tool', 'tool_result', 'tool', 'tool_result', 'text', 'result', 'diff', 'tests'])
    expect(runner.map((e) => e.data.seq)).toEqual(runner.map((_, i) => i + 1))
    // the events sit between the box starting and the recorded tool call finishing
    const order = view.events.map((e) => e.type)
    expect(order.indexOf('runner.event')).toBeGreaterThan(order.indexOf('node.started'))
    expect(order.lastIndexOf('runner.event')).toBeLessThan(order.findIndex((t, i) => t === 'call.tool' && view.events[i].nodeId === 'code'))
    const call = view.events.find((e) => e.type === 'call.tool' && e.nodeId === 'code')!
    expect((call.data.output as any).tests.passed).toBe(true)
  })

  it('never touches the source repository: no files, no branches, no commits', async () => {
    await run('a change goes from plan to pull request')
    const git = (...a: string[]) => execFileSync('git', a, { cwd: fakes.repo, encoding: 'utf8' })
    expect(git('status', '--porcelain')).toBe('')
    expect(git('branch', '--list').trim().split('\n').length).toBe(1)
    expect(git('log', '--oneline').trim().split('\n')).toHaveLength(1)
  })

  it('opens one pull request with the plan, the test result, the review and the patch', async () => {
    await run('a change goes from plan to pull request')
    const prs = fakes.github.at('/repos/shop/pulls')
    expect(prs.length).toBe(1)
    expect(prs[0].body.title).toBe('Add a farewell function')
    expect(prs[0].body.head).toMatch(/^jiffy\/job-/)
    expect(prs[0].body.body).toMatch(/## Plan[\s\S]*## Tests\nPassed: `node check.js`[\s\S]*## Review notes\n- none/)
    expect(prs[0].body.patch).toMatch(/\+module.exports = \(\) => 'bye'/)
  })

  it('opens no pull request when the plan or the diff is rejected', async () => {
    const before = fakes.github.at('/repos/shop/pulls').length
    await run('a rejected plan')
    await run('a rejected diff')
    expect(fakes.github.at('/repos/shop/pulls').length).toBe(before)
  })

  it('starts the chosen agent with its own non-interactive flags', async () => {
    await run('a change goes from plan')
    await run('the agent is chosen per task')
    const calls = agentRuns()
    const claude = calls.find((c) => c.argv[0] === '-p')!
    expect(claude.argv).toEqual(expect.arrayContaining(['--output-format', 'stream-json', '--permission-mode', 'dontAsk', '--no-session-persistence']))
    const codex = calls.find((c) => c.argv[0] === 'exec')!
    expect(codex.argv).toEqual(expect.arrayContaining(['--json', '--sandbox', 'workspace-write', '--ephemeral']))
  })

  it('gives the second try the exact failure from the first', async () => {
    await run('failing tests send the agent back')
    const prompts = agentRuns().map((c) => c.prompt as string).filter((t) => t.includes('[fake:wrong-first]'))
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).not.toMatch(/tests failed on the last try/i)
    expect(prompts[1]).toMatch(/tests failed on the last try[\s\S]*expected bye, got goodbye/i)
  })

  it('shows the tech lead why it is stuck', async () => {
    const r = await run('tests that never pass')
    const open = (await p.services.runs.openReviews(T)).find((x) => x.runId === r.runId)!
    expect(open.question).toMatch(/could not get the tests to pass in 3 tries/)
    expect(open.data.tests.outputTail).toMatch(/expected bye, got goodbye/)
    expect(open.data.attempt).toBe(3)
  })

  it('replays a finished run without starting an agent or opening a second pull request', async () => {
    const r = await run('a change goes from plan to pull request')
    const agentBefore = agentRuns().length
    const prsBefore = fakes.github.records.length
    const re = await p.engine.replay({ tenantId: T, sourceRunId: r.runId })
    expect(re.status).toBe('finished')
    expect(agentRuns().length).toBe(agentBefore)
    expect(fakes.github.records.length).toBe(prsBefore)
  })

  it('removes every working copy it made', async () => {
    const { readdirSync } = await import('node:fs')
    const { join, dirname } = await import('node:path')
    const work = join(dirname(fakes.repo), 'work')
    expect(readdirSync(work).filter((n) => !n.endsWith('.txt'))).toEqual([])
  })
})
