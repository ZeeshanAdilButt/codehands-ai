import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KEY_REFUSED, KeyState } from './key-state.ts'
import { findExecutable, runProcess } from './process.ts'
import { anthropicUsage } from './usage.ts'
import { ProviderError, SessionLostError, type AiProvider, type BuildRequest, type BuildResult, type ChatRequest, type ChatResult, type LoginInfo, type Readiness } from './types.ts'

export interface CliOptions {
  /** Program name or full path. Tests point this at a fake executable. */
  command?: string
  /** Arguments placed before ours (a fake script path, for example). */
  prefixArgs?: string[]
  model: () => string | undefined
  /** The model that names the login in `keyState`. A phase with a model of its own reports on the login everyone else uses. */
  loginModel?: () => string | undefined
  /** The environment for the child program. A function, so settings changes apply at once. */
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv)
  /** Claude Code only: the owner said it may be billed to an API key. */
  allowKey?: () => boolean
  /** Names of environment variables the program sees besides its own and the ones any program needs (the registry builds the environment). */
  passEnv?: RegExp[]
}

export const envOf = (e: CliOptions['env']): NodeJS.ProcessEnv | undefined => (typeof e === 'function' ? e() : e)

const first = (s: string) => s.trim().split(/\r?\n/)[0] ?? ''

/**
 * Which login `claude auth status` reports, and who pays for it. `keyInEnv` says whether Code Hands AI lets the program see
 * ANTHROPIC_API_KEY. The CLI also reads that key from its own settings file, so the same source can show up even when we hide it.
 */
export function claudeLogin(j: { authMethod?: string; apiKeySource?: string; subscriptionType?: string; configDirectory?: string }, keyInEnv: boolean): LoginInfo {
  const byKey = j.authMethod === 'api_key' || !!j.apiKeySource
  if (!byKey) {
    const plan = j.subscriptionType ? ` (${j.subscriptionType})` : ''
    return { billing: 'subscription', source: j.authMethod ?? 'subscription', summary: `Billed to your Claude subscription${plan}, not to an API key.` }
  }
  const source = j.apiKeySource ?? 'an API key'
  const file = `${j.configDirectory ?? '~/.claude'}/settings.json`
  const howToSwitch =
    source === 'ANTHROPIC_API_KEY' && !keyInEnv
      ? `The key is in Claude's own settings (the "env" block of ${file}). It can stay there: run "claude auth login" in a terminal, choose your Claude account, and Code Hands AI uses that sign-in and leaves the key alone.`
      : source === 'apiKeyHelper'
        ? `Claude's own settings (${file}) have an "apiKeyHelper". It can stay there: run "claude auth login" in a terminal, choose your Claude account, and Code Hands AI uses that sign-in.`
        : source === 'ANTHROPIC_API_KEY'
        ? 'Untick "Let Claude Code use ANTHROPIC_API_KEY" in AI settings. If it still says API key, run "claude auth login" and choose your Claude account.'
        : 'Run "claude auth logout", then "claude auth login" and choose your Claude account.'
  return { billing: 'api-key', source, summary: 'Billed to your API key, not your subscription.', howToSwitch }
}

/**
 * Makes Claude Code leave out its settings files, and with them a key in their "env" block, so that the Claude account
 * the owner signed in with is used. Checked with `claude auth status` on 2.1.330; the files themselves are not touched.
 */
export const WITHOUT_SETTINGS = ['--setting-sources', '']

type StreamEvent = { init?: string; chars?: number; result?: { text: string; isError: boolean; sessionId?: string } }

/** One line of `--output-format stream-json`: only what progress and the answer need. Anything else is ignored. */
export function readStreamLine(line: string): StreamEvent | undefined {
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return undefined
  }
  if (j?.type === 'system' && j.subtype === 'init') return { init: j.session_id }
  if (j?.type === 'stream_event' && j.event?.type === 'content_block_delta' && typeof j.event.delta?.text === 'string') return { chars: j.event.delta.text.length }
  if (j?.type === 'result') return { result: { text: typeof j.result === 'string' ? j.result : '', isError: !!j.is_error, sessionId: j.session_id } }
  return undefined
}

/**
 * Claude Code CLI, non-interactive (`claude -p`). Flags checked against `claude --help` on 2.1.314:
 * -p prints and exits; --output-format json gives one result object (stream-json gives events as they happen, and needs --verbose);
 * --include-partial-messages adds the text as it is written; --session-id and --resume keep one conversation across calls;
 * --tools limits the built-in tools ("" turns them all off); --permission-mode acceptEdits allows edits in the working folder only;
 * --no-session-persistence keeps one-off runs out of the owner's session list. The prompt goes in on stdin.
 * It uses whatever sign-in the CLI has (a Claude subscription, or an API key if one is set).
 */
