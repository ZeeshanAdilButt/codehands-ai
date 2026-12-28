import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isPlanLimit, LOCAL_MODELS, ModelNotReady, PlanLimitReached } from '@ap/core'
import { childEnv, claudeFileBlocks, type ModelProvider, type ModelRequest, type ModelResponse } from '@ap/ports'
import { claudeLogin, WITHOUT_SETTINGS } from './claude-cli.ts'
import { CODEX_NO_APPROVAL, codexFailure, codexLogin, findCodex, readCodexRun } from './codex-cli.ts'
import { tryParseJson } from './json.ts'
import { KEY_REFUSED } from './key-state.ts'
import { behindShim, findExecutable, runProcess } from './process.ts'
import type { SettingsStore } from './settings.ts'
import type { LoginInfo } from './types.ts'
import { anthropicUsage } from './usage.ts'

/**
 * Claude Code and Codex as models of a workflow run: one question in, one answer out. The text of a question can come
 * from a stranger's email, so the program gets nothing to act with: no tools, no files (an empty folder of its own), no
 * settings, instructions or MCP servers of the person, and no saved session. What it reports about itself is watched,
 * and an answer is thrown away when it had, or used, more than that.
 *
 * Only the console on the owner's own computer makes these (`apps/console/src/context.ts`). The flags were read from
 * `--help` of Claude Code 2.1.330 and codex-cli 0.164.0, and both take them (`--system-prompt-file` is not in the help, yet
 * it is accepted). Both have answered real workflow steps with them on Windows.
 */
export interface LocalModelOptions {
  settings: SettingsStore
  env?: NodeJS.ProcessEnv
  claude?: { command?: string; prefixArgs?: string[]; passEnv?: RegExp[] }
  codex?: { command?: string; prefixArgs?: string[]; passEnv?: RegExp[] }
  /** How long a program may take to say its version and who is signed in. */
  statusMs?: number
}

/** On a busy computer Claude Code was seen to need 30 seconds to say who is signed in. */
const STATUS_MS = 60_000
/** Stopped at its time limit, or it could not start. On Windows a stopped program has an exit code like any other. */
const silent = (r: { code: number | null; timedOut: boolean }) => r.timedOut || r.code === null
const noAnswer = (program: string) => `${program} did not answer in time. This computer may be very busy: close programs that you don't need and try again.`

/** Whether a program can answer for a workflow, and if not, the one thing to do about it. */
export interface LocalReadiness {
  model: string
  label: string
  found: boolean
  ready: boolean
  /** The owner allowed an API key and it is the one in use, so calls cost money. */
  paidByKey?: boolean
  /** One sentence: what to do. Only when it is not ready. */
  say?: string
}

/** Calls that take turns: a few at once, the others in the order they came. */
export class TurnLine {
  private going = 0
  private waiting: (() => void)[] = []
  constructor(private most: () => number) {}

  turn(signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      const leave = () => {
        this.waiting = this.waiting.filter((w) => w !== go)
        reject(signal!.reason)
      }
      const go = () => {
        signal?.removeEventListener('abort', leave)
        let given = false
        resolve(() => {
          if (given) return
          given = true
          this.going--
          this.next()
        })
      }
      signal?.addEventListener('abort', leave, { once: true })
      this.waiting.push(go)
      this.next()
    })
  }

  private next() {
    while (this.waiting.length && this.going < Math.max(1, this.most())) {
      this.going++
      this.waiting.shift()!()
    }
  }
}

const first = (s: string) => s.trim().split(/\r?\n/)[0] ?? ''
const inWords = (schema: unknown) => `\n\nAnswer with one JSON value only, no other text. It must follow this JSON schema:\n${JSON.stringify(schema)}`
/** Windows takes about 32,000 characters on one command line; a text longer than this goes another way. */
const LONGEST_ARGUMENT = 8_000

