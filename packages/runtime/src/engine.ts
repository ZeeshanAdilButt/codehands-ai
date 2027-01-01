import { closeWaits, endCallerWait, spentBelow, hasRedaction, operational, privateValues, readWait, workingValue, recording, openState, sealState } from '@ap/ports'
import { Command } from '@langchain/langgraph'
import { BadRequestError, NotFoundError, isPath, splitPath, stableHash, newId, type BundleCode, type ComponentRegistry, type PlatformEvent, type WorkflowIR } from '@ap/core'
import type { CustomerPin, Database, DatabaseRoot, HumanAnswer, TuningSnapshot } from '@ap/ports'
import { DbCheckpointSaver } from './checkpointer.ts'
import { CallBroker, RunTracker, buildReplaySource, type ReplayPlan, type RunLeft } from './calls.ts'
import { compileWorkflow, type CompiledWorkflow } from './compile.ts'
import { FatalError, isFatal, isRetryLater } from './errors.ts'
import { buildGraph } from './graph.ts'
import { Harness, type HarnessDeps, type RunEnv } from './harness.ts'
import { Recorder, readEvents, type EventListener } from './recorder.ts'

export interface Bundle {
  id: string
  workflow: string
  ir: WorkflowIR
  tuning: TuningSnapshot
  /** Names the folder the deployment was made from. */
  codeRef?: string | null
  /** Its own components, with the hash they were stored under. */
  code?: BundleCode | null
  codeHash?: string | null
}

/** What the engine needs to know about deployments (the service in `services` implements it). */
export interface BundleResolver {
  resolveLabel(tenantId: string, workflow: string, label: string, runId: string): Promise<Bundle | undefined>
  get(tenantId: string, id: string): Promise<Bundle | undefined>
}

export interface EngineDeps extends Omit<HarnessDeps, 'sink' | 'startCalled'> {
  /** Puts work for other runs on the queue. Without it no box can start another workflow. */
  jobs?: { start(tenantId: string, runId: string): Promise<unknown>; wake(tenantId: string, runId: string, waitId: string): Promise<unknown> }
  executionKey?: Buffer
  root: DatabaseRoot
  bundles: BundleResolver
  /** The components one deployment may use. Without it every deployment uses what `registry` has for its workspace. */
  componentsFor?: (tenantId: string, bundle: Bundle) => Promise<ComponentRegistry>
  /** Extra listeners on every event (monitoring rollups). Built per tenant handle. */
  listeners?: (db: Database) => EventListener[]
  /** Called when a listener throws. Defaults to a console warning. */
  onListenerError?: (e: unknown, event: PlatformEvent) => void
}

/** Runs on these labels use the `staging` column of the Connections screen; every other label uses `live`. */
export const STAGING_LABELS: readonly string[] = ['draft', 'staging']

export interface RunRequest {
  tenantId: string
  workflow: string
  input: unknown
  triggerKind: string
  dedupeKey?: string
  customer?: string
  /** Which label of the workflow's deployments to run on. */
  label?: string
  bundleId?: string
  /** A run someone started to try the workflow out. So is every run on a staging label. Neither counts as live. */
  test?: boolean
  /** The workflow that was asked for, when the customer has another one instead. */
  askedWorkflow?: string
  /** How the customer was recognised. Kept with the run, for the run page. */
  recognised?: { by: string; place?: string }
}

/** A run may start one that starts one: that is three. More would hide where the work is done. */
const MOST_LEVELS = 3
const least = (a?: number, b?: number) => (a === undefined ? b : b === undefined ? a : Math.min(a, b))

export type RunStatus = 'queued' | 'running' | 'waiting' | 'finished' | 'failed' | 'cancelled'

/**
 * What a person tries in one run, kept in `meta.try`: other prompt texts and other settings of boxes. Only a test run and a
 * replay use it; a live run always works with its version.
 */