export class ClaudeCliProvider implements AiProvider {
  id = 'claude-cli' as const
  label = 'Claude Code CLI'
  sessions = true
  keyState = new KeyState()
  sessionModel() {
    return this.o.model()?.trim() || undefined
  }
  constructor(private o: CliOptions) {}
  withModel(id: string) {
    const p = new ClaudeCliProvider({ ...this.o, model: () => id, loginModel: this.o.loginModel ?? this.o.model })
    p.keyState = this.keyState
    return p
  }
  private get command() {
    return this.o.command ?? 'claude'
  }
  private exe() {
    return findExecutable(this.command, envOf(this.o.env))
  }
  private args() {
    return this.o.prefixArgs ?? []
  }

  /**
   * Who is signed in, and what to put before a call to use that sign-in. A key in Claude's settings file hides a
   * subscription behind it, so when the key may not be used the program is asked again without its settings.
   */
  private async auth(exe: string) {
    const plain = await this.status(exe)
    if (plain.login?.billing !== 'api-key' || this.o.allowKey?.()) return { ...plain, flags: [] as string[] }
    const own = await this.status(exe, WITHOUT_SETTINGS)
    return own.login?.billing === 'subscription' ? { ...own, flags: WITHOUT_SETTINGS } : { ...plain, flags: [] as string[] }
  }

  /** What `claude auth status` says now: whether someone is signed in, and who pays. */
  private async status(exe: string, flags: string[] = []) {
    const a = await runProcess(exe, [...this.args(), ...flags, 'auth', 'status'], { timeoutMs: 20_000, env: envOf(this.o.env) })
    const env = envOf(this.o.env)
    const mark = KeyState.mark(a.stdout, env?.ANTHROPIC_API_KEY, env?.ANTHROPIC_AUTH_TOKEN, (this.o.loginModel ?? this.o.model)())
    try {
      const j = JSON.parse(a.stdout)
      const login = j.loggedIn ? claudeLogin(j, !!env?.ANTHROPIC_API_KEY) : undefined
      return { signed: !!j.loggedIn, how: j.apiKeySource ? `uses ${j.apiKeySource}` : j.authMethod ? `signed in with ${j.authMethod}` : '', login, mark }
    } catch {
      return { signed: a.code === 0, how: '', login: undefined, mark }
    }
  }

  /** Why this login must not be used: unless the owner said a key may be billed, only a login known to be a subscription is. */
  private keyBlocked(login: LoginInfo | undefined): string | undefined {
    if (this.o.allowKey?.() || login?.billing === 'subscription') return
    if (!login) return 'Claude Code did not say which account pays, so it is not used. Try again, or run "claude auth login" and choose your Claude account.'
    return `Claude Code would be billed to an API key (${login.source}), so it is not used. ${login.howToSwitch} To pay with that key on purpose, tick "Let Claude Code use ANTHROPIC_API_KEY" in AI settings.`
  }

  /** Every call asks first, so a key added since the last check is never billed without the owner knowing. */
  private async beforeCall(exe: string): Promise<{ mark: string; flags: string[] }> {
    const a = await this.auth(exe)
    const blocked = this.keyBlocked(a.login)
    if (blocked) throw new ProviderError(this.id, blocked)
    return { mark: a.mark, flags: a.flags }
  }

  async check(): Promise<Readiness> {
    const exe = this.exe()
    const base = { id: this.id, label: this.label, buildMode: 'edits files' as const }
    if (!exe) return { ...base, ready: false, detail: 'The claude program was not found on this machine. Install Claude Code and sign in.' }
    const v = await runProcess(exe, [...this.args(), '--version'], { timeoutMs: 20_000, env: envOf(this.o.env) })
    if (v.code !== 0) return { ...base, ready: false, detail: `claude did not start: ${first(v.stderr || v.stdout)}` }
    const { signed, how, login, mark } = await this.auth(exe)
    if (!signed) return { ...base, ready: false, detail: `${first(v.stdout)} is installed but not signed in. Run claude and sign in.` }
    const blocked = this.keyBlocked(login)
    if (blocked) return { ...base, ready: false, detail: blocked, login }
    const byKey = login?.billing === 'api-key'
    if (byKey && this.keyState.isRefused(mark)) return { ...base, ready: false, refused: true, detail: 'The API key was refused. Replace it where it is set (or run "claude auth login"), then press Test.', login }
    const next = byKey && !this.keyState.isAccepted(mark) ? 'Key not verified: press Test to make one small call.' : 'Press Test to make one small call.'
    return { ...base, ready: true, detail: `${first(v.stdout)}, signed in${how ? ' (' + how + ')' : ''}. ${next}`, ...(login ? { login } : {}) }
  }