/** The limit of a plan in plain words, with the time it ends when the program said one. */
export function planLimit(plan: string, said: string, at?: Date): PlanLimitReached {
  const time = at && at.getTime() > Date.now() ? at.toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : undefined
  const resets = /\bresets?\s+((?:at|in|on)?\s*[^\n.|]{2,60})/i.exec(said)?.[1]?.trim()
  const again = /\btry again\s+((?:at|in|on)\s+[^\n]{2,60}?)\.?\s*(?:\n|$)/i.exec(said)?.[1]?.trim()
  const when = time ? `It starts again on ${time}.` : resets ? `It resets ${resets}.` : again ? `Try again ${again}.` : 'Try again later, or choose another way to run workflows in AI settings.'
  return new PlanLimitReached(`The limit of your ${plan} is reached. ${when}`, at)
}

/** How long a limit is remembered before the program is asked again: the owner may have made room meanwhile. */
const REMEMBER_LIMIT_MS = 5 * 60_000

abstract class LocalModel implements ModelProvider {
  abstract readonly name: string
  abstract readonly model: string
  abstract readonly label: string
  private limit?: { error: PlanLimitReached; until: number }

  constructor(protected o: LocalModelOptions, private line: TurnLine) {}

  supports(model: string) {
    return model === this.model
  }
  turn(signal?: AbortSignal) {
    return this.line.turn(signal)
  }

  async generate(req: ModelRequest): Promise<ModelResponse> {
    req.signal?.throwIfAborted()
    if (this.limit && this.limit.until > Date.now()) throw this.limit.error
    const dir = mkdtempSync(join(tmpdir(), 'codehands-step-'))
    try {
      // the program works in a folder with nothing in it; what we hand it lies beside that folder
      const work = join(dir, 'empty')
      mkdirSync(work)
      const answer = await this.ask(req, dir, work)
      this.limit = undefined
      return answer
    } catch (e) {
      if (isPlanLimit(e)) this.limit = { error: e, until: Math.min(e.resetsAt?.getTime() ?? Infinity, Date.now() + REMEMBER_LIMIT_MS) }
      throw e
    } finally {
      // a program that was just ended can hold its folder for a moment, and that must not hide the answer
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    }
  }

  protected abstract ask(req: ModelRequest, dir: string, work: string): Promise<ModelResponse>
  abstract check(): Promise<LocalReadiness>

  protected is(found: boolean, say?: string): LocalReadiness {
    return { model: this.model, label: this.label, found, ready: !say, ...(say ? { say } : {}) }
  }

  private known?: { version: string; missing: string[] }
  /** The options a call stands on that this version does not have. Asked once per version. */
  protected async missingOptions(run: (args: string[]) => Promise<{ code: number | null; stdout: string; timedOut: boolean }>, help: string[], options: string[]): Promise<string[] | undefined> {
    const v = await run(['--version'])
    if (silent(v)) return undefined
    const version = first(v.stdout)
    if (this.known?.version !== version) {
      const h = await run(help)
      if (silent(h)) return undefined
      this.known = { version, missing: options.filter((x) => !h.stdout.includes(x)) }
    }
    return this.known.missing
  }
}

/** Reads what Claude Code says about one call, line by line (`--output-format stream-json`). */
export class ClaudeAnswer {
  result?: any
  resetsAt?: Date
  limited = false
  /** Why the answer must not be used. */
  problem?: string
  private started = false
  constructor(private keyMayPay: boolean) {}

  eat(line: string) {
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      return
    }
    if (j?.type === 'system' && j.subtype === 'init') {
      this.started = true
      if (!Array.isArray(j.tools) || j.tools.some((t: unknown) => t !== 'StructuredOutput')) this.problem = 'it was started with tools'
      else if (j.mcp_servers?.length) this.problem = 'it was started with MCP servers'
      else if (!this.keyMayPay && !['none', 'oauth', undefined, null].includes(j.apiKeySource)) this.problem = 'it would have been billed to an API key'
    }
    const blocks = j?.type === 'assistant' && Array.isArray(j.message?.content) ? j.message.content : []
    if (blocks.some((b: any) => b?.type === 'tool_use' && b.name !== 'StructuredOutput')) this.problem = 'it tried to use a tool'
    if (j?.type === 'rate_limit_event') {
      const at = Number(j.rate_limit_info?.resetsAt)
      this.limited = j.rate_limit_info?.status === 'rejected'
      if (at > 0) this.resetsAt = new Date(at < 1e12 ? at * 1000 : at)
    }
    if (j?.type === 'result') {
      this.result = j
      if (!this.started) this.problem ??= 'it did not say what it was started with'
    }
  }
}

