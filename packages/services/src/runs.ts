import { createHmac } from 'node:crypto'
import { BadRequestError, ConflictError, isStandInModel, NotFoundError, stableHash } from '@ap/core'
import { closeWaits, endCallerWait, endWait, executionKey, hasRedaction, openState, recording, redactor, sealState, workingValue } from '@ap/ports'
import type { Recognised } from './customers.ts'
import { messagesOf } from './replies.ts'
import { reviewPath } from './review-path.ts'
import { reviewTerms, votesFor } from './review-votes.ts'
import { runStep, runTrace, spanChildren, usedTexts } from './run-trace.ts'
import type { Database, HumanAnswer, DatabaseRoot, Logger, Queue, RunProcessor, WaitKind, WaitState } from '@ap/ports'

export const RUN_QUEUE = 'runs'
/** Where an answer to a review came from, for the audit log. */
export interface AnswerOrigin {
  via?: 'console' | 'email-link' | 'slack' | 'mcp'
  slackUser?: string
  /** The address of the signed-in account that answers. Only such an answer counts where more than one person has to approve. */
  voter?: string
}
/**
 * `reviewId` says which review the answer is for, so a message delivered twice can never answer a later one. A `wake` says
 * that a wait is over and nothing more: the run reads how it ended from the wait's row.
 */
export type RunJob = { type: 'start'; runId: string } | { type: 'wake'; runId: string; waitId: string } | { type: 'resume'; runId: string; answer: HumanAnswer; reviewId?: string } | { type: 'sealedResume'; runId: string; state: string; reviewId?: string }

/** The message that starts a run: one per run, however often it is asked for. */
export const startJob = (tenantId: string, runId: string) => ({ tenantId, queue: RUN_QUEUE, payload: { type: 'start', runId } satisfies RunJob, dedupeKey: `start:${runId}` })
/** The message that wakes the run of a wait that is over. One per wait. */
export const wakeUp = (tenantId: string, runId: string, waitId: string) => ({ tenantId, queue: RUN_QUEUE, payload: { type: 'wake', runId, waitId } satisfies RunJob, dedupeKey: `resume:${waitId}` })

/**
 * Whether a later answer loses nothing by the stored one having won: the same decision, and no correction of its own
 * that differs. Who answered and the comment do not change what the run does.
 */
const agreesWith = (later: HumanAnswer, stored: HumanAnswer, sameChanges: () => boolean) =>
  later.decision === stored.decision && (!Object.keys(later.changes ?? {}).length || sameChanges())

/** Why a pass is stopped when its worker is told to stop: the run is handed back, not failed. */
class Shutdown extends Error {
  override name = 'Shutdown'
  constructor() {
    super('the worker is stopping')
  }
}

/** A setting that is a count. Blank, zero or not a whole number means the default. */
export const positiveInt = (v: string | undefined, fallback: number) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : fallback)
/** How many jobs one worker process does at a time. */
export const workerConcurrency = (env: Record<string, string | undefined> = process.env) => positiveInt(env.AP_WORKER_CONCURRENCY, 4)

/** 5 s, 30 s, 3 minutes, then 5 minutes: a database or network fault of a moment does not use up the attempts. */
const backoffMs = (attempts: number) => Math.min(5_000 * 6 ** (attempts - 1), 300_000)

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null)

export interface RunFilter {
  status?: string
  workflow?: string
  trigger?: string
  customer?: string
  mode?: string
  from?: string
  to?: string
  q?: string
  sort?: 'newest' | 'oldest' | 'cost' | 'duration'
  limit?: number
  offset?: number
}

/** A failure reason with the parts that differ from run to run (ids, numbers, quoted values) taken out, so equal causes group together. */
export function causeOf(error: string | null | undefined): string {
  const e = (error ?? '')
    .replace(/^box "[^"]+" failed:\s*/i, '')
    .replace(/"[^"]*"|'[^']*'/g, '"..."')
    .replace(/\b[0-9a-f]{8,}\b/gi, '...')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
  return (e || 'No reason recorded').slice(0, 160)
}

/** The same reason as one run gave it, for a person to read: real numbers and names, without the "box ... failed" in front. */
const exampleOf = (error: string | null | undefined): string => (error ?? '').replace(/^box "[^"]+" failed:\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, 240) || 'No reason recorded'

const ESCAPE_LIKE = /[\\%_]/g

/** Read views for the Runs and Review screens, and the review answer that resumes a paused run. */
/**
 * What a review shows of the input of its run. For a turn of a conversation (the condition is the engine's own, see
 * `chatTurn` there) that is the message alone: the input of such a run also carries the settings of the assistant
 * (instructions, model, collections, tables) and the earlier turns, and everybody who may read reviews would read them.
 */
const sourceFor = (r: { trigger_kind?: string | null; mode?: string | null; meta?: { replay?: { chatTurn?: boolean } } | null }, input: unknown): unknown =>
  (r.trigger_kind === 'chat' || (r.mode === 'replay' && r.meta?.replay?.chatTurn === true)) && input && typeof input === 'object' ? { message: (input as { message?: unknown }).message } : input

export class RunsService {
  constructor(private root: DatabaseRoot, private queue: Queue, private executionKey?: Buffer) {}

  async list(tenantId: string, f: { workflow?: string; status?: string; limit?: number; mode?: string } = {}) {
    const rows = await this.root.forTenant(tenantId).query(
      `select id, workflow, bundle_id, status, mode, trigger_kind, customer, cost_usd, tokens, error, created_at, finished_at
       from runs where ($1::text is null or workflow = $1) and ($2::text is null or status = $2) and ($3::text is null or mode = $3)
       order by created_at desc limit $4`,
      [f.workflow ?? null, f.status ?? null, f.mode ?? null, f.limit ?? 50],
    )
    return rows.map((r) => ({ id: r.id, workflow: r.workflow, bundleId: r.bundle_id, status: r.status, mode: r.mode, trigger: r.trigger_kind, customer: r.customer, costUsd: r.cost_usd, tokens: r.tokens, error: r.error, createdAt: iso(r.created_at), finishedAt: iso(r.finished_at) }))
  }