  private async run(args: string[], prompt: string, cwd: string, timeoutMs: number, signal?: AbortSignal) {
    const exe = this.exe()
    if (!exe) throw new ProviderError(this.id, 'The claude program was not found. Install Claude Code and sign in.')
    const { mark, flags } = await this.beforeCall(exe)
    const model = this.o.model()
    const started = Date.now()
    const r = await runProcess(exe, [...this.args(), ...flags, '-p', '--output-format', 'json', '--no-session-persistence', ...(model ? ['--model', model] : []), ...args], { cwd, stdin: prompt, timeoutMs, env: envOf(this.o.env), signal })
    if (r.timedOut) throw new ProviderError(this.id, 'Claude Code did not finish in time.')
    let text = ''
    let isError = r.code !== 0
    let usage
    try {
      const j = JSON.parse(r.stdout)
      text = typeof j.result === 'string' ? j.result : ''
      if (j.is_error) isError = true
      usage = anthropicUsage(j.usage, j.total_cost_usd)
    } catch {
      text = r.stdout
    }
    if (isError) {
      const why = first(text || r.stderr || r.stdout) || 'no message'
      if (KEY_REFUSED.test(why)) this.keyState.refuse(mark)
      throw new ProviderError(this.id, `Claude Code failed: ${why}`, usage)
    }
    this.keyState.accept(mark)
    return { text, ms: Date.now() - started, ...(usage ? { usage } : {}) }
  }

  /**
   * A chat that keeps its conversation. The first turn starts a session with --session-id; later turns use --resume, so only the
   * new message is sent and Claude Code does not read the whole context again. Output is streamed so progress can show.
   */
  private async chatInSession(req: ChatRequest): Promise<ChatResult> {
    const exe = this.exe()
    if (!exe) throw new ProviderError(this.id, 'The claude program was not found. Install Claude Code and sign in.')
    const s = req.session!
    const { mark, flags } = await this.beforeCall(exe)
    mkdirSync(s.dir, { recursive: true })
    const id = s.id ?? randomUUID()
    const model = this.o.model()
    const started = Date.now()
    let buf = ''
    let chars = 0
    let lastShown = 0
    let result: StreamEvent['result']
    const eat = (line: string) => {
      const r = readStreamLine(line)
      if (!r) return
      if (r.init) req.onProgress?.(s.id ? 'Claude Code picked the conversation up where it left off' : 'Claude Code started a conversation')
      if (r.chars) {
        chars += r.chars
        if (chars - lastShown >= 150) {
          lastShown = chars
          req.onProgress?.(`Writing the reply, ${chars} characters so far`)
        }
      }
      if (r.result) result = r.result
    }
    req.onProgress?.('Sending the question to Claude Code')
    const args = [...this.args(), ...flags, '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...(s.id ? ['--resume', id] : ['--session-id', id]), ...(model ? ['--model', model] : []), '--tools', '', '--permission-mode', 'dontAsk']
    const r = await runProcess(exe, args, {
      cwd: s.dir,
      stdin: req.system ? `${req.system}\n\n${req.prompt}` : req.prompt,
      timeoutMs: req.timeoutMs ?? 300_000,
      env: envOf(this.o.env),
      signal: req.signal,
      onStdout: (d) => {
        buf += d
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ''
        for (const l of lines) eat(l)
      },
    })
    if (buf.trim()) eat(buf)
    if (r.timedOut) throw new ProviderError(this.id, 'Claude Code did not finish in time.')
    const done = result
    if (!done || done.isError || r.code !== 0) {
      const why = first(done?.text || r.stderr || r.stdout) || 'no message'
      if (s.id && /no conversation|session/i.test(why)) throw new SessionLostError(this.id, `The Claude Code conversation could not be continued: ${why}`)
      if (KEY_REFUSED.test(why)) this.keyState.refuse(mark)
      throw new ProviderError(this.id, `Claude Code failed: ${why}`)
    }
    this.keyState.accept(mark)
    req.onProgress?.('Claude Code finished')
    return { text: done.text, provider: this.id, ms: Date.now() - started, sessionId: done.sessionId ?? id, resumed: !!s.id }
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    if (req.session) return this.chatInSession(req)
    // An empty scratch folder, so no project files or CLAUDE.md of ours leak into the question.
    const dir = mkdtempSync(join(tmpdir(), 'jiffy-claude-'))
    try {
      const r = await this.run(['--tools', '', '--permission-mode', 'dontAsk'], `${req.system}\n\n${req.prompt}`, dir, req.timeoutMs ?? 300_000, req.signal)
      return { ...r, provider: this.id }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /** Edits files inside `cwd` only. No shell tool is given; type check and tests are run by us afterwards. */
  async build(req: BuildRequest): Promise<BuildResult> {
    const r = await this.run(['--tools', 'Read,Write,Edit,Glob,Grep', '--permission-mode', 'acceptEdits'], `${req.system}\n\n${req.prompt}`, req.cwd, req.timeoutMs ?? 900_000, req.signal)
    return { ...r, provider: this.id, written: [] }
  }
}
