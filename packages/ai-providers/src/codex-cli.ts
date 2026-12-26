import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { envOf, type CliOptions } from './claude-cli.ts'
import { KEY_REFUSED, KeyState } from './key-state.ts'
import { findExecutable, runProcess } from './process.ts'
import { usageOf, type Usage } from './usage.ts'
import { ProviderError, SessionLostError, type AiProvider, type BuildRequest, type BuildResult, type ChatRequest, type ChatResult, type LoginInfo, type Readiness } from './types.ts'

const first = (s: string) => s.trim().split(/\r?\n/)[0] ?? ''

/** A Windows console launched outside VS Code may lack the extension's bin directory on PATH. */
export function findVSCodeCodex(profile: string | undefined, arch = process.arch): string | undefined {
  if (!profile || !isAbsolute(profile) || (arch !== 'x64' && arch !== 'arm64')) return
  const dir = join(profile, '.vscode', 'extensions')
  try {
    // VS Code can leave old versions on disk. Only use the registered OpenAI extension.
    const installed = JSON.parse(readFileSync(join(dir, 'extensions.json'), 'utf8'))
    if (!Array.isArray(installed)) return
    const folder = installed.find((ext) => ext?.identifier?.id === 'openai.chatgpt')?.relativeLocation
    if (typeof folder !== 'string' || !/^openai\.chatgpt-\d+\.\d+\.\d+-win32-(x64|arm64)$/.test(folder) || !folder.endsWith('-' + arch)) return
    const exe = join(dir, folder, 'bin', arch === 'x64' ? 'windows-x86_64' : 'windows-aarch64', 'codex.exe')
    if (statSync(exe, { throwIfNoEntry: false })?.isFile()) return exe
  } catch {
    // The extensions index is optional and can be unavailable during an update.
    return
  }
}

/** The ChatGPT app for Mac brings its own Codex and does not put it on PATH. An app is installed for everybody or for one person. */
export function findChatGptCodex(home: string | undefined, everybody = '/Applications'): string | undefined {
  const folders = [everybody, ...(home && isAbsolute(home) ? [join(home, 'Applications')] : [])]
  return folders.map((dir) => join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex')).find((exe) => existsSync(exe))
}

/** Use the same local installation for Ask AI, builds and the desktop project terminal. */
export function findCodex(env: NodeJS.ProcessEnv = process.env) {
  return findExecutable('codex', env) ?? (process.platform === 'win32' ? findVSCodeCodex(env.USERPROFILE) : process.platform === 'darwin' ? findChatGptCodex(env.HOME) : undefined)
}

/** Which login `codex login status` reports ("Logged in using ChatGPT" or "... an API key"), and who pays for it. */
export function codexLogin(said: string): LoginInfo {
  if (/api key/i.test(said)) {
    return { billing: 'api-key', source: 'an API key', summary: 'Billed to your OpenAI API key, not your ChatGPT plan.', howToSwitch: 'Run "codex logout", then "codex login" and choose Sign in with ChatGPT.' }
  }
  if (/chatgpt/i.test(said)) return { billing: 'subscription', source: 'ChatGPT', summary: 'Billed to your ChatGPT plan, not to an API key.' }
  return { billing: 'unknown', source: said || 'unknown', summary: 'Codex did not say which account pays. Run "codex login status" to see.' }
}

/** One line of `codex exec --json`: the session id and a plain-words progress line. Anything else is ignored. */
export function readCodexLine(line: string): { thread?: string; progress?: string } | undefined {
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return undefined
  }
  if (j?.type === 'thread.started' && typeof j.thread_id === 'string') return { thread: j.thread_id }
  if (j?.type === 'turn.started') return { progress: 'Codex is working' }
  if (j?.type === 'item.completed') {
    const t = j.item?.type
    if (t === 'reasoning') return { progress: 'Codex is thinking it through' }
    if (t === 'agent_message') return { progress: 'Codex wrote its reply' }
    if (t === 'command_execution') return { progress: 'Codex ran a command' }
  }
  if (j?.type === 'turn.completed') return { progress: 'Codex finished' }
  return undefined
}