  /**
   * The Runs screen: filters (status, workflow, trigger, customer, mode, dates, words), a sort, paging, counts per status for
   * the same filters, the choices each filter offers, and failures grouped by cause. `status` may list several, comma separated.
   */
  async search(tenantId: string, f: RunFilter = {}) {
    const db = this.root.forTenant(tenantId)
    const limit = Math.min(Math.max(Math.floor(f.limit ?? 50), 1), 200)
    const offset = Math.max(Math.floor(f.offset ?? 0), 0)
    const statuses = (f.status ?? '').split(',').map((x) => x.trim()).filter(Boolean)
    const filters = (withStatus: boolean) => {
      const args: unknown[] = []
      const arg = (v: unknown) => (args.push(v), `$${args.length}`)
      const w: string[] = []
      if (f.workflow) w.push(`r.workflow = ${arg(f.workflow)}`)
      if (f.trigger) w.push(`r.trigger_kind = ${arg(f.trigger)}`)
      if (f.customer) w.push(f.customer === '(none)' ? 'r.customer is null' : `r.customer = ${arg(f.customer)}`)
      if (f.mode && f.mode !== 'all') w.push(`r.mode = any(${arg(f.mode.split(','))}::text[])`)
      for (const [v, op] of [[f.from, '>='], [f.to, '<=']] as const) {
        if (!v) continue
        if (Number.isNaN(new Date(v).getTime())) throw new BadRequestError(`"${v}" is not a date`)
        w.push(`r.created_at ${op} ${arg(new Date(v).toISOString())}::timestamptz`)
      }
      if (f.q?.trim()) {
        const a = arg(`%${f.q.trim().replace(ESCAPE_LIKE, (c) => `\\${c}`)}%`)
        w.push(`(r.id ilike ${a} or r.workflow ilike ${a} or coalesce(r.customer,'') ilike ${a} or coalesce(r.error,'') ilike ${a})`)
      }
      if (withStatus && statuses.length) w.push(`r.status = any(${arg(statuses)}::text[])`)
      return { where: w.length ? `where ${w.join(' and ')}` : '', args }
    }
    const orders = {
      newest: 'r.created_at desc',
      oldest: 'r.created_at asc',
      cost: 'r.cost_usd desc, r.created_at desc',
      duration: 'extract(epoch from (coalesce(r.finished_at, now()) - r.started_at)) desc nulls last, r.created_at desc',
    }
    const order = orders[f.sort ?? 'newest'] ?? orders.newest
    const main = filters(true)
    const rows = await db.query(
      `select r.id, r.workflow, r.bundle_id, r.status, r.mode, r.trigger_kind, r.customer, r.cost_usd, r.tokens, r.error, r.parent_run_id, r.created_at, r.started_at, r.finished_at,
         (select count(*)::int from node_runs n where n.run_id = r.id) as boxes,
         (select node_id from node_runs n where n.run_id = r.id and n.status = 'failed' order by n.started_at desc nulls last limit 1) as failed_node,
         coalesce(w.node_id, (select node_id from reviews v where v.run_id = r.id and v.status = 'asked' order by v.asked_at limit 1)) as waiting_node,
         coalesce(w.created_at, (select asked_at from reviews v where v.run_id = r.id and v.status = 'asked' order by v.asked_at limit 1)) as waiting_since,
         w.kind as waiting_kind, w.due_at as waiting_until,
         (select node_id from node_runs n where n.run_id = r.id order by n.started_at desc nulls last, n.visit desc limit 1) as last_node,
         (select coalesce(sum(n.ms),0)::int from node_runs n where n.run_id = r.id) as active_ms,
         left(coalesce(r.output->>'summary', r.input->>'subject', r.input->>'title'), 160) as about
       from runs r left join run_waits w on w.tenant_id = r.tenant_id and w.id = r.waiting_on ${main.where} order by ${order} limit ${limit} offset ${offset}`,
      main.args,
    )
    const total = (await db.query(`select count(*)::int as n, coalesce(sum(r.cost_usd),0)::float as cost from runs r ${main.where}`, main.args))[0]
    const loose = filters(false)
    const counts = await db.query(`select r.status, count(*)::int as n from runs r ${loose.where} group by r.status`, loose.args)
    const facet = async (col: string) => (await db.query(`select ${col} as v, count(*)::int as n from runs r where ${col} is not null and r.created_at > now() - interval '90 days' group by 1 order by n desc, 1 limit 100`)).map((r) => ({ value: r.v as string, runs: r.n as number }))
    const failed = await db.query(
      `select r.id, r.error, r.created_at, (select node_id from node_runs n where n.run_id = r.id and n.status = 'failed' order by n.started_at desc nulls last limit 1) as failed_node
       from runs r ${loose.where ? `${loose.where} and` : 'where'} r.status = 'failed' order by r.created_at desc limit 500`,
      loose.args,
    )
    const groups = new Map<string, { cause: string; example: string; nodeId: string | null; count: number; runIds: string[]; lastSeen: string }>()
    for (const r of failed) {
      const cause = causeOf(r.error)
      const key = `${r.failed_node ?? ''}|${cause}`
      const g = groups.get(key) ?? { cause, example: exampleOf(r.error), nodeId: (r.failed_node as string | null) ?? null, count: 0, runIds: [], lastSeen: iso(r.created_at)! }
      g.count++
      if (g.runIds.length < 3) g.runIds.push(r.id as string)
      groups.set(key, g)
    }
    return {
      items: rows.map((r) => {
        // a run waiting for a person has not been working all that time: its duration is the time its boxes ran
        const ms = r.status === 'waiting' ? (r.active_ms as number) : r.started_at ? Math.max(0, new Date(r.finished_at ?? Date.now()).getTime() - new Date(r.started_at).getTime()) : null
        const stopped = r.status === 'failed' ? r.failed_node ?? r.last_node : r.status === 'waiting' ? r.waiting_node ?? r.last_node : r.status === 'finished' ? null : r.last_node
        return {
          id: r.id as string, workflow: r.workflow as string, bundleId: r.bundle_id as string | null, status: r.status as string, mode: r.mode as string,
          trigger: r.trigger_kind as string | null, customer: r.customer as string | null, costUsd: r.cost_usd as number, tokens: r.tokens as number, error: r.error as string | null,
          parentRunId: r.parent_run_id as string | null, createdAt: iso(r.created_at), finishedAt: iso(r.finished_at), durationMs: ms, boxes: r.boxes as number,
          stoppedAt: (stopped as string | null) ?? null, waitingSince: iso(r.waiting_since),
          /** For a run that waits: what for (`person`, `time`, `message`, `child`) and when that ends by itself. */
          waitingFor: r.status === 'waiting' ? { kind: (r.waiting_kind ?? 'person') as WaitKind, until: iso(r.waiting_until) } : null,
          // from the recorded values, so what the recording hides stays hidden: a line with a hidden part says nothing in a list
          about: r.about && !hasRedaction(r.about) ? (r.about as string) : null,
        }
      }),
      total: total.n as number,
      totalCostUsd: total.cost as number,
      limit,
      offset,
      counts: Object.fromEntries(counts.map((r) => [r.status as string, r.n as number])),
      workflows: await facet('r.workflow'),
      triggers: await facet('r.trigger_kind'),
      customers: await facet('r.customer'),
      causes: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    }
  }