/**
 * Claude Code opens a file that is named with an @ in a question. The switch for that is off as well; this makes sure
 * that a path in somebody's email is never one. Names without a path (`@anna`) and mail addresses are left as they are.
 */
export const plainMentions = (text: string) => text.replace(/(^|[^\w.%+-])@(?=["'~./\\]|[^\s@]*[/\\:])/g, '$1@ ')

const CLAUDE_NEEDS = ['--setting-sources', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--json-schema', '--tools']
const CLAUDE_SIGN_IN = 'Open a terminal, run "claude auth login" and choose your Claude account (an API key in its settings can stay, it is not used here).'

export class ClaudeCodeModel extends LocalModel {
  readonly name = 'claude-code'
  readonly model = LOCAL_MODELS.claude
  readonly label = 'Claude Code on this computer'
  readonly takesFiles = true

  private keyMayPay() {
    return !!this.o.settings.read().claudeUseEnvKey
  }

  private env(): NodeJS.ProcessEnv {
    const env = this.o.env ?? process.env
    const own = [/^CLAUDE_CONFIG_DIR$/i, /^CLAUDE_CODE_OAUTH_TOKEN$/i, ...(this.o.claude?.passEnv ?? [])]
    if (this.keyMayPay()) {
      own.push(/^ANTHROPIC_/i, /^CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)$/i)
      if (env.CLAUDE_CODE_USE_BEDROCK) own.push(/^AWS_/i)
      if (env.CLAUDE_CODE_USE_VERTEX) own.push(/^(GOOGLE|GCLOUD|CLOUD_ML|VERTEX)_/i)
      if (env.CLAUDE_CODE_USE_FOUNDRY) own.push(/^AZURE_/i)
    }
    return {
      ...childEnv(env, own),
      CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    }
  }

  private program() {
    const exe = findExecutable(this.o.claude?.command ?? 'claude', this.env())
    if (!exe) return undefined
    const direct = behindShim(exe)
    return { file: direct?.file ?? exe, args: [...(direct?.args ?? []), ...(this.o.claude?.prefixArgs ?? [])], shell: !direct }
  }

  /** With a key the owner allowed, the settings file may hold it, so that file is read; project files never are. */
  private sources() {
    return this.keyMayPay() ? ['--setting-sources', 'user'] : WITHOUT_SETTINGS
  }

  /** Who would pay for a call made now, or the sentence that says why there can be none. */
  private async login(p: { file: string; args: string[] }, signal?: AbortSignal): Promise<LoginInfo | string> {
    const a = await runProcess(p.file, [...p.args, ...this.sources(), 'auth', 'status'], { timeoutMs: this.o.statusMs ?? STATUS_MS, env: this.env(), signal, tree: true })
    // no answer says nothing about who is signed in
    if (silent(a)) return noAnswer('Claude Code')
    const j = tryParseJson(a.stdout) as Parameters<typeof claudeLogin>[0] & { loggedIn?: boolean } | undefined
    if (!j?.loggedIn) return CLAUDE_SIGN_IN
    const login = claudeLogin(j, !!this.env().ANTHROPIC_API_KEY)
    return login.billing === 'subscription' || this.keyMayPay() ? login : CLAUDE_SIGN_IN
  }

  async check(): Promise<LocalReadiness> {
    const p = this.program()
    if (!p) return this.is(false, 'Install Claude Code (claude.com/claude-code), then run "claude auth login" in a terminal and choose your Claude account.')
    const run = (args: string[]) => runProcess(p.file, [...p.args, ...args], { timeoutMs: this.o.statusMs ?? STATUS_MS, env: this.env(), tree: true })
    const missing = await this.missingOptions(run, ['--help'], CLAUDE_NEEDS)
    if (!missing) return this.is(true, noAnswer('Claude Code'))
    if (missing.length) return this.is(true, 'This version of Claude Code is too old for workflows: run "claude update" in a terminal.')
    const login = await this.login(p)
    if (typeof login === 'string') return this.is(true, login)
    return { ...this.is(true), ...(login.billing === 'subscription' ? {} : { paidByKey: true }) }
  }

  protected async ask(req: ModelRequest, dir: string, work: string): Promise<ModelResponse> {
    const p = this.program()
    if (!p) throw new ModelNotReady('Claude Code is not on this computer any more. Install it, or choose another way to run workflows in AI settings.')
    const login = await this.login(p, req.signal)
    req.signal?.throwIfAborted()
    if (typeof login === 'string') throw new ModelNotReady(login === CLAUDE_SIGN_IN ? `Claude Code is not signed in with a Claude account. ${login}` : login)

    // its schema option takes an object schema, on the command line; anything else is asked for in words
    const { $schema: _, ...plain } = (req.schema ?? {}) as Record<string, unknown>
    const text = JSON.stringify(plain)
    const byOption = !p.shell && plain.type === 'object' && text.length <= LONGEST_ARGUMENT
    const systemFile = join(dir, 'system.txt')
    writeFileSync(systemFile, req.system || 'Answer the question. Reply with the answer only.')
    const files = claudeFileBlocks(req.files ?? [])
    // copying the text of a scan is work for the small model, whatever the owner chose for the other steps
    const model = files.length ? 'haiku' : this.o.settings.read().claudeModel?.trim()
    const args = [
      ...p.args, '-p', ...(files.length ? ['--input-format', 'stream-json'] : []), '--output-format', 'stream-json', '--verbose', '--no-session-persistence', ...this.sources(), '--safe-mode',
      '--strict-mcp-config', '--disable-slash-commands', '--no-chrome', '--tools', '', '--permission-mode', 'dontAsk',
      '--system-prompt-file', systemFile, ...(req.schema && byOption ? ['--json-schema', text] : []), ...(model && model.toLowerCase() !== 'default' ? ['--model', model] : []),
    ]
    const question = plainMentions(req.prompt) + (req.schema && !byOption ? inWords(req.schema) : '')
    const said = new ClaudeAnswer(this.keyMayPay())
    const r = await watched(p.file, args, {
      cwd: work, env: this.env(), signal: req.signal, stdin: files.length ? JSON.stringify({ type: 'user', message: { role: 'user', content: [...files, { type: 'text', text: question }] } }) + '\n' : question,
      eat: (line) => {
        said.eat(line)
        return said.problem
      },
    })
    if (said.problem) throw new ModelNotReady(`The answer of Claude Code was not used, because ${said.problem}. A workflow step may only ask a question.`)
    const j = said.result
    if (r.code !== 0 || !j || j.is_error || String(j.subtype ?? '').startsWith('error')) {
      const why = String((typeof j?.result === 'string' && j.result) || j?.errors?.[0] || r.stderr || (j ? j.subtype : r.stdout) || 'no message')
      if (login.billing === 'subscription' && (said.limited || /\b(hit|reached) your\b[^\n]*\blimit\b|\b(usage|session|weekly) limit\b|out of (extra )?usage/i.test(why))) throw planLimit('Claude plan', why, said.resetsAt)
      if (KEY_REFUSED.test(why) || /\/login\b|not logged in/i.test(why)) throw new ModelNotReady(login.billing === 'subscription' ? `Claude Code is no longer signed in. ${CLAUDE_SIGN_IN}` : `Claude Code's API key was refused: ${first(why)}`)
      throw new Error(`Claude Code failed: ${first(why)}`)
    }
    const answer = j.structured_output !== undefined && j.structured_output !== null ? { text: JSON.stringify(j.structured_output), json: j.structured_output } : { text: String(j.result ?? ''), json: tryParseJson(String(j.result ?? '')) }
    if (!answer.text.trim()) throw new Error('Claude Code gave an empty answer.')
    const usage = anthropicUsage(j.usage, j.total_cost_usd)
    return {
      ...answer, model: this.model, provider: this.name, tokensIn: usage?.tokensIn ?? 0, tokensOut: usage?.tokensOut ?? 0,
      // with a subscription its figure is what the API would have cost, which nobody pays
      ...(login.billing === 'subscription' ? { costUsd: 0, billing: 'plan' as const } : { costUsd: usage?.costUsd ?? 0 }),
      ...(j.usage?.cache_read_input_tokens ? { cachedTokens: Number(j.usage.cache_read_input_tokens) } : {}),
      ...(j.usage?.cache_creation_input_tokens ? { cacheWriteTokens: Number(j.usage.cache_creation_input_tokens) } : {}),
    }
  }
}

const DROPPED = new Set(['$schema', '$id', 'default', 'examples', 'title', 'format', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'uniqueItems'])
const KEPT = new Set(['type', 'description', 'enum', 'const', '$ref', 'required', 'additionalProperties'])

/**
 * The schema as Codex takes it: every object closed and every field asked for. A limit it does not know (a length, a
 * pattern) is left out, since the box checks the answer itself. Undefined when the schema says something that would change
 * its meaning, such as a field that may be missing: then the answer is asked for in words.
 */
export function strictSchema(schema: unknown): Record<string, unknown> | undefined {
  class Unfit extends Error {}
  const each = (o: any) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, walk(v)]))
  const walk = (s: any): Record<string, unknown> => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Unfit()
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(s)) {
      if (DROPPED.has(k)) continue
      if (k === 'properties' || k === '$defs' || k === 'definitions') out[k] = each(v)
      else if (k === 'items') out[k] = walk(v)
      else if (k === 'anyOf' && Array.isArray(v)) out[k] = v.map(walk)
      else if (KEPT.has(k)) out[k] = v
      else throw new Unfit()
    }
    if (!['type', 'enum', 'const', '$ref', 'anyOf'].some((k) => k in out)) throw new Unfit()
    if (out.type === 'object' || out.properties) {
      const names = Object.keys((out.properties ?? {}) as object)
      const required = new Set((out.required as string[] | undefined) ?? [])
      if (!names.length || names.some((n) => !required.has(n)) || (out.additionalProperties !== undefined && out.additionalProperties !== false)) throw new Unfit()
      out.additionalProperties = false
      out.required = names
    }
    return out
  }
  try {
    const out = walk(schema)
    return out.type === 'object' ? out : undefined
  } catch (e) {
    if (e instanceof Unfit) return undefined
    throw e
  }
}