export interface TriedChanges {
  prompts?: Record<string, string>
  nodeConfig?: Record<string, Record<string, unknown>>
}
/** The tuning of a version with the settings that are tried in this run over it. */
const withTried = (tuning: TuningSnapshot, tried?: TriedChanges): TuningSnapshot => (!tried?.nodeConfig ? tuning : {
  ...tuning,
  nodeConfig: { ...tuning.nodeConfig, ...Object.fromEntries(Object.entries(tried.nodeConfig).map(([id, c]) => [id, { ...(tuning.nodeConfig[id] ?? {}), ...c }])) },
})

export interface ReplayOptions {
  tenantId: string
  sourceRunId: string
  bundleId?: string
  promptTexts?: Record<string, string>
  /** Settings of boxes to try, over those of the bundle. */
  nodeConfig?: Record<string, Record<string, unknown>>
  useBundlePrompts?: boolean
  allowLiveModel?: boolean
}

/**
 * Steps one pass of a run may take before LangGraph stops it. Its own default is 25, which a for-each over a dozen
 * items already passes. Real cycles are stopped much earlier by each box's visit limit.
 */
const RECURSION_LIMIT = 100_000

/** A run that is over is never gone on with, so its saved state goes. */
const forget = (db: Database, runId: string) => new DbCheckpointSaver(db, '').deleteThread(runId)

export class RunEngine {
  private compiled = new Map<string, CompiledWorkflow>()
  constructor(private d: EngineDeps) {}

  private recorder(db: Database): Recorder {
    const r = new Recorder(db, this.d.onListenerError, this.d.executionKey)
    for (const l of this.d.listeners?.(db) ?? []) r.onEvent(l)
    return r
  }

  /**
   * The run a message already started, by the workflow that was asked for: the customer's own workflow may have been another
   * one then, or be another one now.
   */
  async findRun(tenantId: string, askedWorkflow: string, dedupeKey: string): Promise<string | undefined> {
    const db = this.d.root.forTenant(tenantId)
    const [bySource] = await db.query('select id from runs where source_workflow = $1 and source_key = $2', [askedWorkflow, dedupeKey])
    if (bySource) return bySource.id
    // Runs from before the message was kept apart, and older preview builds that hashed some keys. A run whose own workflow
    // is this one but that somebody asked for under another name is not one of them.
    const [byKey] = await db.query('select id from runs where workflow = $1 and dedupe_key = any($2::text[]) and source_key is null limit 1', [askedWorkflow, [dedupeKey, 'hash:' + stableHash(dedupeKey)]])
    return byKey?.id
  }