  /**
   * One run box by box: the run row, a row per box visit, reviews, and the event log. `summary` leaves the boxes, events and
   * prompt texts out: the run page reads those through `trace` and `step`, and asks for this again and again while a run goes on.
   */
  async get(tenantId: string, runId: string, o: { latestEvents?: number; summary?: boolean } = {}) {
    const db = this.root.forTenant(tenantId)
    const run = (await db.query('select * from runs where id = $1', [runId]))[0]
    if (!run) return undefined
    const nodes = o.summary ? [] : await db.query('select node_id, visit, attempt, status, input, output, error, port, started_at, finished_at, ms, model, prompt_versions, tokens_in, tokens_out, tokens_cached, tokens_cache_write, cost_usd from node_runs where run_id = $1 order by started_at, visit', [runId])
    const reviews = await db.query('select id, node_id, status, question, data, answer, answered_by, asked_at, answered_at, due_at, escalated_at, escalate_to, need from reviews where run_id = $1 order by asked_at', [runId])
    const votes = await votesFor(db, reviews)
    // what the run waited for besides people, and what it waits for now
    const waits = await db.query(`select id, node_id, visit, kind, state, due_at, created_at, ended_at, for_message from run_waits where run_id = $1 order by created_at, id`, [runId])
    const now = waits.find((w) => run.status === 'waiting' && w.id === run.waiting_on)
    const mail = await messagesOf(db, runId)
    const [caller] = run.caller_run_id ? await db.query('select id, workflow, status from runs where id = $1', [run.caller_run_id]) : []
    const called = await db.query(`select id, workflow, status, cost_usd, caller_wait_id, meta->'caller' as at, created_at from runs where caller_run_id = $1 order by created_at, id limit 200`, [runId])
    // the run page asks for the newest only: each event can carry a whole model or web call, and the page reloads
    const events = o.summary ? [] : await db.query('select * from (select seq, type, node_id, ts, data from events where run_id = $1 order by seq desc limit $2) e order by seq', [runId, o.latestEvents ?? null])
    const eventsTotal = o.latestEvents || o.summary ? Number((await db.query('select count(*)::int as n from events where run_id = $1', [runId]))[0]!.n) : events.length
    const texts = await usedTexts(db, nodes.flatMap((n) => (Array.isArray(n.prompt_versions) ? (n.prompt_versions as string[]) : [])))
    const [who] = run.customer ? await db.query('select name from client_customers where id = $1', [run.customer]) : []
    // for the line at the top of a run: which versions of the customer's texts its boxes really used
    const own = run.customer
      ? await db.query('select distinct l.key, l.version, l.mode from node_runs n join prompt_layers l on l.customer = $2 and n.prompt_versions ? l.id where n.run_id = $1 order by l.key, l.version', [runId, run.customer])
      : []
    const replays = await db.query('select id, status, mode, cost_usd, created_at from runs where parent_run_id = $1 order by created_at desc limit 20', [runId])
    const models = await db.query('select distinct model from node_runs where run_id = $1 and model is not null order by model', [runId])
    const runWith = models.length && run.bundle_id ? (await db.query(`select tuning->>'runWith' as model from bundles where id = $1`, [run.bundle_id]))[0]?.model : undefined
    // a box that failed has the name it asked for; the one that was asked is what the deployment runs with
    const answeredBy = [...new Set(models.map((m) => (runWith && isStandInModel(m.model) ? runWith : m.model) as string))]
    return {
      run: { answeredBy, startedAt: iso(run.started_at), id: run.id, workflow: run.workflow, bundleId: run.bundle_id, status: run.status, mode: run.mode, label: (run.meta?.label ?? 'live') as string, parentRunId: run.parent_run_id, trigger: run.trigger_kind, customer: run.customer, customerName: (who?.name ?? null) as string | null, usedCustomerTexts: own.map((l) => ({ key: l.key as string, version: l.version as number | null, mode: l.mode as 'add' | 'replace' })), recognised: (run.meta?.recognised ?? null) as Recognised | null, askedWorkflow: (run.source_workflow && run.source_workflow !== run.workflow ? run.source_workflow : null) as string | null, input: run.input, output: run.output, error: run.error, costUsd: run.cost_usd, tokens: run.tokens, steps: run.steps, createdAt: iso(run.created_at), finishedAt: iso(run.finished_at), purged: !!run.meta?.purged },
      nodes: nodes.map((n) => ({ nodeId: n.node_id, visit: n.visit, attempt: n.attempt, status: n.status, input: n.input, output: n.output, error: n.error, port: n.port, startedAt: iso(n.started_at), finishedAt: iso(n.finished_at), ms: n.ms, model: n.model, promptVersions: n.prompt_versions, tokensIn: n.tokens_in, tokensOut: n.tokens_out, cachedTokens: n.tokens_cached, cacheWriteTokens: n.tokens_cache_write, costUsd: n.cost_usd })),
      reviews: reviews.map((r) => ({ id: r.id, nodeId: r.node_id, status: r.status, question: r.question, data: r.data, answer: r.answer, answeredBy: r.answered_by, askedAt: iso(r.asked_at), answeredAt: iso(r.answered_at), ...reviewTerms(r, votes) })),
      waits: waits.filter((w) => w.kind !== 'person').map((w) => ({ id: w.id as string, nodeId: w.node_id as string, visit: w.visit as number, kind: w.kind as WaitKind, state: w.state as WaitState, until: iso(w.due_at), startedAt: iso(w.created_at), endedAt: iso(w.ended_at) })),
      ...mail,
      /** The run whose box started this one, and the runs that boxes of this one started. */
      caller: caller ? { id: caller.id as string, workflow: caller.workflow as string, status: caller.status as string } : null,
      called: called.map((r) => ({ id: r.id as string, workflow: r.workflow as string, status: r.status as string, costUsd: Number(r.cost_usd ?? 0), nodeId: (r.at?.nodeId ?? null) as string | null, visit: (r.at?.visit ?? 1) as number, waits: !!r.caller_wait_id, createdAt: iso(r.created_at) })),
      /** The one thing a waiting run is paused at. `who` was asked by email. */
      waitingFor: now ? { who: mail.messages.find((m) => m.id === now.for_message)?.to ?? null, id: now.id as string, nodeId: now.node_id as string, kind: now.kind as WaitKind, since: iso(now.created_at), until: iso(now.due_at) } : null,
      events: events.map((e) => ({ seq: e.seq, type: e.type, nodeId: e.node_id, ts: iso(e.ts), data: e.data })),
      eventsTotal,
      /** The texts the boxes ran with, by id (a box's promptVersions lists the ids): prompt versions, the texts added for a customer, and memories. */
      ...texts,
      /** Runs made from this one by Replay or Rerun from a box. */
      replays: replays.map((r) => ({ id: r.id as string, status: r.status as string, mode: r.mode as string, costUsd: r.cost_usd as number, createdAt: iso(r.created_at) })),
    }
  }