/** The only things Codex may report in a step: thinking, its answer, its own notes. Everything else is a tool. */
const HARMLESS = new Set(['reasoning', 'agent_message', 'todo_list', 'error'])

/** The tool Codex used according to one line of `--json`, if any. */
export function codexTool(line: string): string | undefined {
  const j = tryParseJson(line) as { type?: string; item?: { type?: unknown } } | undefined
  if (!j?.type?.startsWith('item.')) return undefined
  const type = String(j.item?.type ?? 'something unknown')
  return HARMLESS.has(type) ? undefined : type
}

/** Everything Codex could act with, switched off by name. */
const CODEX_FEATURES = [
  'shell_tool', 'unified_exec', 'shell_snapshot', 'apply_patch_freeform', 'view_image', 'view_image_tool', 'js_repl', 'code_mode', 'code_mode_host', 'multi_agent',
  'multi_agent_v2', 'image_generation', 'web_search_request', 'web_search_cached', 'standalone_web_search', 'search_tool', 'sleep_tool', 'browser_use',
  'browser_use_external', 'browser_use_full_cdp_access', 'computer_use', 'in_app_browser', 'apps', 'plugins', 'hooks', 'memories', 'goals', 'tool_suggest',
]
/**
 * The settings that switch those off, for the features this Codex has. Newer versions stop at a name they do not know (older ones
 * let it pass), and a feature that is not there needs no switching off. Without a list every name is sent, as older versions want.
 */