  /** Creates the run row and the `run.requested` event. A repeated dedupe key returns the first run. */
  async createRun(req: RunRequest & { mode?: string; parentRunId?: string; meta?: Record<string, unknown>; customerPin?: CustomerPin; caller?: { runId: string; waitId?: string } }): Promise<{ runId: string; deduped: boolean }> {
    const db = this.d.root.forTenant(req.tenantId)
    const id = newId('run')
    const mode = req.mode ?? (req.test || STAGING_LABELS.includes(req.label ?? 'live') ? 'test' : 'live')
    const safe = await recording(db, req.tenantId)
    const meta = { label: req.label ?? 'live', ...(req.recognised ? { recognised: req.recognised } : {}), ...(req.meta ?? {}) }
    const input = req.input ?? null
    const customer = req.customer ?? null
    const recorded = [safe.text(customer ?? '') || null, safe.json(input), safe.json(meta)] as const
    const privateInput = privateValues([req.tenantId, id, 'input'], { input, customer }, JSON.stringify({ input: JSON.parse(recorded[1]), customer: recorded[0] }), this.d.executionKey)
    const changed = recorded[0] !== customer || recorded[1] !== JSON.stringify(input) || recorded[2] !== JSON.stringify(meta)
    const active = changed ? sealState([req.tenantId, id], JSON.stringify({ input, customer, meta }), this.d.executionKey) : null
    const dedupe = req.dedupeKey
    const asked = req.askedWorkflow ?? req.workflow
    if (dedupe) {
      const prior = await this.findRun(req.tenantId, asked, dedupe)
      if (prior) return { runId: prior, deduped: true }
    }
    // sent to the customer's own workflow, the key says where it came from: a call to that workflow itself with the same
    // request id is another request
    const ownKey = dedupe && asked !== req.workflow ? `for:${asked}:${dedupe}` : dedupe
    // no named index: the message (source) and, as an earlier version of the app does it, the workflow and its key
    const insert = (q: Database) => q.query(
      `insert into runs (id, tenant_id, workflow, bundle_id, status, mode, trigger_kind, dedupe_key, customer, input, parent_run_id, meta, active_state, private_input, source_workflow, source_key, caller_run_id, caller_wait_id)
       values ($1,$2,$3,$4,'queued',$5,$6,$7,$8,$9::jsonb,$10,$11::jsonb,$12,$13,$14,$15,$16,$17)
       on conflict do nothing returning id`,
      [id, req.tenantId, req.workflow, req.bundleId ?? null, mode, req.triggerKind, ownKey ?? null, recorded[0], recorded[1], req.parentRunId ?? null, recorded[2], active, privateInput, dedupe ? asked : null, dedupe ?? null, req.caller?.runId ?? null, req.caller?.waitId ?? null],
    )
    // the caller's row is held, so a cancel of it either comes first and nothing starts, or finds this run and cancels it
    const rows = !req.caller ? await insert(db) : await db.transaction(async (tx) => {
      const [c] = await tx.query('select status from runs where id = $1 for update', [req.caller!.runId])
      if (c?.status !== 'running') throw new FatalError('the run that starts this workflow is over', 'caller_over')
      return insert(tx)
    })
    if (!rows.length) {
      // another delivery was faster. Which index it was does not matter: both name one message
      const [first] = await db.query('select id from runs where (source_workflow = $1 and source_key = $2) or (workflow = $3 and dedupe_key = $4) limit 1', [asked, dedupe, req.workflow, ownKey])
      return { runId: first.id, deduped: true }
    }
    if (req.customerPin) await this.keepPin(db, req.tenantId, id, req.customerPin)
    await this.recorder(db).write({ tenantId: req.tenantId, runId: id, type: 'run.requested', data: { workflow: req.workflow, ...(asked !== req.workflow ? { askedWorkflow: asked } : {}), trigger: req.triggerKind, dedupeKey: dedupe, mode } })
    return { runId: id, deduped: false }
  }

  /** The run a box of `run` asks for. The key makes it one per box visit, so a box that starts again finds it. */
  private async startCalled(run: { id: string; tenant_id: string; mode: string; meta?: { label?: string }; customer?: string | null }, o: { workflow: string; input: unknown; nodeId: string; visit: number; waitId?: string; left?: RunLeft }): Promise<string> {
    if (!this.d.jobs) throw new FatalError(`box "${o.nodeId}" cannot start another workflow: there is no queue`, 'no_queue')
    const db = this.d.root.forTenant(run.tenant_id)
    const up = await db.query<{ workflow: string }>(
      `with recursive up as (
         select workflow, caller_run_id, 1 as level from runs where id = $1
         union all select r.workflow, r.caller_run_id, up.level + 1 from runs r join up on r.id = up.caller_run_id where up.level < ${MOST_LEVELS}
       ) select workflow from up order by level desc`,
      [run.id],
    )
    const path = [...up.map((r) => r.workflow), o.workflow].join(' > ')
    if (up.some((r) => r.workflow === o.workflow)) throw new FatalError(`this would go round in a circle: ${path}`, 'workflow_circle')
    if (up.length >= MOST_LEVELS) throw new FatalError(`workflows can start each other ${MOST_LEVELS} deep, and this is one more: ${path}`, 'too_deep')
    const { runId } = await this.createRun({
      tenantId: run.tenant_id, workflow: o.workflow, input: o.input, triggerKind: 'workflow', dedupeKey: `child:${run.id}:${o.nodeId}:${o.visit}`,
      customer: run.customer ?? undefined, label: run.meta?.label, mode: run.mode, caller: { runId: run.id, waitId: o.waitId },
      meta: { caller: { nodeId: o.nodeId, visit: o.visit }, ...(o.left ? { left: o.left } : {}) },
    })
    await this.d.jobs.start(run.tenant_id, runId)
    return runId
  }