  /** The run as a tree of spans: how long each box, item, try, call and wait took, and what it cost. */
  trace(tenantId: string, runId: string, o: { limit?: number } = {}) {
    return runTrace(this.root.forTenant(tenantId), runId, o)
  }

  /** The children of one span of the trace, a page at a time. */
  traceSpan(tenantId: string, runId: string, span: string, o: { offset?: number; limit?: number } = {}) {
    return spanChildren(this.root.forTenant(tenantId), runId, span, o)
  }

  /** One visit of a box with its data, calls, tries, reviews and prompt texts. */
  step(tenantId: string, runId: string, nodeId: string, visit = 1, o: { after?: number } = {}) {
    return runStep(this.root.forTenant(tenantId), runId, nodeId, visit, o)
  }

  /** New events of a run after a sequence number, for the live view (poll or stream). */
  async eventsAfter(tenantId: string, runId: string, afterSeq = 0) {
    const rows = await this.root.forTenant(tenantId).query('select seq, type, node_id, ts, data from events where run_id = $1 and seq > $2 order by seq', [runId, afterSeq])
    return rows.map((e) => ({ seq: e.seq, type: e.type, nodeId: e.node_id, ts: iso(e.ts), data: e.data }))
  }

  /** One box over time (the box drawer's Runs tab): its recent visits in live runs, newest first. */
  async boxHistory(tenantId: string, workflow: string, nodeId: string, limit = 50) {
    const rows = await this.root.forTenant(tenantId).query(
      `select n.run_id, n.visit, n.status, n.port, n.ms, n.cost_usd, n.tokens_in, n.tokens_out, n.model, n.error, n.started_at, r.bundle_id, r.customer
       from node_runs n join runs r on r.id = n.run_id
       where r.workflow = $1 and r.mode = 'live' and n.node_id = $2 order by n.started_at desc nulls last limit $3`,
      [workflow, nodeId, limit],
    )
    return rows.map((r) => ({ runId: r.run_id, visit: r.visit, status: r.status, port: r.port, ms: r.ms, costUsd: r.cost_usd, tokensIn: r.tokens_in, tokensOut: r.tokens_out, model: r.model, error: r.error, startedAt: iso(r.started_at), bundleId: r.bundle_id, customer: r.customer }))
  }