export function codexSwitches(featureList: string): string[] {
  const known = new Set(featureList.split(/\r?\n/).map((l) => /^([a-z][a-z0-9_]*)\s+\S.*\s(true|false)\s*$/.exec(l)?.[1]).filter(Boolean))
  const off = CODEX_FEATURES.filter((f) => !known.size || known.has(f)).map((f) => `features.${f}=false`)
  // looking at pictures was a setting of its own before it became a feature
  if (!known.has('view_image')) off.push('tools.view_image=false')
  return off.flatMap((x) => ['-c', x])
}
const CODEX_NEEDS = ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--output-schema', '--json']
const CODEX_SIGN_IN = 'Open a terminal, run "codex login" and choose Sign in with ChatGPT.'

export class CodexModel extends LocalModel {
  readonly name = 'codex'
  readonly model = LOCAL_MODELS.codex
  readonly label = 'Codex on this computer'

  private switches?: { version: string; args: string[] }
  /** Asked again when Codex was updated while the app runs. */
  private async switchedOff(p: { file: string; args: string[] }, signal?: AbortSignal): Promise<string[]> {
    const run = (args: string[]) => runProcess(p.file, [...p.args, ...args], { timeoutMs: 30_000, env: this.env(), signal, tree: true })
    const version = first((await run(['--version'])).stdout)
    if (this.switches?.version !== version) {
      const l = await run(['features', 'list'])
      const args = codexSwitches(l.code === 0 ? l.stdout : '')
      if (l.code !== 0) return args
      this.switches = { version, args }
    }
    return this.switches.args
  }