/** What a whole `codex exec --json` run said besides its answer: tokens (codex gives no cost), the last message and the error. */
export function readCodexRun(stdout: string): { usage?: Usage; message?: string; error?: string } {
  const out: { usage?: Usage; message?: string; error?: string } = {}
  for (const line of stdout.split(/\r?\n/)) {
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      continue
    }
    if (j?.type === 'turn.completed') out.usage = usageOf({ tokensIn: j.usage?.input_tokens, tokensOut: j.usage?.output_tokens })
    if (j?.type === 'item.completed' && j.item?.type === 'agent_message' && typeof j.item.text === 'string') out.message = j.item.text
    const error = j?.type === 'error' ? j.message : j?.type === 'turn.failed' ? j.error?.message : undefined
    if (typeof error === 'string') out.error = error
  }
  return out
}

/** Nobody is there to approve anything in `codex exec`. The sandbox stays as it is: what it does not allow is refused instead of asked for. */
export const CODEX_NO_APPROVAL = ['-c', 'approval_policy=never']

/** Why a `codex exec --json` run failed: the error event, or else the first line of stderr that is not a notice Codex prints at every start. */
export function codexFailure(stdout: string, stderr: string): string {
  const said = readCodexRun(stdout).error
  if (said) {
    try {
      // the service's own answer can be passed on as JSON text
      const inner = JSON.parse(said)
      const message = inner?.error?.message ?? inner?.message
      if (typeof message === 'string') return message
    } catch {
      // plain words
    }
    return said
  }
  const lines = stderr.split(/\r?\n/).map((l) => l.trim())
  return lines.find((l) => l && !/^(warning: this thread is configured|- to (review|change|disable) |reading (additional input|prompt) from stdin)/i.test(l)) ?? ''
}

/**
 * Codex CLI, non-interactive (`codex exec`). Flags checked against `codex exec --help` and `codex exec resume --help` on codex-cli 0.164.0:
 * --skip-git-repo-check lets it run in a plain folder; --ephemeral keeps no session files; -s picks the sandbox
 * (read-only for questions, workspace-write for builds); -C sets the working root; -o writes the last message
 * to a file; --json prints events (the first one names the session); `exec resume ID -` continues a session with the prompt on stdin;
 * a trailing "-" reads the prompt from stdin. `resume` has no -s or -C: it keeps the session's own sandbox and uses the folder it runs in.
 * The event format comes from the Codex documentation, never from a real run here.
 */
export class CodexCliProvider implements AiProvider {
  id = 'codex-cli' as const
  label = 'Codex CLI'
  sessions = true
  keyState = new KeyState()
  sessionModel() {
    return this.model() || undefined
  }
  constructor(private o: CliOptions) {}
  private mark() {
    const env = envOf(this.o.env)
    return KeyState.mark(env?.OPENAI_API_KEY, env?.CODEX_API_KEY, this.model(this.o.loginModel))
  }
  withModel(id: string) {
    const p = new CodexCliProvider({ ...this.o, model: () => id, loginModel: this.o.loginModel ?? this.o.model })
    p.keyState = this.keyState
    return p
  }
  private exe() {
    const env = envOf(this.o.env) ?? process.env
    if (this.o.command) return findExecutable(this.o.command, env)
    return findCodex(env)
  }
  private model(from = this.o.model) {
    const model = from()?.trim()
    return model?.toLowerCase() === 'default' ? undefined : model
  }
  private args() {
    return this.o.prefixArgs ?? []
  }

  async check(): Promise<Readiness> {
    const exe = this.exe()
    const base = { id: this.id, label: this.label, buildMode: 'edits files' as const }
    if (!exe) return { ...base, ready: false, detail: 'The codex program was not found on this machine. Install the Codex CLI and sign in.' }
    const v = await runProcess(exe, [...this.args(), '--version'], { timeoutMs: 30_000, env: envOf(this.o.env) })
    if (v.code !== 0) return { ...base, ready: false, detail: `codex did not start: ${first(v.stderr || v.stdout)}` }
    const l = await runProcess(exe, [...this.args(), 'login', 'status'], { timeoutMs: 30_000, env: envOf(this.o.env) })
    const said = first(l.stdout || l.stderr)
    if (l.code !== 0 || /not logged|no auth/i.test(said)) return { ...base, ready: false, detail: `${first(v.stdout)} is installed but not signed in. Run codex login.` }
    const login = codexLogin(said)
    const byKey = login.billing === 'api-key'
    if (byKey && this.keyState.isRefused(this.mark())) return { ...base, ready: false, refused: true, detail: 'The API key was refused. Run "codex login" again with a current one, then press Test.', login }
    const next = byKey && !this.keyState.isAccepted(this.mark()) ? 'Key not verified: press Test to make one small call.' : 'Press Test to make one small call.'
    return { ...base, ready: true, detail: `${first(v.stdout)}. ${said}. ${next}`, login }
  }