  /**
   * One review with the run it belongs to and where it stands in its workflow (the Review screen's detail pane). Hidden values are given only while it waits for an
   * answer. `liveOnly`: for people who are not shown test and draft runs, such a review is not there.
   */
  async review(tenantId: string, reviewId: string, o: { liveOnly?: boolean } = {}) {
    const db = this.root.forTenant(tenantId)
    const r = (await db.query(
      `select v.id, v.run_id, v.node_id, v.workflow, v.status, v.question, v.data, v.private_data, v.options, v.answer, v.answered_by, v.asked_at, v.answered_at, v.due_at, v.escalated_at, v.escalate_to, v.need, u.customer, u.status as run_status
       from reviews v join runs u on u.id = v.run_id where v.id = $1 and ($2::boolean is not true or u.mode = 'live')`,
      [reviewId, o.liveOnly ?? false],
    ))[0]
    if (!r) throw new NotFoundError(`review ${reviewId} not found`)
    const way = await reviewPath(db, { runId: r.run_id, nodeId: r.node_id, until: r.status === 'asked' ? null : r.asked_at, data: r.data })
    return { id: r.id, runId: r.run_id, nodeId: r.node_id, workflow: r.workflow, status: r.status, question: r.question, data: r.status === 'asked' ? workingValue([tenantId, r.id, 'data'], r.data, r.private_data, this.executionKey) : r.data, options: r.options, answer: r.answer, answeredBy: r.answered_by, askedAt: iso(r.asked_at), answeredAt: iso(r.answered_at), customer: r.customer, runStatus: r.run_status, ...reviewTerms(r, await votesFor(db, [r])), ...way }
  }

  /** What people changed in reviews: the raw material for memory and prompt proposals. */
  async feedback(tenantId: string, limit = 50, offset = 0) {
    // used later: also the times a memory learned from the correction went into a prompt
    const rows = await this.root.forTenant(tenantId).query(
      `select f.id, f.review_id, f.run_id, f.node_id, f.before, f.after, f.created_at,
         greatest(f.used_later, (select coalesce(sum(m.uses),0)::int from memories m where m.evidence @> jsonb_build_array(jsonb_build_object('id', f.id)))) as used_later
       from feedback f order by f.created_at desc, f.id desc limit $1 offset $2`,
      [limit, Math.max(offset, 0)],
    )
    return rows.map((r) => ({ id: r.id, reviewId: r.review_id, runId: r.run_id, nodeId: r.node_id, before: r.before, after: r.after, usedLater: r.used_later, createdAt: iso(r.created_at) }))
  }

  /**
   * The people's queue, oldest first. Each item carries what the person needs to decide: the review's data (the result of the
   * box before), the run's own input (the email or document), who it is for and what started the run.
   */
  async openReviews(tenantId: string, o: { liveOnly?: boolean } = {}) {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query(
      // corrections are counted once for every box, not once for every waiting review
      `with corrections as materialized (
         select fr.workflow, f.node_id, count(*)::int as n from feedback f join runs fr on fr.id = f.run_id group by fr.workflow, f.node_id
       )
       select r.id, r.run_id, r.node_id, r.workflow, r.question, r.data, r.private_data, r.options, r.asked_at, r.due_at, r.escalated_at, r.escalate_to, r.need, u.customer, u.trigger_kind, u.mode, u.meta, u.input as run_input, u.private_input,
         coalesce(c.n, 0) as corrections_before
       from reviews r join runs u on u.id = r.run_id left join corrections c on c.workflow = r.workflow and c.node_id = r.node_id
       where r.status = 'asked' and ($1::boolean is not true or u.mode = 'live') order by r.asked_at`,
      [o.liveOnly ?? false],
    )
    const votes = await votesFor(db, rows)
    return rows.map((r) => ({
      id: r.id, runId: r.run_id, nodeId: r.node_id, workflow: r.workflow, question: r.question,
      data: workingValue([tenantId, r.id, 'data'], r.data, r.private_data, this.executionKey),
      options: r.options, askedAt: iso(r.asked_at), customer: r.customer, trigger: r.trigger_kind as string | null,
      source: sourceFor(r, workingValue([tenantId, r.run_id, 'input'], { input: r.run_input }, r.private_input, this.executionKey).input),
      correctionsBefore: r.corrections_before as number,
      ...reviewTerms(r, votes),
    }))
  }