  /** A run is over: the run that waits for it goes on. Best effort, like all that comes after the end; the sweep repairs it. */
  private async tellCaller(db: Database, tenantId: string, runId: string): Promise<void> {
    try {
      const caller = await endCallerWait(db, tenantId, runId, this.d.executionKey)
      if (caller) await this.d.jobs?.wake(tenantId, caller.runId, caller.waitId)
    } catch (e) {
      console.warn(`run ${runId} is over, and the run that waits for it was not told yet: ${(e as Error).message}`)
    }
  }

  /** Writes what the run holds of its customer. The name and the values may be personal: shown as markers, sealed beside. */
  private async keepPin(db: Database, tenantId: string, runId: string, pin: CustomerPin): Promise<void> {
    const displayed = (await recording(db, tenantId)).json(pin)
    await db.query('update runs set customer_pin = $2::jsonb, private_customer = $3 where id = $1', [runId, displayed, privateValues([tenantId, runId, 'customer'], pin, displayed, this.d.executionKey)])
  }

  /** What a run holds of its customer, with the hidden values in place. Undefined for a run that never started or is older. */
  private pinOf(tenantId: string, run: { id: string; customer_pin?: unknown; private_customer?: string | null }): CustomerPin | undefined {
    return run.customer_pin ? (workingValue([tenantId, run.id, 'customer'], run.customer_pin, run.private_customer, this.d.executionKey) as CustomerPin) : undefined
  }

  private async compileFor(bundle: Bundle, registry: ComponentRegistry): Promise<CompiledWorkflow> {
    let c = this.compiled.get(bundle.id)
    if (!c) {
      c = compileWorkflow(bundle.ir, registry)
      this.compiled.set(bundle.id, c)
      // bounded: a server that runs for months sees many bundles. The one compiled longest ago goes.
      if (this.compiled.size > 200) this.compiled.delete(this.compiled.keys().next().value!)
    }
    return c
  }