  /** Never an API key: `codex exec` would take one from the environment even when it is signed in with ChatGPT. */
  private env(): NodeJS.ProcessEnv {
    return childEnv(this.o.env ?? process.env, [/^CODEX_HOME$/i, ...(this.o.codex?.passEnv ?? [])])
  }

  private program() {
    const env = this.env()
    const exe = this.o.codex?.command ? findExecutable(this.o.codex.command, env) : findCodex(env)
    if (!exe) return undefined
    const direct = behindShim(exe)
    return { file: direct?.file ?? exe, args: [...(direct?.args ?? []), ...(this.o.codex?.prefixArgs ?? [])], shell: !direct }
  }

  /** The sentence that says why no call can be made now. */
  private async blocked(p: { file: string; args: string[] }, signal?: AbortSignal): Promise<string | undefined> {
    const l = await runProcess(p.file, [...p.args, 'login', 'status'], { timeoutMs: this.o.statusMs ?? STATUS_MS, env: this.env(), signal, tree: true })
    if (silent(l)) return noAnswer('Codex')
    const said = first(l.stdout || l.stderr)
    if (l.code !== 0 || /not logged|no auth/i.test(said)) return CODEX_SIGN_IN
    const { billing } = codexLogin(said)
    if (billing === 'api-key') return 'Codex is signed in with an API key: run "codex logout" in a terminal, then "codex login", and choose Sign in with ChatGPT.'
    return billing === 'subscription' ? undefined : CODEX_SIGN_IN
  }

  async check(): Promise<LocalReadiness> {
    const p = this.program()
    if (!p) return this.is(false, 'Install the Codex CLI (developers.openai.com/codex), then run "codex login" in a terminal and choose Sign in with ChatGPT.')
    const run = (args: string[]) => runProcess(p.file, [...p.args, ...args], { timeoutMs: this.o.statusMs ?? STATUS_MS, env: this.env(), tree: true })
    const missing = await this.missingOptions(run, ['exec', '--help'], CODEX_NEEDS)
    if (!missing) return this.is(true, noAnswer('Codex'))
    if (missing.length) return this.is(true, 'This version of Codex is too old for workflows: update the Codex CLI.')
    return this.is(true, await this.blocked(p))
  }

