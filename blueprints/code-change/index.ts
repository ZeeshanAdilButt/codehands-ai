import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelRequest } from '@ap/ports'
import { LocalRunner, createCodeRunnerTool, fakeAgents, CODE_RUNNER_TOOL } from '@ap/adapters'
import { defineBlueprint } from '@ap/blueprints'
import { addFakeApi } from '../_kit.ts'
import codeTask from './components/code-task.ts'
import planChange from './components/plan-change.ts'
import runCodingJob from './components/run-coding-job.ts'
import reviewDiff from './components/review-diff.ts'
import openPullRequest from './components/open-pull-request.ts'

/** Plays the planner and the reviewer. The coding itself is played by the fake agent executable, not by a model. */
export function codeChangeModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  const text = req.prompt
  if (key === 'plan-change.main') {
    const title = /Change requested: (.*)\n/.exec(text)?.[1] ?? 'the change'
    const risky = /payment|auth|delet|migrat/i.test(text)
    return {
      summary: `Plan: ${title}`,
      steps: ['Read the code around the change', 'Make the smallest change that does what was asked', 'Run the tests and fix what fails'],
      files: ['farewell.js'],
      risk: risky ? 'high' : 'low',
    }
  }
  if (key === 'review-diff.main') {
    const diff = text.split('\nDiff:\n')[1] ?? ''
    const comments: string[] = []
    if (/Tests: failed/.test(text)) comments.push('The tests are not passing.')
    if (/'goodbye'/.test(diff)) comments.push("farewell() returns 'goodbye' but the check expects 'bye'.")
    return { verdict: comments.length ? 'changes' : 'approve', comments, risk: 'low' }
  }
  return { error: 'the demo model does not know this prompt' }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@localhost', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' })

export default defineBlueprint(import.meta.url, {
  components: [codeTask, planChange, runCodingJob, reviewDiff, openPullRequest],
  fakeModel: codeChangeModel,
  /**
   * Demo wiring: a small sample repository in a temporary folder, a runner whose "agents" are the fake executable,
   * and a fake code host. A real client wires `new LocalRunner({ repos, workRoot })` with the real `claude` and `codex`
   * and a real code host connection instead; nothing else changes.
   */
  async setup(p, tenantId) {
    const base = mkdtempSync(join(tmpdir(), 'code-change-'))
    const repo = join(base, 'shop')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'check.js'), "const f = require('./farewell.js')\nif (f() !== 'bye') { console.error('expected bye, got ' + f()); process.exit(1) }\nconsole.log('ok')\n")
    writeFileSync(join(repo, 'README.md'), '# shop\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'start')
    const agentLog = join(base, 'agent-log.jsonl')
    const runner = new LocalRunner({ repos: { shop: { path: repo, testCommand: 'node check.js' } }, workRoot: join(base, 'work'), agents: fakeAgents(), env: { FAKE_AGENT_LOG: agentLog } })
    p.engineDeps.tools.set(CODE_RUNNER_TOOL, createCodeRunnerTool(runner))
    const github = await addFakeApi(p, tenantId, 'github', 'PR')
    return { repo, runner, github, agentLog, cleanup: async () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  },
})