  /**
   * Runs or continues one run until it finishes, fails or waits for a person.
   * `resume` carries a review answer. `opts.waitId` says that this wait is over: the box that waits reads how from the
   * wait's own row, so nothing is handed to it, and the message does nothing to a run that waits for something else by now.
   * A start for a run that already has checkpoints continues from the last one
   * (this is what a worker does after a crash).
   * `retryAt` is set when a box with `retry_for` waits for its next round: the run is queued again and the caller
   * (the queue worker) starts it at that time; it continues from its last checkpoint.
   */
  async process(tenantId: string, runId: string, resume?: HumanAnswer, opts: { reviewId?: string; waitId?: string; signal?: AbortSignal } = {}): Promise<{ status: RunStatus; retryAt?: Date }> {
    const db = this.d.root.forTenant(tenantId)
    const recorder = this.recorder(db)
    const sink = recorder
    const [run] = await db.query('select * from runs where id = $1', [runId])
    if (!run) throw new NotFoundError(`run ${runId} not found`)
    if (['finished', 'failed', 'cancelled'].includes(run.status)) return { status: run.status }
    if (opts.waitId && run.status === 'waiting' && run.waiting_on !== opts.waitId) return { status: 'waiting' }

    const ids = { tenantId, runId }
    const safe = await recording(db, tenantId)
    if (run.active_state) Object.assign(run, JSON.parse(openState([tenantId, runId], run.active_state, this.d.executionKey)))
    // pin the bundle on the first start; later passes reuse it
    let bundle: Bundle | undefined
    if (run.bundle_id) bundle = await this.d.bundles.get(tenantId, run.bundle_id)
    else {
      bundle = await this.d.bundles.resolveLabel(tenantId, run.workflow, run.meta?.label ?? 'live', runId)
      if (bundle) await db.query('update runs set bundle_id = $1 where id = $2', [bundle.id, runId])
    }
    if (!bundle) {
      await this.failRun(db, recorder, ids, `no deployment for workflow "${run.workflow}" on label "${run.meta?.label ?? 'live'}"`)
      return { status: 'failed' }
    }

    // the customer's texts and values too: what is made live while a run waits for a person is for the next run
    let customerPin = this.pinOf(tenantId, run as { id: string })
    if (run.customer && !customerPin && this.d.prompts.pinCustomer) {
      customerPin = await this.d.prompts.pinCustomer(tenantId, run.customer, STAGING_LABELS.includes(run.meta?.label ?? 'live'))
      await this.keepPin(db, tenantId, runId, customerPin)
    } else if (run.customer && customerPin && hasRedaction(customerPin.values) && this.d.prompts.pinCustomer) {
      // a value the workspace never records, not even sealed: the model gets the customer's value of now, not a marker
      const now = (await this.d.prompts.pinCustomer(tenantId, run.customer, false)).values
      const values = Object.entries(customerPin.values).flatMap(([k, v]) => (!hasRedaction(v) ? [[k, v]] : Object.hasOwn(now, k) ? [[k, now[k]!]] : []))
      customerPin = { ...customerPin, values: Object.fromEntries(values) }
    }

    // a cancel is written to the run row, maybe by another process: the pass looks for it and stops its box
    const cancel = new AbortController()
    const checkCancelled = async () => {
      if ((await db.query(`select 1 as x from runs where id = $1 and status = 'cancelled'`, [runId])).length) cancel.abort(new Error('the run was cancelled'))
      cancel.signal.throwIfAborted()
    }
    const watch = setInterval(() => void checkCancelled().catch(() => {}), 500)
    const signal = opts.signal ? AbortSignal.any([opts.signal, cancel.signal]) : cancel.signal

    try {
      const registry = (await this.d.componentsFor?.(tenantId, bundle)) ?? this.d.registry.scoped(tenantId)
      const compiled = await this.compileFor(bundle, registry)
      const wasWaiting = run.status === 'waiting'
      const saver = new DbCheckpointSaver(db, tenantId, this.d.executionKey, signal)
      const cfg = { configurable: { thread_id: runId }, recursionLimit: RECURSION_LIMIT }

      // An answer is for one review. A message delivered again after the run moved on must not answer the next one.
      // An answer can also come before the pause it answers was saved (a pass that failed in between): it is kept.
      let early: HumanAnswer | undefined
      if (resume && opts.reviewId) {
        const tuple = await saver.getTuple(cfg)
        const asked = (tuple?.pendingWrites ?? []).filter(([, channel]) => channel === '__interrupt__').flatMap(([, , value]) => value as { value?: { reviewId?: string } }[])
        if (!asked.some((i) => i.value?.reviewId === opts.reviewId)) {
          if (wasWaiting) return { status: 'waiting' }
          early = resume
          resume = undefined
        }
      }

      // only from a status a pass may start from: a cancel that came since the read above wins
      const [taken] = await db.query(`update runs set status = 'running', waiting_on = null, started_at = coalesce(started_at, now()) where id = $1 and status in ('queued','waiting','running') returning id`, [runId])
      if (!taken) return { status: (await db.query('select status from runs where id = $1', [runId]))[0].status }
      await recorder.write({ ...ids, type: wasWaiting ? 'run.resumed' : 'run.started', data: { bundleId: bundle.id }, key: wasWaiting ? undefined : 'run.started' })

      const own = await this.d.budgets.runLimits(tenantId, run.workflow)
      const left: RunLeft = run.meta?.left ?? {}
      const limits = { ...own, maxCostUsd: least(own.maxCostUsd, left.costUsd), maxTokens: least(own.maxTokens, left.tokens) }
      const tracker = new RunTracker(limits, sink, ids)
      tracker.costUsd = Number(run.cost_usd ?? 0)
      tracker.tokens = Number(run.tokens ?? 0)
      tracker.steps = Number(run.steps ?? 0)
      tracker.below = await spentBelow(db, runId)
      // a pass that lost the run (cancelled, taken over) writes nothing; the one that has it does
      tracker.persist = async () => {
        if (opts.signal?.aborted) return
        await db.query(`update runs set cost_usd = $1, tokens = $2, steps = $3 where id = $4 and status = 'running'`, [tracker.costUsd, tracker.tokens, tracker.steps, runId])
      }

      let replay: ReplayPlan | undefined
      if (run.mode === 'replay' && run.meta?.replay) {
        const m = run.meta.replay
        const events = m.sourceRunId ? await readEvents(db, m.sourceRunId, { key: this.d.executionKey }) : []
        const source = buildReplaySource(m.sourceRunId ?? null, events)
        if (hasRedaction(run.input)) {
          const trigger = compiled.triggerId
          const prior = events.find(e => e.nodeId === trigger && e.type === 'node.finished')
          if (compiled.ir.nodes[trigger].use !== 'triggers/email' || !prior?.data.output) {
            throw new BadRequestError('Cannot replay a redacted trigger input.')
          }
          source.recordedEmail = { nodeId: trigger, output: JSON.parse(safe.json(prior.data.output)) }
        }
        replay = { source, promptTexts: m.promptTexts, useBundlePrompts: m.useBundlePrompts, allowLiveModel: m.allowLiveModel !== false }
      }
      const tried: TriedChanges | undefined = run.mode === 'live' ? undefined : run.meta?.try
      const broker = new CallBroker({ sink, tenantId, runId, tracker, replay, signal })
      const reviewIds = Object.entries(compiled.ir.nodes).filter(([, n]) => registry.get(n.use)?.kind === 'review').map(([id]) => id)
      const waitsFor = Object.values(compiled.ir.nodes).filter((n) => registry.get(n.use)?.kind === 'wait' && isPath(n.in.sent)).map((n) => splitPath(n.in.sent as string)[1]!)
      const env: RunEnv = {
        tenantId, runId, workflow: run.workflow, db, customer: run.customer ?? undefined, chatTurn: run.trigger_kind === 'chat' || (run.mode === 'replay' && run.meta?.replay?.chatTurn === true), customerPin, strict: run.mode !== 'live', environment: STAGING_LABELS.includes(run.meta?.label ?? 'live') ? 'staging' : 'live',
        tuning: withTried(bundle.tuning, tried), triedPrompts: replay ? replay.promptTexts : tried?.prompts, tracker, broker, replay, reviewIds, asking: new Set(waitsFor), signal, checkCancelled,
      }
      const graph = buildGraph(compiled, registry, new Harness({ ...this.d, registry, sink, startCalled: (o) => this.startCalled(run as any, o) }), env, saver)

      let input: any
      if (resume) input = new Command({ resume })
      else {
        const snap = await graph.getState(cfg)
        input = snap.next?.length || snap.values?.run ? null : { request: run.input, run: { id: runId, tenantId, customer: run.customer ?? undefined } }
      }
      let out: any
      try {
        out = await graph.invoke(input, cfg)
      } finally {
        // what was spent is saved whether the pass ends, fails or is cut off, so the next pass and the Runs screen know
        // a pass that lost the run leaves the counts to the pass that has it
        // a worker that is stopping still holds the run, so what it spent is saved
        if (!opts.signal?.aborted || opts.signal.reason?.name === 'Shutdown') await db.query('update runs set cost_usd = $1, tokens = $2, steps = $3 where id = $4', [tracker.costUsd, tracker.tokens, tracker.steps, runId]).catch(() => {})
      }
      if (out?.__interrupt__?.length) {
        const pause = out.__interrupt__[0].value as { reviewId?: string; waitId?: string; kind?: string }
        // conditional: if an answer already woke another worker, that worker owns the status now
        await db.query(`update runs set status = 'waiting', waiting_on = $2 where id = $1 and status = 'running'`, [runId, pause.waitId ?? pause.reviewId ?? null])
        // a question asked just as the run was cancelled is closed, not left for a person
        await checkCancelled().catch(async (e) => {
          await db.query(`update reviews set status = 'cancelled' where run_id = $1 and status = 'asked'`, [runId])
          await closeWaits(db, runId)
          throw e
        })
        await recorder.write({ ...ids, type: 'run.waiting', data: pause.waitId ? { reason: pause.kind, wait: pause } : { reason: 'review', review: pause } })
        // the pause is saved now; if it is the one the answer in hand is for, the box takes it in a pass of its own
        if (early && pause.reviewId === opts.reviewId) return this.process(tenantId, runId, early, opts)
        // what it waits for can be over before the pause was saved, and its wake-up used up: the run goes on at once
        // (a person's answer brings its own message; a review whose time is up only has the wake-up)
        const over = (await readWait(db, tenantId, pause.waitId ?? pause.reviewId ?? '', this.d.executionKey))?.state
        if (pause.waitId ? over !== 'open' : over === 'expired') return this.process(tenantId, runId, undefined, { waitId: pause.waitId ?? pause.reviewId, signal: opts.signal })
        return { status: 'waiting' }
      }
      opts.signal?.throwIfAborted()
      const output = { nodes: out.nodes }
      const displayed = safe.json(output)
      const privateOutput = privateValues([tenantId, runId, 'output'], output, displayed, this.d.executionKey)
      // only the pass that holds the run ends it: never over a cancel or a failure that was recorded meanwhile
      const [ended] = await db.query(`update runs set status = 'finished', waiting_on = null, active_state = null, output = $1::jsonb, private_output = $3, finished_at = now() where id = $2 and status = 'running' returning id`, [displayed, runId, privateOutput])
      if (!ended) return { status: (await db.query('select status from runs where id = $1', [runId]))[0].status }
      await recorder.write({ ...ids, type: 'run.finished', data: { costUsd: tracker.costUsd, tokens: tracker.tokens, steps: tracker.steps, ms: Date.now() - new Date(run.created_at).getTime() } })
      await this.tellCaller(db, tenantId, runId)
      await this.d.budgets.record(tenantId, { costUsd: 0, tokens: 0, runs: run.mode === 'live' ? 1 : 0 })
      // last, and best effort: the run has ended, and housekeeping removes what is left
      await forget(db, runId).catch(() => {})
      return { status: 'finished' }
    } catch (e) {
      if (cancel.signal.aborted && !opts.signal?.aborted) {
        // a step that was being saved as the cancel came may have written after the cancel removed the rest
        await forget(db, runId).catch(() => {})
        return { status: 'cancelled' }
      }
      // the run is someone else's now: write nothing more about it
      if (opts.signal?.aborted) throw opts.signal.reason
      if (isFatal(e)) {
        await this.failRun(db, recorder, ids, String((e as Error).message), (e as any).code)
        return { status: 'failed' }
      }
      if (isRetryLater(e)) {
        // conditional, like a review wait: a cancel that came meanwhile wins
        await db.query(`update runs set status = 'queued' where id = $1 and status = 'running'`, [runId])
        await recorder.write({ ...ids, type: 'run.retry_scheduled', nodeId: e.nodeId, data: { at: e.retryAt.toISOString(), reason: e.message } })
        return { status: 'queued', retryAt: e.retryAt }
      }
      throw e
    } finally {
      clearInterval(watch)
    }
  }