  private async run(sandbox: 'read-only' | 'workspace-write', prompt: string, cwd: string, timeoutMs: number, signal?: AbortSignal) {
    const exe = this.exe()
    if (!exe) throw new ProviderError(this.id, 'The codex program was not found. Install the Codex CLI and sign in.')
    const out = mkdtempSync(join(tmpdir(), 'jiffy-codex-'))
    const outFile = join(out, 'last.txt')
    const model = this.model()
    const started = Date.now()
    try {
      const r = await runProcess(
        exe,
        [...this.args(), 'exec', ...CODEX_NO_APPROVAL, '--skip-git-repo-check', '--ephemeral', '--json', '-s', sandbox, '-C', cwd, '-o', outFile, ...(model ? ['-m', model] : []), '-'],
        { cwd, stdin: prompt, timeoutMs, env: envOf(this.o.env), signal },
      )
      if (r.timedOut) throw new ProviderError(this.id, 'Codex did not finish in time.')
      const said = readCodexRun(r.stdout)
      let text = ''
      try {
        text = readFileSync(outFile, 'utf8')
      } catch {
        text = said.message ?? ''
      }
      if (r.code !== 0) {
        const why = first(codexFailure(r.stdout, r.stderr) || text) || 'no message'
        if (KEY_REFUSED.test(why)) this.keyState.refuse(this.mark())
        throw new ProviderError(this.id, `Codex failed: ${why}`, said.usage)
      }
      this.keyState.accept(this.mark())
      return { text, ms: Date.now() - started, ...(said.usage ? { usage: said.usage } : {}) }
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }

  /** A chat that keeps its conversation: the first turn starts a session (its id comes from the first event), later turns use `exec resume`. */
  private async chatInSession(req: ChatRequest): Promise<ChatResult> {
    const exe = this.exe()
    if (!exe) throw new ProviderError(this.id, 'The codex program was not found. Install the Codex CLI and sign in.')
    const s = req.session!
    mkdirSync(s.dir, { recursive: true })
    const out = mkdtempSync(join(tmpdir(), 'jiffy-codex-'))
    const outFile = join(out, 'last.txt')
    const model = this.model()
    const started = Date.now()
    let thread = s.id
    let buf = ''
    const eat = (line: string) => {
      const r = readCodexLine(line)
      if (r?.thread && !thread) thread = r.thread
      if (r?.progress) req.onProgress?.(r.progress)
    }
    req.onProgress?.('Sending the question to Codex')
    const common = [...CODEX_NO_APPROVAL, '--skip-git-repo-check', '--json', '-o', outFile, ...(model ? ['-m', model] : [])]
    const args = s.id ? [...this.args(), 'exec', 'resume', ...common, s.id, '-'] : [...this.args(), 'exec', '-s', 'read-only', '-C', s.dir, ...common, '-']
    try {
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
      if (r.timedOut) throw new ProviderError(this.id, 'Codex did not finish in time.')
      let text = ''
      try {
        text = readFileSync(outFile, 'utf8')
      } catch {
        text = ''
      }
      if (r.code !== 0 || !text) {
        const why = first(codexFailure(r.stdout, r.stderr) || text) || 'no message'
        if (s.id && /session|thread|conversation|not found/i.test(why)) throw new SessionLostError(this.id, `The Codex conversation could not be continued: ${why}`)
        if (KEY_REFUSED.test(why)) this.keyState.refuse(this.mark())
        throw new ProviderError(this.id, `Codex failed: ${why}`)
      }
      this.keyState.accept(this.mark())
      return { text, provider: this.id, ms: Date.now() - started, sessionId: thread, resumed: !!s.id }
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    if (req.session) return this.chatInSession(req)
    const dir = mkdtempSync(join(tmpdir(), 'jiffy-codex-cwd-'))
    try {
      const r = await this.run('read-only', `${req.system}\n\n${req.prompt}`, dir, req.timeoutMs ?? 300_000, req.signal)
      return { ...r, provider: this.id }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  async build(req: BuildRequest): Promise<BuildResult> {
    const r = await this.run('workspace-write', `${req.system}\n\n${req.prompt}`, req.cwd, req.timeoutMs ?? 900_000, req.signal)
    return { ...r, provider: this.id, written: [] }
  }
}
