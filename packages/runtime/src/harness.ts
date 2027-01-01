import { interrupt } from '@langchain/langgraph'
import { createHmac } from 'node:crypto'
import { getPath, isPath, isPortResult, isStandInModel, modelRequestTarget, modelsInSpec, portsOf, stableHash, stableStringify, type ComponentDef, type ComponentRegistry, type ModelPolicy, type NodeIR } from '@ap/core'
import type {
  BudgetGuard, Clock, ComponentContext, ConnectionFactory, Database, Documents, EventSink, Http, HumanAnswer, Model, PolicyEngine,
  CustomerPin, PromptStore, ResolvedPrompt, TenantToolResolver, Tool, ToolServiceFactories, ToolServices, ReviewContext, ReviewTerms, TuningSnapshot, WaitingContext, WaitOutcome, CalledResult,
} from '@ap/ports'
import { renderTemplate, newId, HARNESS_SETTINGS, kindInfo, parseDuration, untilAborted, paidOf } from '@ap/core'
import { addressesOf, spentBelow, endWait, executionKey, hasRedaction, lostResult, MAX_MODEL_FILE_BYTES, type ModelFile, messageKey, messagePayload, openWait, privateValues, readWait, recording, scopedDocuments, waitId, writeMessage } from '@ap/ports'
import { CallBroker, RunTracker, type ReplayPlan, type RunLeft } from './calls.ts'
import { isFirst } from './compile.ts'
import { InputError, LoopExceeded, PolicyBlocked, RetryWithFeedback, RetryLater, isFatal, FatalError } from './errors.ts'

export interface HarnessDeps {
  executionKey?: Buffer
  registry: ComponentRegistry
  sink: EventSink
  prompts: PromptStore
  model: Model
  documents: Documents
  tools: Map<string, Tool>
  connections: ConnectionFactory
  budgets: BudgetGuard
  policy: PolicyEngine
  /** Optional per-tenant tool resolver (e.g. tenant-isolated MCP servers). */
  tenantTools?: TenantToolResolver
  /** Services a tool may use (see `ToolServices` in ports). */
  toolServices?: ToolServiceFactories
  /** Starts a run of another workflow for a box, once per visit however often it is asked. The engine gives it. */
  startCalled?: (o: { workflow: string; input: unknown; nodeId: string; visit: number; waitId?: string; left?: RunLeft }) => Promise<string>
  /** The time deadlines are counted from and compared with. Tests pass their own. */
  clock?: Clock
}

export interface RunEnv {
  tenantId: string
  runId: string
  workflow: string
  db: Database
  customer?: string
  /** The assistant service started this run as a turn of a conversation, or it replays such a run. */
  chatTurn?: boolean
  /** The versions of the customer's texts and the values this run started with. */
  customerPin?: CustomerPin
  /** Not a live run: a missing customer value stops the box in old prompt texts too (see `PromptStore.resolve`). */
  strict?: boolean
  /** `live` or `staging`: picks the column of the Connections screen. */
  environment: string
  tuning: TuningSnapshot
  tracker: RunTracker
  broker: CallBroker
  replay?: ReplayPlan
  /** Prompt texts a person tries in this run, by key. Never set for a live run. */
  triedPrompts?: Record<string, string>
  /** Aborted when this pass no longer holds the run: stop, and record nothing more. */
  signal?: AbortSignal
  /** Throws when the run has been cancelled, so a late answer is never recorded. */
  checkCancelled?: () => Promise<void>
  /** Set inside a for-each that runs items at once: nothing there can pause the run. */
  noPause?: boolean
  /** Lets go of the run until it is answered. The graph gives it, so a pause belongs to its own run where no async context exists (a browser). */
  pause?: (value: unknown) => unknown
  /** Ids of review boxes, to tell whether a person looked at this run. */
  reviewIds: string[]
  /** Boxes that send an email whose reply a later box waits for. */
  asking: Set<string>
}

const reviewIdOf = (runId: string, nodeId: string, visit: number) => `rev_${runId}_${nodeId}_${visit}`

export interface BoxResult {
  output: unknown
  port: string
}

const pause = (env: RunEnv, value: unknown) => (env.pause ?? interrupt)(value)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A wait between `retry_for` rounds up to this long happens in place; a longer one ends the pass and the queue starts the run again later. */
export const RETRY_IN_PLACE_MS = 10_000
/** `retry_every` when only `retry_for` is given: a tenth of it, at least 5 seconds and at most 5 minutes. */
export const defaultRetryEvery = (forMs: number) => Math.min(300_000, Math.max(5_000, Math.round(forMs / 10)))
const words = (ms: number) => (ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : ms % 3600_000 === 0 ? `${ms / 3600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.round(ms / 1000)}s`)

/**
 * The time one try of a box may take. It stands still while the box waits in line for a model, so a box is not failed for
 * work that had not begun.
 */
export class BoxClock {
  private timer?: ReturnType<typeof setTimeout>
  private since = 0
  private waits = 0
  private state: 'new' | 'going' | 'over' = 'new'
  constructor(private leftMs: number, private onOver: () => void) {}
  start() {
    if (this.state !== 'new') return
    this.state = 'going'
    this.go()
  }
  /** Several calls of one box may wait at once: the clock goes on when none does. */
  readonly waiting = (on: boolean) => {
    if (on) {
      if (this.waits++ === 0 && this.timer) {
        clearTimeout(this.timer)
        this.timer = undefined
        this.leftMs -= Date.now() - this.since
      }
    } else if (--this.waits === 0) this.go()
  }
  end() {
    this.state = 'over'
    clearTimeout(this.timer)
  }
  private go() {
    if (this.state !== 'going' || this.waits > 0 || this.timer) return
    this.since = Date.now()
    this.timer = setTimeout(this.onOver, Math.max(0, this.leftMs))
  }
}

/**
 * One try of a box within its time. Over that, the try's signal fires and its answer is left behind. A box that
 * may have to wait for a process (`queues`) starts the time itself, so the wait in line is not counted against it.
 */
function withTimeout<T>(run: (started: () => void) => Promise<T>, queues: boolean, clock: BoxClock, signal: AbortSignal): Promise<T> {
  const p = run(() => clock.start())
  if (!queues) clock.start()
  return untilAborted(p, signal).finally(() => clock.end())
}