  async failRun(db: Database, recorder: Recorder, ids: { tenantId: string; runId: string }, error: string, code?: string) {
    const shown = (await recording(db, ids.tenantId)).text(error)
    const failed = await db.transaction(async (tx) => {
      const rows = await tx.query(`update runs set status = 'failed', waiting_on = null, active_state = null, error = $1, finished_at = now() where id = $2 and status not in ('finished','failed','cancelled') returning id`, [shown, ids.runId])
      if (!rows.length) return false
      // nobody is asked, and nothing waited for, on behalf of a run that is over
      await tx.query(`update reviews set status = 'cancelled' where run_id = $1 and status = 'asked'`, [ids.runId])
      await closeWaits(tx, ids.runId)
      return true
    })
    if (!failed) return
    await recorder.write({ ...ids, type: 'run.failed', data: { error, code } })
    await this.tellCaller(db, ids.tenantId, ids.runId)
    await forget(db, ids.runId).catch(() => {})
  }

  /** Called by the queue worker when a run exhausted its step retries. */
  async markFailed(tenantId: string, runId: string, error: string) {
    const db = this.d.root.forTenant(tenantId)
    await this.failRun(db, this.recorder(db), { tenantId, runId }, error, 'worker_gave_up')
  }

  /**
   * Replays a finished run: same input, outside calls answered from the record, one box's prompt (or a whole
   * bundle's tuning) changed. Runs now, in this process. Nothing outside is called except, for boxes whose
   * prompt changed, the model gateway.
   */
  async replay(o: ReplayOptions): Promise<{ runId: string; status: RunStatus }> {
    const db = this.d.root.forTenant(o.tenantId)
    const [src] = await db.query('select * from runs where id = $1', [o.sourceRunId])
    if (!src) throw new NotFoundError(`run ${o.sourceRunId} not found`)
    if (o.bundleId) {
      const b = await this.d.bundles.get(o.tenantId, o.bundleId)
      if (!b) throw new NotFoundError(`bundle ${o.bundleId} not found`)
      if (b.workflow !== src.workflow) throw new BadRequestError(`bundle ${o.bundleId} is not a bundle of ${src.workflow}`)
    }
    if (src.meta?.purged) throw new BadRequestError(`run ${o.sourceRunId} had its payloads purged by the retention policy and cannot be replayed`)
    const values = workingValue([o.tenantId, src.id, 'input'], { input: src.input, customer: src.customer }, src.private_input, this.d.executionKey)
    const input = JSON.parse(operational.json(values.input))
    if (hasRedaction(operational.json(values.customer ?? null)) || (hasRedaction(input) && src.trigger_kind !== 'email')) {
      throw new BadRequestError('Cannot replay because required input was redacted.')
    }
    const { runId } = await this.createRun({
      tenantId: o.tenantId, workflow: src.workflow, input, triggerKind: 'replay', customer: values.customer ?? undefined,
      bundleId: o.bundleId ?? src.bundle_id ?? undefined, mode: 'replay', parentRunId: o.sourceRunId,
      // the versions the first run had, also for a prompt that is tried with another text
      customerPin: this.pinOf(o.tenantId, src as { id: string }), recognised: src.meta?.recognised,
      // a replay of a turn of a conversation is one too, also a replay of that replay: the input is the recorded one
      meta: { replay: { sourceRunId: o.sourceRunId, promptTexts: o.promptTexts, useBundlePrompts: o.useBundlePrompts, allowLiveModel: o.allowLiveModel !== false, ...(src.trigger_kind === 'chat' || src.meta?.replay?.chatTurn === true ? { chatTurn: true } : {}) }, ...(o.nodeConfig ? { try: { prompts: o.promptTexts, nodeConfig: o.nodeConfig } } : {}) },
    })
    const r = await this.process(o.tenantId, runId)
    return { runId, status: r.status }
  }

  /**
   * Runs a bundle on an input that has no recorded run, as a replay with an empty record: models are called, a write
   * by an Action box gets a stand-in answer, and any other outside call or question to a person fails the box and is
   * noted as `replay.unanswered`. Used to score test cases written by hand or imported.
   */
  async replayInput(o: { tenantId: string; workflow: string; input: unknown; bundleId: string; allowLiveModel?: boolean }): Promise<{ runId: string; status: RunStatus }> {
    const b = await this.d.bundles.get(o.tenantId, o.bundleId)
    if (!b) throw new NotFoundError(`bundle ${o.bundleId} not found`)
    if (b.workflow !== o.workflow) throw new BadRequestError(`bundle ${o.bundleId} is not a bundle of ${o.workflow}`)
    const { runId } = await this.createRun({
      tenantId: o.tenantId, workflow: o.workflow, input: o.input, triggerKind: 'replay', bundleId: o.bundleId, mode: 'replay',
      meta: { replay: { sourceRunId: null, useBundlePrompts: true, allowLiveModel: o.allowLiveModel !== false } },
    })
    const r = await this.process(o.tenantId, runId)
    return { runId, status: r.status }
  }
}