  protected async ask(req: ModelRequest, dir: string, work: string): Promise<ModelResponse> {
    const p = this.program()
    if (!p) throw new ModelNotReady('Codex is not on this computer any more. Install it, or choose another way to run workflows in AI settings.')
    const blocked = await this.blocked(p, req.signal)
    req.signal?.throwIfAborted()
    if (blocked) throw new ModelNotReady(blocked === noAnswer('Codex') ? blocked : `Codex is not signed in with a ChatGPT account. ${blocked}`)

    const switches = await this.switchedOff(p, req.signal)
    req.signal?.throwIfAborted()

    const strict = strictSchema(req.schema)
    const schemaFile = join(dir, 'schema.json')
    if (strict) writeFileSync(schemaFile, JSON.stringify(strict))
    // a JSON string is also a TOML string, which is what -c takes
    const system = JSON.stringify(req.system ?? '')
    const byOption = !!req.system && !p.shell && system.length <= LONGEST_ARGUMENT
    const answerFile = join(dir, 'answer.txt')
    const model = this.o.settings.read().codexModel?.trim()
    const args = [
      ...p.args, 'exec', ...CODEX_NO_APPROVAL, '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--json', '-s', 'read-only', '-C', work, '-o', answerFile,
      ...switches, '-c', 'web_search=disabled', '-c', 'project_doc_max_bytes=0',
      ...(byOption ? ['-c', `developer_instructions=${system}`] : []), ...(strict ? ['--output-schema', schemaFile] : []), ...(model && model.toLowerCase() !== 'default' ? ['-m', model] : []), '-',
    ]
    let tool: string | undefined
    const r = await watched(p.file, args, {
      cwd: work, env: this.env(), signal: req.signal,
      stdin: (req.system && !byOption ? `${req.system}\n\n` : '') + req.prompt + (req.schema && !strict ? inWords(req.schema) : ''),
      eat: (line) => (tool ??= codexTool(line)),
    })
    if (tool) throw new ModelNotReady(`The answer of Codex was not used, because it tried to use a tool (${tool}). A workflow step may only ask a question.`)
    const said = readCodexRun(r.stdout)
    if (r.code !== 0) {
      const why = said.error || r.stderr || 'no message'
      if (/usage[ _]limit|out of credits|spend cap/i.test(why)) throw planLimit('ChatGPT plan', why)
      if (/\b401\b|not logged in|log ?in again|refresh token/i.test(why)) throw new ModelNotReady(`Codex is no longer signed in. ${CODEX_SIGN_IN}`)
      throw new Error(`Codex failed: ${first(codexFailure(r.stdout, r.stderr)) || 'no message'}`)
    }
    let text = said.message ?? ''
    try {
      text = readFileSync(answerFile, 'utf8') || text
    } catch {
      /* the last message in the events is the same text */
    }
    if (!text.trim()) throw new Error('Codex gave an empty answer.')
    return { text, json: tryParseJson(text), model: this.model, provider: this.name, tokensIn: said.usage?.tokensIn ?? 0, tokensOut: said.usage?.tokensOut ?? 0, costUsd: 0, billing: 'plan' }
  }
}

/** Runs a program and reads its lines as they come. The first line that `eat` finds a problem in ends it and all it started. */
async function watched(file: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; stdin: string; signal?: AbortSignal; eat: (line: string) => string | undefined }) {
  const stop = new AbortController()
  let rest = ''
  const eat = (line: string) => {
    if (line.trim() && !stop.signal.aborted && o.eat(line)) stop.abort()
  }
  const r = await runProcess(file, args, {
    cwd: o.cwd, env: o.env, stdin: o.stdin, tree: true, signal: o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal,
    onStdout: (d) => {
      const lines = (rest + d).split(/\r?\n/)
      rest = lines.pop() ?? ''
      lines.forEach(eat)
    },
  })
  eat(rest)
  o.signal?.throwIfAborted()
  return r
}

/** The programs on this computer as models for workflow runs, sharing one line. */
export class LocalModels {
  readonly providers: [ClaudeCodeModel, CodexModel]
  private cache?: { at: number; value: Promise<LocalReadiness[]> }
  constructor(o: LocalModelOptions) {
    const line = new TurnLine(() => o.settings.read().localAtOnce ?? 2)
    this.providers = [new ClaudeCodeModel(o, line), new CodexModel(o, line)]
  }

  /** The names a step can use for them. Starts nothing, so it does not say whether they are ready. */
  get names(): string[] {
    return this.providers.map((p) => p.model)
  }

  /** Which of them can answer now. Starts programs, so it is kept for 20 seconds; it never asks a question. */
  readiness(fresh = false): Promise<LocalReadiness[]> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 20_000) return this.cache.value
    const value = Promise.all(this.providers.map((p) => p.check()))
    this.cache = { at: Date.now(), value }
    value.catch(() => (this.cache = undefined))
    return value
  }
}