/** The box's view of the file store: nothing is read or written once its try is over. */
function guarded(docs: Documents, signal: AbortSignal): Documents {
  const live = <T>(run: () => Promise<T>) => {
    signal.throwIfAborted()
    return run()
  }
  const q = <A extends unknown[], T>(f: (...args: A) => Promise<T>) => (...args: A) => quiet(f(...args))
  return {
    put: q(async (key, data, meta) => live(() => docs.put(key, data, meta))),
    get: q(async (key) => live(() => docs.get(key))),
    exists: q(async (key) => live(() => docs.exists(key))),
    list: q(async (prefix) => live(() => docs.list(prefix))),
    delete: q(async (key) => live(() => docs.delete(key))),
  }
}

/** The files of a question with their content, from the storage of this run's workspace only (`docs` refuses any other key). */
async function loadFiles(docs: Documents, files: ModelFile[]): Promise<ModelFile[]> {
  let size = 0
  const out: ModelFile[] = []
  for (const { ref, filename } of files) {
    const doc = await docs.get(ref)
    if (!doc) throw new Error(`file ${ref} not found`)
    size += doc.data.byteLength
    if (size > MAX_MODEL_FILE_BYTES) throw new FatalError(`${filename} is too large for a model to read (at most ${MAX_MODEL_FILE_BYTES / 1024 / 1024} MB).`, 'file_too_large')
    out.push({ ref, filename, data: doc.data })
  }
  return out
}

/**
 * What the box gets back from `ctx`. A box may start several calls and wait for them one by one, or not wait at all;
 * when its try is stopped they all fail at once, and a failure nobody has started waiting for yet would end the
 * process. The box still gets the same failure when it does wait.
 */
function quiet<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {})
  return p
}

/**
 * How much of a prompt is a stored prompt's text before its first {{placeholder}}: the part that is the same on every
 * run, and so the part worth a provider's prompt cache.
 */
function fixedOpening(prompt: string, used: ResolvedPrompt[]): number {
  let chars = 0
  for (const { template } of used) {
    const opening = template.split('{{')[0]
    if (opening.length > chars && prompt.startsWith(opening)) chars = opening.length
  }
  return chars
}