  /**
   * Reviews that people have answered, newest first, with what they decided, what they changed, how long it waited, and whether
   * the correction was used again (a memory made from that run that is now approved, and how often it has been used).
   */
  async reviewHistory(tenantId: string, o: { limit?: number; offset?: number; workflow?: string; show?: 'corrected' | 'rejected'; liveOnly?: boolean } = {}) {
    const rows = await this.root.forTenant(tenantId).query(
      `select v.id, v.run_id, v.node_id, v.workflow, v.question, v.data, v.answer, v.answered_by, v.asked_at, v.answered_at, u.customer, u.trigger_kind, u.mode, u.meta, u.input as run_input,
         f.before as fb_before, f.after as fb_after, f.used_later,
         (select count(*)::int from memories m where ((m.evidence is null and m.source_run_id = v.run_id) or m.evidence @> jsonb_build_array(jsonb_build_object('id', f.id))) and m.status <> 'rejected') as memories_made,
         (select coalesce(sum(m.uses),0)::int from memories m where ((m.evidence is null and m.source_run_id = v.run_id) or m.evidence @> jsonb_build_array(jsonb_build_object('id', f.id))) and m.status = 'approved') as memory_uses,
         (select count(*)::int from memories m where ((m.evidence is null and m.source_run_id = v.run_id) or m.evidence @> jsonb_build_array(jsonb_build_object('id', f.id))) and m.status = 'approved') as memories_approved
       from reviews v join runs u on u.id = v.run_id left join feedback f on f.review_id = v.id
       where v.status = 'answered' and ($3::text is null or v.workflow = $3) and ($5::boolean is not true or u.mode = 'live')
         and ($4::text is null or case $4 when 'corrected' then jsonb_typeof(v.answer->'changes') = 'object' and v.answer->'changes' <> '{}'::jsonb else coalesce(v.answer->>'decision', '') ilike '%reject%' end)
       order by v.answered_at desc nulls last, v.id desc limit $1 offset $2`,
      [Math.min(Math.max(o.limit ?? 50, 1), 200), Math.max(o.offset ?? 0, 0), o.workflow ?? null, o.show ?? null, o.liveOnly ?? false],
    )
    return rows.map((r) => {
      const a = (r.answer ?? {}) as { decision?: string; changes?: Record<string, unknown>; comment?: string }
      return {
        id: r.id as string, runId: r.run_id as string, nodeId: r.node_id as string, workflow: r.workflow as string, question: r.question as string, customer: r.customer as string | null, trigger: r.trigger_kind as string | null,
        data: r.data, source: sourceFor(r, r.run_input), decision: a.decision ?? null, changes: a.changes ?? null, comment: a.comment ?? null, answeredBy: r.answered_by as string | null,
        askedAt: iso(r.asked_at), answeredAt: iso(r.answered_at), waitedMs: r.asked_at && r.answered_at ? new Date(r.answered_at).getTime() - new Date(r.asked_at).getTime() : null,
        corrected: !!(a.changes && Object.keys(a.changes).length),
        reuse: { usedLater: (r.used_later as number | null) ?? 0, memoriesMade: r.memories_made as number, memoriesApproved: r.memories_approved as number, memoryUses: r.memory_uses as number },
      }
    })
  }

