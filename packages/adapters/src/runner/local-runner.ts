import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { codingJobSchema, type AgentKind, type CodingJob, type CodingResult, type RunnerEvent, type TestOutcome } from './types.ts'
import { parseAgentLine } from './parse.ts'
import { childEnv } from '@ap/ports'
import { AFTER_KILL_MS, killTree, runCapture, startProcess, type Exec } from './spawn.ts'

export interface RepoConfig {
  /** The repository on this machine. The runner clones it and never writes to it. */
  path: string
  /** How to run this repository's tests, for example `pnpm test`. */
  testCommand?: string
}

export interface LocalRunnerOptions {
  /** Repositories a job may name. A job cannot name a path. */
  repos: Record<string, RepoConfig>
  /** Where private working copies are made. Each job gets its own folder here and it is removed afterwards. */
  workRoot: string
  /** How to start each agent. Defaults to `claude` and `codex` on the PATH. Tests give a fake executable. */
  agents?: Partial<Record<AgentKind, Exec>>
  /** Keep the working copy after the job (to look at it by hand). */
  keepWorkdir?: boolean
  /** Added to the agent's environment (for example where a fake agent writes its log). */
  env?: Record<string, string>
  /** Environment variables the agent sees besides the ones any program needs: its own credentials, and what its tests need. */
  passEnv?: string[]
  /** Tools Claude Code may use without asking. Everything else is refused (it cannot ask anyone). */
  claudeAllowedTools?: string[]
  defaultTimeoutSec?: number
  testTimeoutSec?: number
  maxDiffBytes?: number
  /** Events beyond this many are counted, not written. */
  maxEvents?: number
}

const DEFAULT_PASS_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']
/** The environment an agent process gets: what any program needs, plus the names in `passEnv` (the agent's own credentials). */
export function sanitizeEnv(env: Record<string, string | undefined> = process.env, passEnv: string[] = DEFAULT_PASS_ENV): Record<string, string> {
  return childEnv(env, passEnv)
}

const tail = (s: string, n: number) => (s.length > n ? '...' + s.slice(s.length - n) : s)

/**
 * Code Hands as a local runner. Takes a coding job, makes a private clone of the named repository, starts a CLI agent
 * (Claude Code or Codex, chosen per job) in it with no way to ask questions, turns what the agent prints into events,
 * then runs the tests and returns the diff. It never writes to the source repository, never pushes, and never uses
 * a path the caller supplied.
 *
 * Flags, from `claude --help` and `codex exec --help` on this machine:
 *   claude: -p --output-format stream-json --verbose --permission-mode dontAsk --no-session-persistence
 *           --allowedTools ... --disallowedTools WebFetch,WebSearch [--model m] [--max-budget-usd n]   prompt on stdin
 *   codex:  exec --json --sandbox workspace-write --ephemeral --skip-git-repo-check -C <dir> -o <file> [-m m] -   prompt on stdin
 */
export class LocalRunner {
  constructor(private o: LocalRunnerOptions) {}

  /** The arguments for an agent. Public so the exact flags can be checked. */
  agentArgs(job: CodingJob, workdir: string, lastMessageFile: string): string[] {
    if (job.agent === 'claude') {
      const tests = job.testCommand ?? this.o.repos[job.repo]?.testCommand
      const allowed = this.o.claudeAllowedTools ?? ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash(git status:*)', 'Bash(git diff:*)', ...(tests ? [`Bash(${tests}:*)`] : [])]
      return [
        '-p', '--output-format', 'stream-json', '--verbose',
        '--permission-mode', 'dontAsk', '--no-session-persistence',
        '--allowedTools', allowed.join(','), '--disallowedTools', 'WebFetch,WebSearch',
        ...(job.model ? ['--model', job.model] : []),
        ...(job.maxBudgetUsd ? ['--max-budget-usd', String(job.maxBudgetUsd)] : []),
      ]
    }
    return [
      'exec', '--json', '--sandbox', 'workspace-write', '--ephemeral', '--skip-git-repo-check',
      '-C', workdir, '-o', lastMessageFile,
      ...(job.model ? ['-m', job.model] : []),
      '-',
    ]
  }