/** A statement that asks for data (comments and brackets before the first word are skipped). */
const isSqlRead =(sql: string) => /^(?:\s|\(|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:select|with|show)\b/i.test(sql)

function globMatch(glob: string, name: string): boolean {
  return new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$').test(name)
}

/**
 * The steps wrapped around every box: resolve the component, check input, build the context,
 * run, check output, retry with feedback, record. Components do none of this themselves.
 */
export class Harness {
  constructor(private deps: HarnessDeps) {}

  /** Where run events are written (the graph writes the for-each events through it). */
  get sink(): EventSink {
    return this.deps.sink
  }

  get executionKey(): Buffer | undefined {
    return this.deps.executionKey
  }

  mapInput(node: NodeIR, comp: ComponentDef, root: Record<string, unknown>): unknown {
    if (comp.kind === 'trigger') return root.request
    const out: Record<string, unknown> = {}
    for (const [field, src] of Object.entries(node.in)) {
      if (isFirst(src)) out[field] = src.first.map((p) => (isPath(p) ? getPath(root, p) : p)).find((v) => v !== undefined && v !== null)
      else out[field] = isPath(src) ? getPath(root, src) : src
    }
    return out
  }

  /** `place`: the item of a for-each this visit is for, or undefined outside one. An approval counts only for its own place. */
  async runBox(env: RunEnv, nodeId: string, node: NodeIR, visit: number, root: Record<string, unknown>, baseConfig: any, place?: string): Promise<BoxResult> {
    env.signal?.throwIfAborted()
    const d = this.deps
    const comp = d.registry.get(node.use)
    if (!comp) throw new FatalError(`component "${node.use}" is not in the library`, 'no_component')
    const ids = { tenantId: env.tenantId, runId: env.runId }
    const started = Date.now()
    const tuning = env.tuning.nodeConfig[nodeId] ?? {}
    const config = comp.config.parse({ ...baseConfig, ...tuning })
    // harness settings work on every box; the component does not have to list them. Explicit values (workflow, then tuning) win over a component default.
    const explicit: Record<string, unknown> = {}
    for (const k of HARNESS_SETTINGS) {
      const v = tuning[k] ?? node.config[k] ?? (config as any)[k]
      if (v !== undefined) explicit[k] = v
    }
    const tries = Math.max(1, Number(explicit.tries ?? kindInfo(comp.kind).tries))
    const timeoutSec = Number(explicit.timeout ?? 120)
    const onFail = String(explicit.on_fail ?? 'stop')
    // retry_for: after its tries fail, the box gets more rounds until this much time has passed since it first started.
    // A replay answers outside calls from the record, so waiting would change nothing there.
    const retryFor = env.replay ? undefined : parseDuration(explicit.retry_for)
    const retryEvery = retryFor ? parseDuration(explicit.retry_every) ?? defaultRetryEvery(retryFor) : 0
    // an earlier pass of this run may have tried this box already and asked to be started again later
    const [prior] = retryFor ? await env.db.query('select status, attempt, started_at from node_runs where run_id = $1 and node_id = $2 and visit = $3', [env.runId, nodeId, visit]) : []
    // (`retrying`), or a worker may have died in the middle of one (`running`): either way the attempts and the retry_for
    // window carry on from there, so a crash never gives the box a fresh window
    const resumed = prior?.status === 'retrying' || prior?.status === 'running'
    const firstStarted = resumed && prior.started_at ? new Date(prior.started_at).getTime() : started
    const before = resumed ? Number(prior.attempt ?? 0) : 0
    if (prior?.status === 'retrying') {
      // started again before its time (a worker died after the pass ended and the queue gave the message out again):
      // do not try early, ask for the same time again (the queue's dedupe key keeps one start for it)
      const [next] = await env.db.query(`select data->>'at' as at from events where run_id = $1 and node_id = $2 and type = 'node.retry_scheduled' and (data->>'visit')::int = $3 order by seq desc limit 1`, [env.runId, nodeId, visit])
      const at = next?.at ? new Date(next.at).getTime() : 0
      if (at > Date.now() + 1000) throw new RetryLater(`box "${nodeId}" will try again at ${new Date(at).toISOString()}`, new Date(at), nodeId)
    }

    await d.sink.write({ ...ids, type: 'node.started', nodeId, key: `${nodeId}:${visit}:started`, data: { visit, use: node.use } })
    // a resumed box keeps its attempt count while it runs, so a crash in this pass does not reset it
    await this.upsertNodeRun(env, nodeId, visit, { status: 'running', started: new Date(started), ...(before ? { attempt: before } : {}) })
    await env.tracker.add({ steps: 1 }, nodeId)

    const rawInput = this.mapInput(node, comp, root)
    const recorded = env.replay?.source.recordedEmail
    if (env.replay && recorded?.nodeId !== nodeId && hasRedaction(rawInput)) {
      const message = 'Cannot replay this box because it needs a redacted historical value.'
      await this.fail(env, nodeId, visit, rawInput, message, started)
      throw new FatalError(message, 'replay_miss')
    }
    // a box in its own process checks its input there, with its real shapes; a parse here only feeds the policy rules
    const parsedIn = comp.input.safeParse(rawInput)
    if (!parsedIn.success && !comp.isolated) {
      const msg = `input is not valid: ${parsedIn.error.issues.map((i) => `${i.path.join('.') || 'input'} ${i.message}`).join('; ')}`
      await this.fail(env, nodeId, visit, rawInput, msg, started)
      throw new InputError(`box "${nodeId}": ${msg}`)
    }
    const input = parsedIn.success && !comp.isolated ? parsedIn.data : rawInput

    if (kindInfo(comp.kind).writes) await this.checkPolicy(env, nodeId, node.use, visit, parsedIn.success ? parsedIn.data : rawInput, rawInput, place)

    const feedback: string[] = []
    const used: ResolvedPrompt[] = []
    let lastError: unknown
    let success: { output: unknown; port: string; attempt: number } | undefined
    let attempt = before
    rounds: for (;;) {
      for (let i = 1; i <= tries; i++) {
        attempt++
        const own = new AbortController()
        const signal = env.signal ? AbortSignal.any([env.signal, own.signal]) : own.signal
        try {
          const clock = new BoxClock(timeoutSec * 1000, () => own.abort(new Error(`box "${nodeId}" took longer than ${timeoutSec}s`)))
          const ctx = this.buildContext(env, nodeId, visit, attempt, feedback, used, comp, config, signal, clock.waiting)
          const result = recorded?.nodeId === nodeId ? recorded.output : await withTimeout((started) => comp.run({ input, config, ctx, ...(comp.isolated ? { checked: true, started } : {}) }), !!comp.isolated, clock, signal)
          const exits = portsOf(comp, config, node.in)
          let port = 'default'
          let rawOut: unknown = result
          if (isPortResult(result)) {
            port = result.$port
            rawOut = result.output
          } else if (exits?.length && !exits.includes('default')) {
            throw new FatalError(`box "${nodeId}" (${node.use}) must leave through one of: ${exits.join(', ')}`, 'no_port')
          }
          if (exits?.length && !exits.includes(port)) throw new FatalError(`box "${nodeId}" left through unknown exit "${port}"`, 'bad_port')
          const parsedOut = comp.isolated ? { success: true as const, data: rawOut } : comp.output.safeParse(rawOut)
          if (!parsedOut.success) {
            throw new RetryWithFeedback(`The answer did not match the required shape: ${parsedOut.error.issues.map((i) => `${i.path.join('.') || 'answer'} ${i.message}`).join('; ')}`)
          }
          success = { output: parsedOut.data, port, attempt }
          break rounds
        } catch (e) {
          if (isGraphInterruptError(e)) throw e
          env.signal?.throwIfAborted()
          await env.broker.settle(signal)
          // the box's own process found the input wrong: recorded and thrown as when it is found here, and not tried again
          if (comp.isolated && (e as { badInput?: boolean }).badInput) {
            await this.fail(env, nodeId, visit, input, String((e as Error).message), started, { attempt, prompts: used })
            throw new InputError(`box "${nodeId}": ${(e as Error).message}`)
          }
          if (isFatal(e)) {
            await this.fail(env, nodeId, visit, input, String((e as Error).message), started, { attempt, prompts: used })
            throw e
          }
          lastError = e
          // the same try would fail the same way (an input too large for the model); `on_fail` still decides what follows
          if ((e as { noRetry?: boolean })?.noRetry) break rounds
          const msg = String((e as Error).message ?? e)
          if (i < tries) {
            feedback.push(msg)
            await d.sink.write({ ...ids, type: 'node.retried', nodeId, data: { visit, attempt, error: msg } })
          }
        } finally {
          // whatever the try left running is stopped too, and written down as stopped before the run goes on
          own.abort(new Error(`box "${nodeId}": this try is over`))
          await env.broker.settle(signal)
        }
      }
      // the tries of this round failed: wait and go again while retry_for lasts
      if (!retryFor) break
      const at = Date.now() + retryEvery
      if (at - firstStarted > retryFor) break
      const msg = String((lastError as Error)?.message ?? lastError)
      feedback.push(msg)
      await d.sink.write({ ...ids, type: 'node.retry_scheduled', nodeId, data: { visit, attempt, error: msg, at: new Date(at).toISOString(), until: new Date(firstStarted + retryFor).toISOString() } })
      if (retryEvery <= RETRY_IN_PLACE_MS) {
        await sleep(retryEvery)
        continue
      }
      // a long wait does not hold a worker: the run stops here and the queue starts it again at `at`, from its checkpoint
      await this.upsertNodeRun(env, nodeId, visit, { status: 'retrying', input, error: msg, attempt, ms: Date.now() - started })
      throw new RetryLater(`box "${nodeId}" will try again at ${new Date(at).toISOString()}: ${msg}`, new Date(at), nodeId)
    }
    // Bookkeeping happens outside the try above: a database error here is not the box's fault and must not run the box again.
    await env.checkCancelled?.()
    env.signal?.throwIfAborted()
    if (success) {
      const ms = Date.now() - started
      await d.sink.write({
        ...ids, type: 'node.finished', nodeId, key: `${nodeId}:${visit}:finished`,
        data: { visit, port: success.port, output: success.output, ms, attempts: success.attempt, prompts: used },
      })
      const done = { status: 'ok', input, output: success.output, port: success.port, ms, attempt: success.attempt, prompts: used, finished: new Date() }
      if (comp.kind === 'review' && !env.replay) {
        // what was approved is written together with what the box gave out, so an Action never sees one without the other
        const given = success.output
        await env.db.transaction(async (tx) => {
          await this.upsertNodeRun(env, nodeId, visit, done, tx)
          await tx.query(`update reviews set approved_print = $2, item_place = $3 where id = $1 and status = 'answered' and answer->>'decision' = 'approved'`,
            [reviewIdOf(env.runId, nodeId, visit), this.approvalPrint(env, given && typeof given === 'object' && 'data' in given ? given.data : given), place ?? null])
        })
      } else if (env.asking.has(nodeId) && !env.replay) {
        await env.db.transaction(async (tx) => {
          await this.upsertNodeRun(env, nodeId, visit, done, tx)
          await this.recordSent(tx, env, nodeId, visit, input as Record<string, unknown>, success.output as Record<string, unknown> | null)
        })
      } else await this.upsertNodeRun(env, nodeId, visit, done)
      return { output: success.output, port: success.port }
    }
    const msg = String((lastError as Error)?.message ?? lastError)
    await this.fail(env, nodeId, visit, input, msg, started, { attempt, prompts: used })
    if (onFail === 'skip') {
      return { output: null, port: 'default' }
    }
    const over = retryFor ? ` over ${words(retryFor)} (retry_for)` : ''
    throw new FatalError(`box "${nodeId}" failed after ${attempt} ${attempt === 1 ? 'try' : 'tries'}${over}: ${msg}`, 'box_failed')
  }

  /** An email went out and the run will wait for its reply: who was asked, and by which message the reply is known. */
  private async recordSent(tx: Database, env: RunEnv, nodeId: string, visit: number, input: Record<string, unknown>, output: Record<string, unknown> | null) {
    if (typeof output?.messageId !== 'string') return
    await writeMessage(tx, {
      tenantId: env.tenantId, key: messageKey('out', output.messageId), runId: env.runId, nodeId, visit, direction: 'out', outcome: 'sent',
      ...(typeof output.threadId === 'string' ? { thread: output.threadId } : {}),
      payload: { messageId: output.messageId, to: addressesOf(input.to).join(', '), subject: String(input.subject ?? ''), body: String(input.text ?? input.body ?? '') },
    }, this.deps.executionKey)
  }

  private async fail(env: RunEnv, nodeId: string, visit: number, input: unknown, error: string, started: number, tried: { attempt?: number; prompts?: ResolvedPrompt[] } = {}) {
    await this.deps.sink.write({ tenantId: env.tenantId, runId: env.runId, type: 'node.failed', nodeId, key: `${nodeId}:${visit}:failed:${stableHash(error)}`, data: { visit, error } })
    await this.upsertNodeRun(env, nodeId, visit, { status: 'failed', input, error, ms: Date.now() - started, finished: new Date(), ...tried })
  }

  private async upsertNodeRun(
    env: RunEnv, nodeId: string, visit: number,
    p: { status: string; started?: Date; finished?: Date; input?: unknown; output?: unknown; error?: string; port?: string; ms?: number; attempt?: number; prompts?: ResolvedPrompt[] },
    db: Database = env.db,
  ) {
    const safe = await recording(db, env.tenantId)
    const versions = (p.prompts ?? []).flatMap((x) => x.versions)
    const displayedIn = p.input === undefined ? null : safe.json(p.input)
    const displayedOut = p.output === undefined ? null : safe.json(p.output)
    const privateIn = p.input === undefined ? null : privateValues([env.tenantId, env.runId, nodeId, String(visit), 'input'], p.input, displayedIn!, this.deps.executionKey)
    const privateOut = p.output === undefined ? null : privateValues([env.tenantId, env.runId, nodeId, String(visit), 'output'], p.output, displayedOut!, this.deps.executionKey)
    await db.query(
      `insert into node_runs (id, tenant_id, run_id, node_id, visit, attempt, status, input, output, private_input, private_output, error, port, started_at, finished_at, ms, prompt_versions)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)
       on conflict (run_id, node_id, visit) do update set status = excluded.status, attempt = excluded.attempt,
         input = coalesce(excluded.input, node_runs.input), output = coalesce(excluded.output, node_runs.output),
         private_input = coalesce(excluded.private_input, node_runs.private_input), private_output = coalesce(excluded.private_output, node_runs.private_output),
         error = excluded.error, port = coalesce(excluded.port, node_runs.port),
         finished_at = coalesce(excluded.finished_at, node_runs.finished_at), ms = coalesce(excluded.ms, node_runs.ms),
         prompt_versions = coalesce(excluded.prompt_versions, node_runs.prompt_versions)`,
      [
        newId('nr'), env.tenantId, env.runId, nodeId, visit, p.attempt ?? 1, p.status,
        displayedIn, displayedOut, privateIn, privateOut,
        p.error ? safe.text(p.error) : null, p.port ?? null, p.started ?? null, p.finished ?? null, p.ms ?? null,
        versions.length ? safe.json(versions) : null,
      ],
    )
    if (p.status === 'ok' || p.status === 'failed') {
      // tokens and cost for this box come from its call events
      const rows = await db.query(
        `select coalesce(sum((data->>'tokensIn')::int),0)::int as tin, coalesce(sum((data->>'tokensOut')::int),0)::int as tout,
                coalesce(sum((data->>'costUsd')::float),0)::float as cost,
                coalesce(sum((data->'output'->>'cachedTokens')::int) filter (where type = 'call.model'),0)::int as tread,
                coalesce(sum((data->'output'->>'cacheWriteTokens')::int) filter (where type = 'call.model'),0)::int as twritten,
                max(coalesce(data->'output'->>'model', data->'input'->>'runWith', data->>'name')) filter (where type = 'call.model') as model
         from events where run_id = $1 and node_id = $2 and type like 'call.%' and (data->>'visit')::int = $3`,
        [env.runId, nodeId, visit],
      )
      const r = rows[0]
      await db.query('update node_runs set tokens_in = $1, tokens_out = $2, cost_usd = $3, model = $4, tokens_cached = $5, tokens_cache_write = $6 where run_id = $7 and node_id = $8 and visit = $9', [r.tin, r.tout, r.cost, r.model ?? null, r.tread, r.twritten, env.runId, nodeId, visit])
    }
  }

  /** `mapped` is the input as the workflow gave it: a component's schema can add defaults, which no person has seen. */
  private async checkPolicy(env: RunEnv, nodeId: string, use: string, visit: number, input: unknown, mapped: unknown, place?: string) {
    const rules = await this.deps.policy.rules(env.tenantId, env.workflow)
    for (const rule of rules) {
      if (!globMatch(rule.component, use)) continue
      // the path is into the box's input: `order.total` and `$.order.total` mean the same
      const raw = getPath(input, rule.when.path.startsWith('$') ? rule.when.path : '$.' + rule.when.path)
      const v = typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw
      const hit =
        (rule.when.gt !== undefined && typeof v === 'number' && v > rule.when.gt) ||
        (rule.when.lt !== undefined && typeof v === 'number' && v < rule.when.lt) ||
        (rule.when.equals !== undefined && v === rule.when.equals)
      if (!hit) continue
      let why = ''
      if (rule.then === 'review') {
        const note = (data: Record<string, unknown>) => this.deps.sink.write({ tenantId: env.tenantId, runId: env.runId, type: 'policy.checked', nodeId, key: `policy:${nodeId}:${visit}:${rule.id}`, data: { visit, rule: rule.id, ...data } })
        // a replay changes nothing outside, and its approvals are answers from the record: it goes on and says so
        if (env.replay) { await note({ replayed: true }); continue }
        const a = await this.approval(env, mapped, place, rule.when.path)
        if (a.ok) { await note({ reviewId: a.reviewId, by: a.by, at: a.at }); continue }
        if (a.others) why = 'This was changed after it was approved, or it was never approved.'
      }
      const rules = rule.message ?? `policy ${rule.id}: ${use} blocked`
      const message = why ? `${rules.replace(/[.\s]+$/, '')}. ${why}` : rules
      await this.deps.sink.write({ tenantId: env.tenantId, runId: env.runId, type: 'policy.blocked', nodeId, data: { rule: rule.id, message } })
      throw new PolicyBlocked(message)
    }
  }

  /** A fingerprint of approved data. Keyed, because the data can be short enough to guess, and bound to the run. */
  private approvalPrint(env: RunEnv, data: unknown): string {
    return createHmac('sha256', this.deps.executionKey ?? executionKey()).update(JSON.stringify([env.tenantId, env.runId, stableStringify(data) ?? null])).digest('hex')
  }

  /**
   * Whether a person approved what this Action is about to do: an approved review of the same item whose data is the
   * Action's whole input or one of its fields. One plain value, such as a number, counts only as the field the rule looks at.
   * A review without a fingerprint (answered before there were any, or asked by a long-running agent) counts for the whole
   * run, as it always did. `others`: something was approved, but not this.
   */
  private async approval(env: RunEnv, mapped: unknown, place: string | undefined, path: string): Promise<{ ok: boolean; others: boolean; reviewId?: string; by?: string; at?: string }> {
    const rows = await env.db.query(`select id, approved_print, item_place, answered_by, answered_at from reviews where run_id = $1 and status = 'answered' and answer->>'decision' = 'approved' order by answered_at desc`, [env.runId])
    const field = path.replace(/^\$\.?/, '').split(/[.[]/)[0]
    const plain = (v: unknown) => v === null || typeof v !== 'object'
    const fields = mapped && typeof mapped === 'object' ? Object.entries(mapped).filter(([k, v]) => v !== undefined && (!plain(v) || k === field)).map(([, v]) => v) : []
    const prints = new Set([mapped, ...fields].map((v) => this.approvalPrint(env, v)))
    const hit = rows.find((r) => r.approved_print === null || (prints.has(r.approved_print) && (r.item_place ?? undefined) === place))
    return hit ? { ok: true, others: true, reviewId: hit.id, by: hit.answered_by ?? undefined, at: new Date(hit.answered_at).toISOString() } : { ok: false, others: rows.length > 0 }
  }

  private buildContext(env: RunEnv, nodeId: string, visit: number, attempt: number, feedback: string[], used: ResolvedPrompt[], comp: ComponentDef, config: unknown, signal: AbortSignal, onWait?: (waiting: boolean) => void): ComponentContext {
    const d = this.deps
    const ids = { tenantId: env.tenantId, runId: env.runId }
    const broker = env.broker
    const isAction = kindInfo(comp.kind).writes
    const replay = env.replay
    const docs = guarded(scopedDocuments(d.documents, env.tenantId), signal)
    const step = stableHash({ run: env.runId, node: nodeId, visit })
    const scope = { tenantId: env.tenantId, workflow: env.workflow, nodeId, customer: env.customer, environment: env.environment === 'live' ? 'live' as const : 'staging' as const, runId: env.runId, step }
    const services: ToolServices = {}
    for (const [k, make] of Object.entries(d.toolServices ?? {})) (services as any)[k] = (make as (s: typeof scope) => unknown)(scope)
    const toolDeps = { documents: docs, scope, signal, ...services }

    const model: Model = {
      generate: async (req) => {
        signal.throwIfAborted()
        await d.budgets.checkTenant(env.tenantId)
        const cfgModel = (config as Record<string, unknown> | undefined)?.model
        const own = cfgModel && typeof cfgModel === 'object' ? (cfgModel as ModelPolicy) : undefined
        const policy = req.policy ?? (own && req.model === modelRequestTarget(own).model ? own : undefined)
        // not part of what a replay matches on: it changes the price of a call, never its answer
        const cachePrefixChars = fixedOpening(req.prompt, used)
        // a stand-in is answered by what the deployment was set to run with, if anything
        const names = [req.model, ...(policy ? modelsInSpec(policy) : [])]
        const runWith = names.some(isStandInModel) ? env.tuning.runWith : undefined
        const withMeta = {
          ...req,
          ...(cachePrefixChars ? { cachePrefixChars } : {}),
          ...(policy ? { policy } : {}),
          meta: { ...req.meta, nodeId, tenantId: env.tenantId, customer: env.customer, attempt, runWith },
          signal,
          onWait,
        }
        const callName = policy ? `${policy.strategy}:${req.model}` : req.model
        const brokerInput = {
          model: req.model,
          ...(policy ? { policy } : {}),
          system: req.system,
          prompt: req.prompt,
          ...(req.files?.length ? { files: req.files.map(({ ref, filename }) => ({ ref, filename })) } : {}),
          schema: req.schema,
          temperature: req.temperature,
          ...(policy?.strategy === 'cascade' ? { attempt } : {}),
          // another model answers, so a recorded practice answer is not this call's answer
          ...(runWith ? { runWith } : {}),
        }
        return broker.call(nodeId, 'model', callName, brokerInput, async () => {
          // read here, so that a replay opens no file and the record holds none
          const files = req.files?.length ? { files: await loadFiles(docs, req.files) } : {}
          const r = await d.model.generate({ ...withMeta, ...files }).catch(async (e) => {
            // the models that answered were paid even though the call failed: the tenant's day counts it
            const paid = paidOf(e)
            if (paid) await d.budgets.record(env.tenantId, { costUsd: paid.costUsd, tokens: paid.tokensIn + paid.tokensOut }).catch(() => {})
            throw e
          })
          await d.budgets.record(env.tenantId, { costUsd: r.costUsd, tokens: r.tokensIn + r.tokensOut })
          return { output: r, costUsd: r.costUsd, tokensIn: r.tokensIn, tokensOut: r.tokensOut }
        }, { attempt, visit, signal })
      },
    }

    // in replay an Action never writes: a call that is not in the record gets a stand-in answer. With no recorded run at
    // all, a read gets none: the box would carry on with made-up data, so the read is a miss like any other box's.
    const standsIn = (read: boolean) => isAction && !!replay && !(read && replay.source.runId === null)
    const recordedDb = (name: string, inner: Database): Database => {
      const rec = (op: 'query' | 'exec', sql: string, params?: unknown[]) => {
        const noop = standsIn(isSqlRead(sql)) ? () => [] as any[] : undefined
        return broker.call<any[]>(nodeId, 'connection', `${name}.${op}`, { sql, params }, async () => ({ output: op === 'query' ? await inner.query(sql, params) : (await inner.exec(sql), []) }), { attempt, visit, noop, signal })
      }
      return {
        query: (sql, params) => rec('query', sql, params),
        exec: async (sql) => { await rec('exec', sql) },
        transaction: () => { throw new Error('transactions are not available on a connection handed to a box') },
      }
    }
    const recordedHttp = (name: string, inner: Http): Http => ({
      request: (req) =>
        broker.call(nodeId, 'http', `${name}.${req.method}`, { url: req.url, body: req.body, idempotencyKey: req.idempotencyKey }, async () => ({ output: await inner.request({ ...req, signal }) }), {
          attempt,
          visit,
          signal,
          noop: standsIn(/^(get|head)$/i.test(req.method)) ? () => ({ status: 202, headers: {}, body: { dryRun: true } }) : undefined,
        }),
    })

    // scoped credentials: a box may only use the connections its component declares
    const allow = (name: string) => {
      const ok = (comp.connections ?? []).map((c) => (c.startsWith('config.') ? String((config as any)?.[c.slice(7)] ?? '') : c))
      if (!ok.includes('*') && !ok.includes(name)) throw new FatalError(`box "${nodeId}" (${comp.name}) is not allowed to use connection "${name}"`, 'connection_not_allowed')
    }

    const ctx: ComponentContext = {
      runId: env.runId, tenantId: env.tenantId, nodeId, attempt, feedback: [...feedback], customer: env.customer, chatTurn: !!env.chatTurn, signal,
      idempotencyKey: step,
      dryRun: !!replay,
      model,
      documents: docs,
      prompt: async (key, vars = {}) => {
        signal.throwIfAborted()
        let rp: ResolvedPrompt
        const rec = replay && !replay.useBundlePrompts && !replay.promptTexts?.[key] ? replay.source.prompts.get(`${nodeId}|${key}`) : undefined
        if (rec && hasRedaction(rec.template)) throw new FatalError('Cannot replay a redacted prompt.', 'replay_miss')
        if (rec) rp = { ...rec, text: renderTemplate(rec.template, vars) }
        else {
          rp = await d.prompts.resolve({
            tenantId: env.tenantId, key, vars, customer: env.customer, customerPin: env.customerPin, strict: env.strict, workflow: env.workflow, nodeId,
            pinnedVersionId: env.tuning.prompts[key], overrideText: env.triedPrompts?.[key],
          })
        }
        signal.throwIfAborted()
        if (!used.some((u) => u.key === key)) used.push(rp)
        if (rp.memoryIds.length && !replay) await d.sink.write({ ...ids, type: 'memory.used', nodeId, data: { visit, key, memoryIds: rp.memoryIds } })
        return rp
      },
      tools: {
        call: async <T>(name: string, input: unknown) => {
          signal.throwIfAborted()
          const okTools = comp.tools ?? []
          if (!okTools.includes('*') && !okTools.includes(name)) throw new FatalError(`box "${nodeId}" (${comp.name}) is not allowed to use tool "${name}"`, 'tool_not_allowed')
          const tool = d.tools.get(name) ?? (await d.tenantTools?.(env.tenantId, name))
          if (!tool) throw new FatalError(`tool "${name}" does not exist`, 'no_tool')
          // a long tool (a coding agent on a local runner) can write progress events into the run log while it works
          const emit = async (data: Record<string, unknown>) => {
            if (!signal.aborted) await d.sink.write({ ...ids, type: 'runner.event', nodeId, data: { visit, tool: name, ...data } })
          }
          const noop = tool.standIn && (standsIn(!!tool.standIn.read) || (tool.standIn.anyBox && !!replay)) ? () => tool.standIn!.answer as T : undefined
          return broker.call<T>(nodeId, 'tool', name, input, async () => ({ output: (await tool.call(input, { ...toolDeps, model, emit })) as T }), { attempt, visit, noop, signal })
        },
      },
      connections: {
        database: async (name) => {
          signal.throwIfAborted()
          allow(name)
          if (replay) return recordedDb(name, { query: async () => { throw new Error('replay never reads a database') }, exec: async () => {}, transaction: async () => { throw new Error('n/a') } } as Database)
          return recordedDb(name, await d.connections.database(env.tenantId, name, env.environment))
        },
        http: async (name) => {
          signal.throwIfAborted()
          allow(name)
          if (replay) return recordedHttp(name, { request: async () => { throw new Error('replay never calls out') } })
          return recordedHttp(name, await d.connections.http(env.tenantId, name, env.environment))
        },
      },
      askHuman: async (payload) => {
        signal.throwIfAborted()
        return this.askHuman(env, nodeId, visit, payload)
      },
    }
    // not part of what a client's box gets: the kind is the library's own (see KIND_INFO)
    const mine = !d.registry.owns(comp.name)
    const waiting: Partial<WaitingContext & ReviewContext> = mine && comp.kind === 'wait' ? { wait: (o) => quiet(this.wait(env, nodeId, visit, o)), runWorkflow: (o) => quiet(this.runWorkflow(env, nodeId, visit, o)) }
      : mine && comp.kind === 'review' ? { askPeople: (payload, terms) => quiet(this.askHuman(env, nodeId, visit, payload, terms)) } : {}

    const { prompt, askHuman } = ctx
    const { database, http } = ctx.connections
    const call = ctx.tools.call
    const generate = model.generate
    return {
      ...ctx,
      ...waiting,
      model: { generate: (req) => quiet(generate(req)) },
      prompt: (key, vars) => quiet(prompt(key, vars)),
      askHuman: (payload) => quiet(askHuman(payload)),
      tools: { call: <T>(name: string, input: unknown) => quiet(call<T>(name, input)) },
      connections: {
        database: (name) => quiet(database(name).then((db): Database => ({ ...db, query: (sql, params) => quiet(db.query(sql, params)), exec: (sql) => quiet(db.exec(sql)) }))),
        http: (name) => quiet(http(name).then((h): Http => ({ request: (req) => quiet(h.request(req)) }))),
      },
    }
  }

  /**
   * Lets go of the run until the wait is over. The box runs from its beginning again when the run is woken, so this is
   * called again then, and finds the row it wrote. What a wake-up brings along is never used: only the row counts.
   */
  private async wait(env: RunEnv, nodeId: string, visit: number, o: Parameters<WaitingContext['wait']>[0] & { begin?: (waitId: string) => Promise<void> }): Promise<WaitOutcome> {
    const ids = { tenantId: env.tenantId, runId: env.runId }
    const ended = (id: string | undefined, w: WaitOutcome) =>
      this.deps.sink.write({ ...ids, type: 'wait.ended', nodeId, key: `wait:${nodeId}:${visit}:ended`, data: { ...(id ? { waitId: id } : { replayed: true }), visit, kind: o.kind, state: w.state, until: w.until, result: w.result } })
    if (env.replay) {
      const rec = env.replay.source.waits.get(`${nodeId}|${visit}`)
      if (hasRedaction(rec)) throw new FatalError('Cannot replay a redacted message.', 'replay_miss')
      if (!rec && env.replay.source.runId === null) await this.deps.sink.write({ ...ids, type: 'replay.unanswered', nodeId, data: { kind: o.kind, name: nodeId, visit } })
      if (!rec) throw new FatalError(`replay: box "${nodeId}" waited, but the recording does not say how that ended`, 'replay_miss')
      await ended(undefined, rec)
      return rec
    }
    if (env.noPause) throw new FatalError(`box "${nodeId}" waits, which a for-each that runs items at once cannot; take out "parallel"`, 'no_pause')
    const id = waitId(env.runId, nodeId, visit)
    const now = () => this.deps.clock?.now() ?? new Date()
    const until = o.until ?? (o.forMs === undefined ? undefined : new Date(now().getTime() + o.forMs))
    const forMessage = o.sent === undefined ? undefined : messageKey('out', o.sent)
    const opened = await env.db.transaction(async (tx) => {
      // a reply can come in at this moment: with the run's row held, either it finds the wait or the wait finds it
      if (forMessage) await tx.query('select 1 from runs where id = $1 for update', [env.runId])
      const isNew = await openWait(tx, { ...ids, id, nodeId, visit, kind: o.kind, dueAt: until, forMessage })
      if (isNew && forMessage) await this.takeEarly(tx, env, id, forMessage)
      return isNew
    })
    if (opened) {
      await this.deps.sink.write({ ...ids, type: 'wait.started', nodeId, key: `wait:${nodeId}:${visit}:started`, data: { waitId: id, visit, kind: o.kind, until: until?.toISOString() } })
    }
    for (let begun = false; ;) {
      const w = (await readWait(env.db, env.tenantId, id, this.deps.executionKey))!
      if (w.state === 'closed') throw new FatalError(`the wait of box "${nodeId}" was closed`, 'wait_closed')
      if (w.state !== 'open') {
        if (lostResult(w)) throw new FatalError(`what box "${nodeId}" waited for holds a hidden value that is never stored, so the run cannot go on from here`, 'hidden_value')
        const outcome: WaitOutcome = { state: w.state, until: w.dueAt?.toISOString(), result: w.result ?? undefined }
        await ended(id, outcome)
        return outcome
      }
      // a date that is past already: there is nothing to pause for
      if (w.dueAt && w.dueAt <= now()) { await endWait(env.db, env.tenantId, id, { state: 'expired' }); continue }
      // what is waited for is started after the wait is written down, so its end always finds the wait. It is asked for
      // again when the box starts again, and may be over by the time the row is read once more
      if (o.begin && !begun) { begun = true; await o.begin(id); continue }
      pause(env, { waitId: id, nodeId, kind: w.kind, until: w.dueAt?.toISOString() })
    }
  }

  /** A run of another workflow, started by this box. */
  private async runWorkflow(env: RunEnv, nodeId: string, visit: number, o: Parameters<WaitingContext['runWorkflow']>[0]): Promise<Partial<CalledResult>> {
    // like an Action, it gets a stand-in where nothing was recorded (a test case that never ran)
    if (env.replay && !o.wait) return { runId: env.replay.source.started.get(`${nodeId}|${visit}`) ?? 'not-started' }
    const { startCalled } = this.deps
    const start = async (waitId?: string) => {
      if (!startCalled) throw new FatalError(`box "${nodeId}" cannot start another workflow here`, 'no_queue')
      // if this run was cancelled in the meantime, this says so and nothing is started
      await env.checkCancelled?.()
      const runId = await startCalled({ workflow: o.workflow, input: o.input, nodeId, visit, waitId, ...(waitId ? { left: env.tracker.left() } : {}) })
      await this.deps.sink.write({ tenantId: env.tenantId, runId: env.runId, type: 'workflow.started', nodeId, key: `workflow:${nodeId}:${visit}:started`, data: { visit, runId, workflow: o.workflow, waits: !!waitId } })
      return runId
    }
    if (!o.wait) return { runId: await start() }
    const over = await this.wait(env, nodeId, visit, { kind: 'child', begin: async (id) => void (await start(id)) })
    if (!env.replay) {
      env.tracker.below = await spentBelow(env.db, env.runId)
      await env.tracker.check(nodeId)
    }
    return over.result as CalledResult
  }

  /** The reply was faster than the run: the oldest one that came for this message ends the wait at once. */
  private async takeEarly(tx: Database, env: RunEnv, id: string, forMessage: string) {
    const [m] = await tx.query(`select message_key, payload, private_payload from run_messages where tenant_id = $1 and run_id = $2 and about = $3 and outcome = 'early' order by created_at limit 1`, [env.tenantId, env.runId, forMessage])
    const payload = m && messagePayload(env.tenantId, m, this.deps.executionKey)
    if (!payload) return
    await tx.query(`update run_messages set outcome = 'woke', wait_id = $3, intake = null where tenant_id = $1 and message_key = $2`, [env.tenantId, m.message_key, id])
    await endWait(tx, env.tenantId, id, { state: 'answered', result: payload }, this.deps.executionKey)
  }

  /** Pause the run. On the first pass this asks and pauses; after resume it returns the answer. */
  private async askHuman(env: RunEnv, nodeId: string, visit: number, payload: { question: string; data?: unknown; options?: string[] }, terms: ReviewTerms = {}): Promise<HumanAnswer> {
    const ids = { tenantId: env.tenantId, runId: env.runId }
    if (env.replay) {
      const rec = env.replay.source.reviews.get(`${nodeId}|${visit}`)
      if (hasRedaction(rec)) throw new FatalError('Cannot replay a redacted answer.', 'replay_miss')
      if (!rec && env.replay.source.runId === null) await this.deps.sink.write({ ...ids, type: 'replay.unanswered', nodeId, data: { kind: 'person', name: nodeId, visit } })
      if (!rec) throw new FatalError(`replay: box "${nodeId}" asked a person, but the recording has no answer for it`, 'replay_miss')
      if (rec.decision === 'expired') await this.deps.sink.write({ ...ids, type: 'review.expired', nodeId, key: `review:${nodeId}:${visit}:expired`, data: { visit, replayed: true } })
      else await this.deps.sink.write({ ...ids, type: 'review.answered', nodeId, key: `review:${nodeId}:${visit}:answered`, data: { visit, answer: rec, replayed: true } })
      return rec
    }
    if (env.noPause) throw new FatalError(`box "${nodeId}" asks a person, which a for-each that runs items at once cannot wait for; take out "parallel"`, 'no_pause')
    const reviewId = reviewIdOf(env.runId, nodeId, visit)
    const safe = await recording(env.db, env.tenantId)
    const exists = await env.db.query('select status from reviews where id = $1', [reviewId])
    if (exists[0]?.status === 'expired') {
      await this.deps.sink.write({ ...ids, type: 'review.expired', nodeId, key: `review:${nodeId}:${visit}:expired`, data: { reviewId, visit } })
      return { decision: 'expired' }
    }
    if (!exists.length) {
      const displayedData = safe.json(payload.data ?? null)
      const privateData = privateValues([env.tenantId, reviewId, 'data'], payload.data ?? null, displayedData, this.deps.executionKey)
      const asked = this.deps.clock?.now() ?? new Date()
      const at = (ms: number | undefined) => (ms === undefined ? undefined : new Date(asked.getTime() + ms))
      const dueAt = at(terms.dueInMs)
      await env.db.transaction(async (tx) => {
        await tx.query(
          `insert into reviews (id, tenant_id, run_id, node_id, workflow, status, question, data, private_data, options, asked_at, due_at, remind_at, escalate_to, need)
           values ($1,$2,$3,$4,$5,'asked',$6,$7::jsonb,$8,$9::jsonb,coalesce($10::timestamptz, now()),$11,$12,$13,$14) on conflict (id) do nothing`,
          [
            reviewId, env.tenantId, env.runId, nodeId, env.workflow, safe.text(payload.question), displayedData, privateData, safe.json(payload.options ?? null),
            // with a deadline both ends of the time come from one clock, because the same time is given again
            dueAt ? asked.toISOString() : null, dueAt?.toISOString() ?? null, (terms.remind && at(terms.dueInMs && terms.dueInMs / 2)?.toISOString()) || null, terms.escalateTo ?? null, terms.need ?? 1,
          ],
        )
        await openWait(tx, { ...ids, id: reviewId, nodeId, visit, kind: 'person', dueAt })
      })
      await this.deps.sink.write({ ...ids, type: 'review.asked', nodeId, key: `review:${nodeId}:${visit}:asked`, data: { reviewId, visit, question: payload.question, data: payload.data, options: payload.options } })
    }
    const answer = pause(env, { reviewId, nodeId, question: payload.question }) as HumanAnswer
    // only reached after resume
    await env.db.query(`update reviews set status = 'answered', answer = $2::jsonb, answered_by = $3, answered_at = coalesce(answered_at, now()) where id = $1`, [reviewId, safe.json(answer), answer.by ?? null])
    // over already when the answer came through `answerReview`; not when a caller handed it straight to the engine
    await endWait(env.db, env.tenantId, reviewId, { state: 'answered' })
    await this.deps.sink.write({ ...ids, type: 'review.answered', nodeId, key: `review:${nodeId}:${visit}:answered`, data: { reviewId, visit, answer } })
    if (answer.changes && Object.keys(answer.changes).length) {
      await env.db.query(`insert into feedback (id, tenant_id, review_id, run_id, node_id, before, after) values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) on conflict (id) do nothing`, [
        `fb_${reviewId}`, env.tenantId, reviewId, env.runId, nodeId, safe.json(payload.data ?? null), safe.json(answer.changes),
      ])
      await this.deps.sink.write({ ...ids, type: 'review.changed', nodeId, key: `review:${nodeId}:${visit}:changed`, data: { reviewId, changes: answer.changes } })
    }
    return answer
  }

  /** `visit` counts from the start of the run, or from the start of the item for a box inside a for-each. */
  checkVisits(nodeId: string, node: NodeIR, visit: number) {
    const max = node.max_visits ?? 10
    if (visit > max) throw new LoopExceeded(`box "${nodeId}" ran ${visit} times, over its limit of ${max}`)
  }
}

export function isGraphInterruptError(e: unknown): boolean {
  return !!e && typeof e === 'object' && ((e as any).name === 'GraphInterrupt' || (e as any).name === 'NodeInterrupt')
}

export { sleep }