  /**
   * Records the answer and puts a resume message on the queue. The first answer wins: the row is updated only
   * while it is still `asked`, and a later or repeated call wakes the run with the stored answer. A later call with a
   * different decision or a correction that differs is told it lost (a conflict), never that it was taken. The queue
   * message is added on every call (its dedupe key makes that harmless), so a call that died between the two
   * steps is repaired by the next one.
   *
   * Where two people have to approve, this is one person's vote: `left` says how many more have to say yes.
   */
  async answerReview(tenantId: string, reviewId: string, given: HumanAnswer, o: AnswerOrigin = {}): Promise<{ runId: string; left?: number }> {
    const db = this.root.forTenant(tenantId)
    let answer = given
    const r = (await db.query('select id, run_id, status, options, need from reviews where id = $1', [reviewId]))[0]
    if (!r) throw new NotFoundError(`review ${reviewId} not found`)
    const closed = (status: string) => {
      if (status === 'cancelled') throw new ConflictError(`review ${reviewId} was closed because its run was cancelled`)
      if (status === 'expired') throw new ConflictError('nobody answered this review in time, so the run went on without an answer')
    }
    closed(r.status)
    const options = (r.options ?? []) as string[]
    if (options.length && !options.includes(answer.decision)) throw new BadRequestError(`decision "${answer.decision}" is not one of the review options: ${options.join(', ')}`)
    if (answer.changes && hasRedaction(answer.changes)) throw new BadRequestError('Cannot submit redacted placeholder values in review changes.')
    const safe = await recording(db, tenantId)
    const prepare = (a: HumanAnswer) => {
      const recorded = safe.json(a)
      return { recorded, pending: recorded === JSON.stringify(a) ? null : sealState([tenantId, r.run_id, 'resume'], JSON.stringify(a), this.executionKey) }
    }
    let { recorded, pending } = prepare(answer)
    // A correction with hidden values is only stored as markers, so two different ones would look alike: a keyed
    // fingerprint of the real one tells them apart. A credential or a custom hidden field gets no fingerprint.
    const check = pending && answer.changes && !/\[REDACTED_(SECRET|CUSTOM)\]/.test(recorded)
      ? createHmac('sha256', this.executionKey ?? executionKey()).update(JSON.stringify([tenantId, reviewId, stableHash(answer.changes)])).digest('hex')
      : null
    let left = 0
    // the answer that counts and its audit row are written together, or neither is
    const won = await db.transaction(async (tx) => {
      if (r.need > 1) {
        const vote = await this.vote(tx, tenantId, r as { id: string; run_id: string; need: number }, given, o)
        if (vote === 'over') return []
        if (typeof vote === 'number') { left = vote; return [] }
        answer = vote
        ;({ recorded, pending } = prepare(answer))
      }
      const rows = await tx.query(
        `update reviews set status = 'answered', answer = $2::jsonb, answered_by = $3, pending_answer = $4, answer_check = $5, answered_at = now() where id = $1 and status = 'asked' returning id`,
        [reviewId, recorded, answer.by ?? null, pending, check],
      )
      if (rows.length) {
        await endWait(tx, tenantId, reviewId, { state: 'answered' })
        // names of the corrected fields only: no values and no comment
        const detail = { decision: answer.decision, via: o.via, runId: r.run_id, changed: Object.keys(answer.changes ?? {}), slackUser: o.slackUser }
        await tx.query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,'review.answered',$3,$4::jsonb)`, [tenantId, answer.by ?? 'system', reviewId, JSON.stringify(detail)])
      }
      return rows
    })
    if (left) return { runId: r.run_id, left }
    let stored: HumanAnswer | null = answer
    let sealed: string | null = pending
    let by: string | null = null
    let storedCheck: string | null = check
    if (!won.length) {
      const now = (await db.query('select status, answer, pending_answer, answer_check, answered_by from reviews where id = $1', [reviewId]))[0]
      // a cancel, or the end of the time, can land between the read above and the update
      closed(now.status)
      stored = now.answer
      sealed = now.pending_answer
      by = now.answered_by
      storedCheck = now.answer_check
    }
    const payload: RunJob | null = sealed
      ? { type: 'sealedResume', runId: r.run_id, state: sealed, reviewId }
      : stored ? { type: 'resume', runId: r.run_id, answer: stored, reviewId } : null
    if (payload) await this.queue.enqueue({ tenantId, queue: RUN_QUEUE, payload, dedupeKey: `resume:${reviewId}` })
    if (sealed) await db.query('update reviews set pending_answer = null where id = $1', [reviewId])
    // with a fingerprint on the row the later correction needs the same one; without, the recorded forms are compared
    const same = () => (storedCheck ? storedCheck === check : stableHash(answer.changes) === stableHash(stored!.changes ?? {}))
    if (!stored || !agreesWith(answer, stored, same)) throw new ConflictError(`review ${reviewId} was already answered${by ? ` by ${by}` : ''}${stored ? `: ${stored.decision}` : ''}`)
    return { runId: r.run_id }
  }

  /**
   * One person's answer to a review that more than one has to approve. The review row is locked, so two people who press
   * at the same moment are counted one after the other. Gives back the answer when this vote decides it, how many yeses are
   * still missing when it does not, or `over` when the review has ended.
   */
  private async vote(tx: Database, tenantId: string, r: { id: string; run_id: string; need: number }, answer: HumanAnswer, o: AnswerOrigin): Promise<HumanAnswer | number | 'over'> {
    const voter = o.voter?.trim().toLowerCase()
    if (!voter) throw new BadRequestError(`${r.need} people have to approve this, each signed in with an account of their own. This answer has no account.`)
    if (Object.keys(answer.changes ?? {}).length) throw new BadRequestError('The data cannot be changed when two people have to approve it. Reject it and say why.')
    const [now] = await tx.query('select status from reviews where id = $1 for update', [r.id])
    if (now!.status !== 'asked') return 'over'
    const scope = [tenantId, r.id, voter, 'comment']
    const comment = answer.comment === undefined ? null : (await recording(tx, tenantId)).text(answer.comment)
    const added = await tx.query(
      `insert into review_votes (tenant_id, review_id, voter, decision, comment, private_comment, via) values ($1,$2,$3,$4,$5,$6,$7) on conflict (tenant_id, review_id, voter) do nothing returning voter`,
      [tenantId, r.id, voter, answer.decision, comment, comment === null || comment === answer.comment ? null : sealState(scope, answer.comment!, this.executionKey), o.via ?? null],
    )
    const votes = await tx.query('select voter, decision, comment, private_comment from review_votes where review_id = $1 order by created_at, voter', [r.id])
    if (added.length) {
      await tx.query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,'review.voted',$3,$4::jsonb)`, [tenantId, voter, r.id, JSON.stringify({ decision: answer.decision, via: o.via, runId: r.run_id, slackUser: o.slackUser })])
    } else {
      const before = votes.find((v) => v.voter === voter)!.decision
      if (before !== answer.decision) throw new ConflictError(`you already answered this review: ${before}`)
    }
    const yes = votes.filter((v) => v.decision === 'approved')
    if (answer.decision === 'approved' && yes.length < r.need) return r.need - yes.length
    const decided = answer.decision === 'approved' ? yes : votes.filter((v) => v.voter === voter)
    const said = decided.map((v) => (v.private_comment ? openState([tenantId, r.id, v.voter, 'comment'], v.private_comment, this.executionKey) : v.comment) as string | null).filter(Boolean)
    return { decision: answer.decision, by: decided.map((v) => v.voter).join(', '), ...(said.length ? { comment: said.join(' / ') } : {}) }
  }

  /**
   * Cancels a queued, running or waiting run and closes its open reviews. A run that is over is left alone. Returns
   * whether anything changed. The runs it waits for are cancelled with it, and a run that waits for this one goes on by
   * its exit for a failure. Each is a step of its own, so that no two cancels wait for each other; the sweep for lost
   * runs does what a stop in between left.
   */
  async cancel(tenantId: string, runId: string): Promise<boolean> {
    if (!(await this.cancelOne(tenantId, runId))) return false
    const db = this.root.forTenant(tenantId)
    const caller = await endCallerWait(db, tenantId, runId, this.executionKey)
    if (caller) await this.queue.enqueue(wakeUp(tenantId, caller.runId, caller.waitId))
    for (const r of await db.query(`select id from runs where caller_run_id = $1 and caller_wait_id is not null and status in ('queued','running','waiting')`, [runId])) await this.cancel(tenantId, r.id)
    return true
  }

  private async cancelOne(tenantId: string, runId: string): Promise<boolean> {
    return this.root.forTenant(tenantId).transaction(async (tx) => {
      const rows = await tx.query(`update runs set status = 'cancelled', waiting_on = null, active_state = null, finished_at = now() where id = $1 and status in ('queued','running','waiting') returning id`, [runId])
      if (!rows.length) return false
      await tx.query('delete from checkpoint_writes where thread_id = $1', [runId])
      await tx.query('delete from checkpoints where thread_id = $1', [runId])
      // a box that was working is over too; the pass that runs it sees the cancel and stops
      await tx.query(`update node_runs set status = 'cancelled', finished_at = now() where run_id = $1 and status in ('running','retrying')`, [runId])
      await tx.query(`update reviews set status = 'cancelled' where run_id = $1 and status = 'asked'`, [runId])
      await closeWaits(tx, runId)
      // the same lock the event recorder takes (see lockRunLog), before the last sequence number is read
      await tx.query('select pg_advisory_xact_lock(2, hashtext($1))', [runId])
      await tx.query(`insert into events (tenant_id, run_id, seq, type, ts, data) select $1, $2, coalesce(max(seq),0)+1, 'run.cancelled', now(), '{}'::jsonb from events where run_id = $2`, [tenantId, runId])
      return true
    })
  }
}