  /** What the agent is told. */
  prompt(job: CodingJob, testCommand: string | undefined): string {
    return [
      `You are working in a private copy of the repository "${job.repo}". Make this change:`,
      job.task,
      ...(job.plan ? ['', 'The approved plan:', job.plan] : []),
      ...(job.previousFailure ? ['', 'The tests failed on the last try. Fix what failed:', tail(job.previousFailure, 4000)] : []),
      '',
      'Rules: change files only inside this folder. Do not push, and do not change git remotes or git configuration.',
      testCommand ? `Run the tests with \`${testCommand}\` before you finish.` : 'Check your work before you finish.',
      'Finish with a short summary of what you changed.',
    ].join('\n')
  }

  async run(rawJob: CodingJob, onEvent?: (e: RunnerEvent) => Promise<void> | void, o: { signal?: AbortSignal } = {}): Promise<CodingResult> {
    o.signal?.throwIfAborted()
    const parsed = codingJobSchema.parse(rawJob)
    const job = { ...parsed, id: parsed.id ?? `job-${randomBytes(5).toString('hex')}` }
    const repo = this.o.repos[job.repo]
    if (!repo) throw new Error(`repository "${job.repo}" is not one this runner may use (known: ${Object.keys(this.o.repos).join(', ') || 'none'})`)
    const started = Date.now()
    const workRoot = resolve(this.o.workRoot)
    const workdir = resolve(workRoot, job.id)
    if (relative(workRoot, workdir).startsWith('..') || isAbsolute(relative(workRoot, workdir))) throw new Error('working copy would be outside the work folder')
    mkdirSync(workRoot, { recursive: true })
    if (existsSync(workdir)) rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    const lastMessageFile = join(workRoot, `${job.id}.last-message.txt`)

    // events are written in order, one at a time, so a slow event log slows the agent a little instead of dropping events
    let seq = 0
    let shown = 0
    let hidden = 0
    let chain: Promise<void> = Promise.resolve()
    const maxEvents = this.o.maxEvents ?? 400
    const emit = (e: Omit<RunnerEvent, 'seq'>, force = false) => {
      if (!force && shown >= maxEvents) {
        hidden++
        return
      }
      shown++
      const full = { ...e, seq: ++seq }
      chain = chain.then(async () => {
        try {
          await onEvent?.(full)
        } catch {
          /* an event that cannot be written must not stop the job */
        }
      })
    }

    const git = (args: string[], cwd = workdir) => runCapture('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'user.name=Code Hands AI runner', '-c', 'user.email=runner@localhost', ...args], { cwd, env: childEnv(process.env, [/^GIT_/i]) })
    const must = async (args: string[], cwd?: string) => {
      const r = await git(args, cwd)
      if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`)
      return r.stdout.trim()
    }

    try {
      await must(['clone', '--quiet', '--local', resolve(repo.path), workdir], workRoot)
      if (job.baseRef) await must(['checkout', '--quiet', job.baseRef])
      const base = await must(['rev-parse', 'HEAD'])
      const branch = `jiffy/${job.id}`
      await must(['checkout', '--quiet', '-b', branch])
      emit({ agent: 'runner', kind: 'start', text: `private copy of ${job.repo} at ${base.slice(0, 8)}, branch ${branch}, agent ${job.agent}`, data: { base, branch } }, true)

      const testCommand = job.testCommand ?? repo.testCommand
      const exec = this.o.agents?.[job.agent] ?? { command: job.agent }
      const env = { ...sanitizeEnv(process.env, this.o.passEnv), ...(this.o.env ?? {}), CI: '1' }
      const child = startProcess(exec, this.agentArgs(job, workdir, lastMessageFile), { cwd: workdir, env })
      let final: { summary?: string; costUsd?: number; isError?: boolean } = {}
      // the box stopped waiting: the agent and everything it started stop too
      // a program that will not let go of its output must not hold the job for ever once it was told to stop
      let giveUp = () => {}
      const stopAndGiveUp = () => {
        killTree(child)
        setTimeout(() => giveUp(), AFTER_KILL_MS).unref()
      }
      const stop = stopAndGiveUp
      if (o.signal?.aborted) stop()
      else o.signal?.addEventListener('abort', stop, { once: true })
      let timedOut = false
      let stderrShown = 0
      let buf = ''
      const line = (l: string) => {
        const p = parseAgentLine(job.agent, l)
        for (const e of p.events) emit(e)
        if (p.final) final = { ...final, ...Object.fromEntries(Object.entries(p.final).filter(([, v]) => v !== undefined)) }
      }
      child.stdout!.on('data', (d: Buffer) => {
        buf += d.toString('utf8')
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          line(buf.slice(0, i))
          buf = buf.slice(i + 1)
        }
      })
      child.stderr!.on('data', (d: Buffer) => {
        if (stderrShown++ < 20) emit({ agent: 'runner', kind: 'stderr', text: tail(d.toString('utf8').trim(), 500) })
      })
      child.stdin!.on('error', () => {})
      child.stdin!.end(this.prompt(job, testCommand))
      const timer = setTimeout(() => {
        timedOut = true
        stopAndGiveUp()
      }, (job.timeoutSec ?? this.o.defaultTimeoutSec ?? 1800) * 1000)
      const exitCode = await new Promise<number | null>((res) => {
        giveUp = () => res(null)
        child.on('error', (e) => {
          emit({ agent: 'runner', kind: 'error', text: `could not start ${exec.command}: ${e.message}` })
          res(null)
        })
        child.on('close', (code) => res(code))
      })
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', stop)
      o.signal?.throwIfAborted()
      if (buf.trim()) line(buf)
      if (timedOut) emit({ agent: 'runner', kind: 'error', text: `stopped after ${job.timeoutSec ?? this.o.defaultTimeoutSec ?? 1800} seconds` })

      // codex also writes its last message to a file; prefer it when there is one
      let summary = final.summary ?? ''
      if (existsSync(lastMessageFile)) summary = readFileSync(lastMessageFile, 'utf8').trim() || summary

      // what changed, against the commit the job started from (the agent may have committed)
      await git(['add', '-A'])
      const maxDiff = this.o.maxDiffBytes ?? 200_000
      const diffFull = (await git(['diff', '--cached', '--no-color', '--no-ext-diff', base])).stdout
      const files = (await git(['diff', '--cached', '--name-only', base])).stdout.split('\n').map((s) => s.trim()).filter(Boolean)
      const diffTruncated = diffFull.length > maxDiff
      const diff = diffTruncated ? diffFull.slice(0, maxDiff) : diffFull
      emit({ agent: 'runner', kind: 'diff', text: `${files.length} file${files.length === 1 ? '' : 's'} changed`, data: { files } }, true)

      const tests = await this.runTests(workdir, testCommand, env, job.timeoutSec, o.signal)
      o.signal?.throwIfAborted()
      emit({ agent: 'runner', kind: 'tests', text: tests.ran ? `${tests.command}: ${tests.passed ? 'passed' : `failed (exit ${tests.exitCode})`}` : 'no tests were run', data: { passed: tests.passed, exitCode: tests.exitCode } }, true)
      if (hidden) emit({ agent: 'runner', kind: 'raw', text: `${hidden} more events were not written` }, true)
      await chain

      return {
        jobId: job.id, agent: job.agent, branch,
        agentOk: exitCode === 0 && !timedOut && !final.isError, exitCode, timedOut,
        summary: summary || '(the agent gave no final message)',
        costUsd: final.costUsd, eventCount: seq, diff, diffTruncated, files, tests,
        durationMs: Date.now() - started,
        workdir: this.o.keepWorkdir ? workdir : undefined,
      }
    } finally {
      await chain
      if (!this.o.keepWorkdir) rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      rmSync(lastMessageFile, { force: true })
    }
  }

  private async runTests(workdir: string, command: string | undefined, env: Record<string, string>, timeoutSec?: number, signal?: AbortSignal): Promise<TestOutcome> {
    if (!command) return { ran: false, command: null, passed: false, exitCode: null, outputTail: 'no test command is configured for this repository' }
    const r = await runCapture(command, [], { cwd: workdir, env, shell: true, tree: true, signal, timeoutMs: (this.o.testTimeoutSec ?? Math.min(timeoutSec ?? 600, 600)) * 1000 })
    const out = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim()
    return { ran: true, command, passed: r.code === 0 && !r.timedOut, exitCode: r.code, outputTail: r.timedOut ? `${tail(out, 3500)}\n(the tests were stopped for taking too long)` : tail(out, 4000) }
  }
}