/**
 * Takes run jobs off the queue and runs them. Many workers can run at once (the queue hands each message
 * to one). A job that throws is retried by the queue; when attempts are used up the run is marked failed.
 */
export class Worker {
  constructor(
    private queue: Queue,
    private engine: RunProcessor,
    private o: {
      executionKey?: Buffer
      workerId?: string
      retryInMs?: number
      /** How often a busy worker tells the queue it is alive (must be well under the queue's stale time). */
      heartbeatMs?: number
      /** How long `stop` waits for the jobs in hand before it hands them back. Must be shorter than the stop grace of whatever runs the process. */
      drainMs?: number
      /** Ignored: the queue decides when a message has used its attempts. */
      maxAttempts?: number
      log?: Logger
    } = {},
  ) {}

  /** One per job in hand. */
  private jobs = new Set<AbortController>()

  /** Handle one message. Returns false when the queue was empty. */
  async tick(): Promise<boolean> {
    const msg = await this.queue.claim(RUN_QUEUE, { workerId: this.o.workerId })
    if (!msg) return false
    const job = msg.payload as RunJob
    // another worker may have taken the message (this one looked dead for too long): then this pass must stop
    const lost = new AbortController()
    this.jobs.add(lost)
    const what = { workspace: msg.tenantId, run: job.runId, job: msg.id, type: job.type, attempt: msg.attempts }
    const started = Date.now()
    this.o.log?.info('run job started', what)
    const beat = setInterval(() => void this.queue.touch(msg.id, msg.attempts).then((mine) => { if (mine === false) lost.abort(new Error('another worker took this run over')) }).catch(() => {}), this.o.heartbeatMs ?? 30_000)
    try {
      const resume = job.type === 'sealedResume'
        ? JSON.parse(openState([msg.tenantId, job.runId, 'resume'], job.state, this.o.executionKey))
        : job.type === 'resume' ? job.answer : undefined
      const reviewId = job.type === 'resume' || job.type === 'sealedResume' ? job.reviewId : undefined
      const r = await this.engine.process(msg.tenantId, job.runId, resume, { signal: lost.signal, ...(reviewId ? { reviewId } : {}), ...(job.type === 'wake' ? { waitId: job.waitId } : {}) })
      // a box with retry_for waits for its next round: the run starts again then, from its checkpoint
      if (r.retryAt) await this.queue.enqueue({ tenantId: msg.tenantId, queue: RUN_QUEUE, payload: { type: 'start', runId: job.runId } satisfies RunJob, runAt: r.retryAt, dedupeKey: `retry:${job.runId}:${r.retryAt.toISOString()}` })
      await this.queue.complete(msg.id, msg.attempts)
      this.o.log?.info('run job finished', { ...what, status: r.status, ms: Date.now() - started })
    } catch (e) {
      // stopped by us, and the pass is over: the message goes back as it was, and the next worker goes on from the checkpoint
      if (lost.signal.reason instanceof Shutdown) {
        await this.queue.release(msg.id, msg.attempts)
        return true
      }
      const text = redactor().text(String((e as Error).message ?? e))
      const { final } = await this.queue.fail(msg.id, text, { retryInMs: this.o.retryInMs ?? backoffMs(msg.attempts), attempts: msg.attempts })
      this.o.log?.warn('run job failed', { workspace: msg.tenantId, run: job.runId, final, error: text })
      if (final) await this.engine.markFailed(msg.tenantId, job.runId, `worker gave up: ${text}`)
    } finally {
      clearInterval(beat)
      this.jobs.delete(lost)
    }
    return true
  }
  /** Process until the queue is empty. */
  async drain(max = 1000): Promise<number> {
    let n = 0
    while (n < max && (await this.tick())) n++
    return n
  }

  private lastTrouble?: { text: string; at: number }

  /** `tick` for a loop that must go on: a queue that cannot be read is logged, at most once a minute for one message. */
  async safeTick(): Promise<boolean> {
    try {
      return await this.tick()
    } catch (e) {
      const text = String((e as Error).message ?? e)
      if (this.lastTrouble?.text !== text || Date.now() - this.lastTrouble.at >= 60_000) {
        this.lastTrouble = { text, at: Date.now() }
        this.o.log?.error('worker could not take a job', { error: e })
      }
      return false
    }
  }

  /**
   * Poll until `stop()` is called, with `concurrency` jobs at a time. `around` wraps every pass (the health address
   * of `ops worker` uses it). `stop` waits `drainMs` for the jobs in hand and then hands them back.
   */
  loop(pollMs = 500, concurrency = 1, around: (pass: () => Promise<boolean>) => Promise<boolean> = (pass) => pass()): { stop: (drainMs?: number) => Promise<void> } {
    let stopped = false
    const lane = async () => {
      while (!stopped) {
        const did = await around(() => this.safeTick())
        if (!did) await new Promise((r) => setTimeout(r, pollMs))
      }
    }
    const done = Promise.all(Array.from({ length: concurrency }, lane))
    return {
      stop: async (drainMs = this.o.drainMs ?? 20_000) => {
        stopped = true
        const late = setTimeout(() => this.jobs.forEach((job) => job.abort(new Shutdown())), drainMs)
        await done
        clearTimeout(late)
      },
    }
  }
}
