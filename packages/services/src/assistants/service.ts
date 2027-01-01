import { BadRequestError, ConflictError, NotFoundError, newId } from '@ap/core'
import { hasRedaction, recording, type Assistant, type AssistantReply, type AssistantSettings, type AssistantTurnInput, type Conversation, type ConversationTurn, type Database, type DatabaseRoot, type HumanAnswer, type TurnCost } from '@ap/ports'
import type { DeploymentService } from '../deployments.ts'
import type { PromptService } from '../prompts.ts'
import { ASSISTANT_BOX, assistantWorkflow, notAChatWorkflow, ownWorkflow } from './template.ts'
import { conversationOf, historyOf, isReply, missesInARow, personWords, turnOf } from './turns.ts'

export interface AssistantDeps {
  root: DatabaseRoot
  deployments: Pick<DeploymentService, 'createBundle' | 'promote' | 'labels' | 'get'>
  prompts: Pick<PromptService, 'versions' | 'addVersion'>
  /** Starts the run of a turn. The request id makes a second call give the same run, not a second one. */
  starter: { api(tenantId: string, workflow: string, body: unknown, o: { requestId?: string; customer?: string; kind?: string }): Promise<{ runId: string; deduped: boolean }> }
  /** Reads settings that a person sent or that were saved earlier: fills in what is missing and refuses what is wrong. */
  settings: (value: unknown) => AssistantSettings
  /** The first version of each prompt of the assistant box, by key. Put in the prompt store of a workspace that has none yet. */
  promptTexts: Record<string, string>
  /**
   * Whose a collection of documents is and which workflows may search it, or nothing when there is none of that name.
   * With it, an assistant cannot be saved with a collection in its list that its turns would be refused. Without it
   * nothing is checked when an assistant is saved, and a refusal shows only in the turn.
   */
  collection?: (tenantId: string, name: string) => Promise<{ customer: string | null; workflows: string[] | null } | undefined>
  /**
   * Runs one pass of the worker, and says whether there was work. Given only when the worker lives in this process
   * (the embedded database). Without it `ask` only waits, and a worker process does the work.
   */
  kick?: () => Promise<unknown>
  /** How long `ask` waits for the run of a turn before it gives back the turn as still pending. Default: 60 seconds. */
  waitMs?: number
  /** How long `ask` sleeps between two looks at the run when there was nothing to do. Default: 100 milliseconds. */
  pollMs?: number
}

export interface AssistantInput {
  /** Left out, it is made from the title. It is part of the name of the workflow, so lowercase letters, digits and dashes only. */
  name?: string
  title: string
  settings?: unknown
  /** Another workflow that starts with the chat trigger. Left out, the assistant gets its own. */
  workflow?: string | null
}
export type AssistantChange = Partial<Omit<AssistantInput, 'name'>>

export interface AskInput {
  message: string
  /** Left out, a new conversation starts. */
  conversation?: string
  /** The customer key. On a conversation that exists it has to be the one the conversation started with. */
  customer?: string
  /** Who sends the message: an account of the client, or a name the caller vouches for. */
  by: string
  /**
   * For this turn only, the collections it reads in place of what the settings say. A caller that may reach only some
   * of a customer's collections names them here, and the turn then reads no others of that customer.
   */
  reads?: { knowledge: string[]; customerKnowledge: boolean }
  /**
   * Called once, at the moment a run exists for the turn. A caller that counts messages learns from it whether a
   * call that failed had started anything: when it was never called, nothing of the message is kept.
   */
  started?: (runId: string) => void
}
/** `turn` is the turn of the assistant: still `pending` when the run took longer than `ask` waits. */
export interface AskResult { conversation: Conversation; turn: ConversationTurn; settings: AssistantSettings }
export interface ConversationRecord { conversation: Conversation; turns: ConversationTurn[]; settings: AssistantSettings }

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
const MAX_NAME = 40
const MAX_MESSAGE = 20_000
/** A turn that was stored but whose run was never started (the program stopped in between) is given up after this long. */
const NEVER_STARTED_MS = 30_000
const ENDED = ['finished', 'failed', 'cancelled']
/** What a second message is told while the first is still being answered. */
export const STILL_ANSWERING = 'The assistant is still answering the last message of this conversation. Send the next one when that answer is there.'
const PENDING = STILL_ANSWERING
/** What a call is told when a text of it holds a zero character. */
export const NO_ZERO = 'A text of this call holds a zero character (\\u0000), which cannot be kept. Take it out and send the call again.'
/** What a call is told when a text of it holds one half of a character pair with no other half next to it. */
export const NO_HALF = 'A text of this call holds half of a character (one half of a surrogate pair, such as \\ud800, with no other half next to it), which cannot be kept. A text that was cut in the middle of an emoji ends like this. Take it out and send the call again.'
/** One half of a character pair that stands alone: a first half with no second half after it, or a second half with no first half before it. */
const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/**
 * Why a text cannot be kept by the database, in plain words, or nothing when it can: it holds a zero character, or
 * half of a character pair. The database refuses both in its own words, so a caller asks here first.
 */
export function cannotKeep(text: string): string | undefined {
  return text.includes('\u0000') ? NO_ZERO : HALF.test(text) ? NO_HALF : undefined
}

const nameFrom = (title: string): string =>
  title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_NAME).replace(/-+$/, '')
const isUnique = (e: unknown) => (e as { code?: string })?.code === '23505'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const object = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

interface RunState { id: string; status: string; error: string | null; cost_usd: number | null; bundle_id: string | null; waits_for: string | null }

/**
 * Chat assistants and their conversations. An assistant is a set of settings and a workflow; every message of a
 * conversation is one recorded run of that workflow, and what is stored here of a turn is read from that run.
 * Nothing here gives a turn out: the routes pass every turn through `viewFor`. See docs/assistants.md.
 */
export class AssistantService {
  constructor(readonly deps: AssistantDeps) {}

  private db(tenantId: string): Database {
    return this.deps.root.forTenant(tenantId)
  }

  private assistantOf(r: Record<string, any>): Assistant {
    // read through the schema, so settings saved before a field existed have it with its default
    return { name: r.name, title: r.title, settings: this.deps.settings(r.settings ?? {}), workflow: r.workflow, revision: r.revision, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() }
  }

  async list(tenantId: string): Promise<Assistant[]> {
    return (await this.db(tenantId).query('select * from assistants order by name')).map((r) => this.assistantOf(r))
  }

  async get(tenantId: string, name: string): Promise<Assistant> {
    const [r] = await this.db(tenantId).query('select * from assistants where name = $1', [name])
    if (!r) throw new NotFoundError(`no assistant "${name}"`)
    return this.assistantOf(r)
  }

  /** Makes an assistant and, unless it names another workflow, deploys its own as live. */
  async create(tenantId: string, a: AssistantInput, by?: string): Promise<Assistant> {
    const title = cleanTitle(a.title)
    const name = (a.name ?? nameFrom(title)).trim()
    if (!NAME.test(name) || name.length > MAX_NAME) throw new BadRequestError(`"${name}" cannot be the name of an assistant. Use lowercase letters, digits and dashes, at most ${MAX_NAME} characters.`)
    // GET /v1/assistants/tools is the list of tool names, so an assistant of that name could not be read
    if (name === 'tools') throw new BadRequestError('An assistant cannot be called "tools". Choose another name.')
    const db = this.db(tenantId)
    if ((await db.query('select 1 from assistants where name = $1', [name])).length) throw new ConflictError(`there is already an assistant "${name}"`)
    const settings = this.deps.settings(a.settings ?? {})
    const workflow = a.workflow?.trim() || ownWorkflow(name)
    // before anything is deployed: an assistant that is refused leaves nothing behind
    await this.checkCollections(tenantId, settings.knowledge, workflow)
    if (workflow === ownWorkflow(name)) await this.deployOwn(tenantId, name, settings, by)
    else await this.checkWorkflow(tenantId, workflow)
    try {
      await db.query('insert into assistants (tenant_id, name, title, settings, workflow, created_by) values ($1,$2,$3,$4::jsonb,$5,$6)', [tenantId, name, title, JSON.stringify(settings), workflow, by ?? null])
    } catch (e) {
      if (isUnique(e)) throw new ConflictError(`there is already an assistant "${name}"`)
      throw e
    }
    await this.audit(db, tenantId, by, 'assistant.created', name, { workflow })
    return this.get(tenantId, name)
  }

  /**
   * Changes the title, the settings or the workflow. Settings are laid over the saved ones, so a change names only
   * what it changes. Who is asked at a handover is written in the assistant's own workflow, so that is deployed
   * again when it changes, and whenever a change asks for the assistant's own workflow (`workflow: null`).
   */
  async update(tenantId: string, name: string, change: AssistantChange, by?: string): Promise<Assistant> {
    const cur = await this.get(tenantId, name)
    const title = change.title === undefined ? cur.title : cleanTitle(change.title)
    const given = object(change.settings)
    const settings = change.settings === undefined ? cur.settings : this.deps.settings({
      ...cur.settings, ...given,
      show: { ...cur.settings.show, ...object(given.show) },
      handover: { ...cur.settings.handover, ...object(given.handover) },
    })
    const own = ownWorkflow(name)
    const workflow = change.workflow === undefined ? cur.workflow : change.workflow?.trim() || own
    // only when the list or the workflow is part of the change: a new title is not held up by a collection that somebody took away since
    if (given.knowledge !== undefined || workflow !== cur.workflow) await this.checkCollections(tenantId, settings.knowledge, workflow)
    if (workflow !== own) {
      if (workflow !== cur.workflow) await this.checkWorkflow(tenantId, workflow)
    } else if (cur.workflow !== own || change.workflow !== undefined || settings.handover.to.trim() !== cur.settings.handover.to.trim()) {
      // asked for by name too: that is how the workflow takes up a prompt text that was changed since
      await this.deployOwn(tenantId, name, settings, by)
    }
    const db = this.db(tenantId)
    await db.query('update assistants set title = $2, settings = $3::jsonb, workflow = $4, revision = revision + 1, updated_at = now() where name = $1', [name, title, JSON.stringify(settings), workflow])
    await this.audit(db, tenantId, by, 'assistant.updated', name, { changed: [...(change.title === undefined ? [] : ['title']), ...Object.keys(given), ...(change.workflow === undefined ? [] : ['workflow'])] })
    return this.get(tenantId, name)
  }

  /**
   * Removes an assistant with its conversations and their turns. The runs of those turns stay in the run record, and
   * the workflow stays deployed: nothing here takes a workflow away.
   */
  async remove(tenantId: string, name: string, by?: string): Promise<{ conversations: number }> {
    const { workflow } = await this.get(tenantId, name)
    const db = this.db(tenantId)
    const gone = await db.transaction(async (tx) => {
      await tx.query('delete from conversation_turns where conversation in (select id from conversations where assistant = $1)', [name])
      const rows = await tx.query('delete from conversations where assistant = $1 returning id', [name])
      await tx.query('delete from assistants where name = $1', [name])
      return rows.length
    })
    // with the workflow it answered with, so `wasRemoved` can tell which assistant of that name went
    await this.audit(db, tenantId, by, 'assistant.removed', name, { conversations: gone, workflow })
    return { conversations: gone }
  }

  /**
   * Whether the last thing that happened to the name in this workspace was that somebody removed an assistant which
   * answered with this workflow. Read from the audit log, which nothing clears. Setting a workspace up from a
   * blueprint asks this, so an assistant that a person removed is not made again without anybody asking for it. Making an
   * assistant of that name again, by hand or otherwise, ends it: then the last entry is that one.
   */
  async wasRemoved(tenantId: string, name: string, workflow: string): Promise<boolean> {
    const [last] = await this.db(tenantId).query<{ action: string; detail: unknown }>(
      `select action, detail from audit_log where tenant_id = $1 and target = $2 and action in ('assistant.created', 'assistant.removed') order by id desc limit 1`,
      [tenantId, name],
    )
    if (last?.action !== 'assistant.removed') return false
    const detail = (typeof last.detail === 'string' ? JSON.parse(last.detail) : last.detail) as { workflow?: unknown } | null
    return detail?.workflow === workflow
  }

  private async audit(db: Database, tenantId: string, by: string | undefined, action: string, target: string, detail: Record<string, unknown>) {
    await db.query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenantId, by ?? 'system', action, target, JSON.stringify(detail)])
  }

  /**
   * The collections an assistant names have to be ones its turns may search: each is there, is the client's own, and
   * lets the workflow of the assistant in. This is a check for the person who saves the assistant. What a run may read
   * is decided again at every search, by the knowledge store, whatever was true when the assistant was saved.
   */
  private async checkCollections(tenantId: string, names: string[], workflow: string) {
    if (!this.deps.collection) return
    for (const name of [...new Set(names)]) {
      const c = await this.deps.collection(tenantId, name)
      if (!c) throw new BadRequestError(`There is no collection of documents called "${name}". Make it under Knowledge first, or take it out of the list.`)
      if (c.customer) throw new BadRequestError(`The collection "${name}" belongs to one customer, so it cannot be in the list of an assistant. Take it out of the list and turn on "customerKnowledge": the assistant then reads it in the conversations of that customer only.`)
      if (c.workflows && !c.workflows.includes(workflow)) throw new BadRequestError(`The collection "${name}" lists the workflows that may search it, and "${workflow}" is not one of them. Add "${workflow}" to that list under Knowledge, or take the collection out of the list of the assistant.`)
    }
  }

  /** A workflow an assistant names has to be live and start with the chat trigger. */
  private async checkWorkflow(tenantId: string, workflow: string) {
    const live = (await this.deps.deployments.labels(tenantId, workflow)).live
    const bundle = live && (await this.deps.deployments.get(tenantId, live.bundleId))
    if (!bundle) throw new BadRequestError(`the workflow "${workflow}" is not live`)
    const why = notAChatWorkflow(bundle.ir)
    if (why) throw new BadRequestError(why)
  }

  private async deployOwn(tenantId: string, name: string, settings: AssistantSettings, by?: string) {
    // before the deployment, which keeps the prompt versions it was made with. A key that has versions is left alone:
    // the client may have changed its text.
    for (const [key, text] of Object.entries(this.deps.promptTexts)) {
      if (!(await this.deps.prompts.versions(tenantId, key)).length) await this.deps.prompts.addVersion(tenantId, key, text, { by, note: 'first version', label: 'live' })
    }
    const ir = assistantWorkflow(name, settings)
    const bundle = await this.deps.deployments.createBundle(tenantId, { workflow: ir.workflow, ir, codeRef: 'assistant', by })
    await this.deps.deployments.promote(tenantId, ir.workflow, bundle.id, 'live', { by })
  }

  // ---- conversations ----

  /**
   * One message of a customer: stores it with a turn of the assistant that is still `pending`, starts the run of
   * that turn, waits for it, and writes what the run gave into the turn. When the run takes longer than the time
   * limit, the turn comes back `pending`; reading the conversation later finishes it.
   */
  async ask(tenantId: string, name: string, a: AskInput): Promise<AskResult> {
    const assistant = await this.get(tenantId, name)
    if (typeof a.message !== 'string' || a.message.trim() === '') throw new BadRequestError('Write a message.')
    if (a.message.length > MAX_MESSAGE) throw new BadRequestError(`The message is longer than ${MAX_MESSAGE.toLocaleString('en-US')} characters.`)
    // the database keeps no text with a zero character or half of a character pair in it: said here, before anything is written
    for (const t of [a.message, a.customer, a.conversation, a.by]) {
      const why = typeof t === 'string' ? cannotKeep(t) : undefined
      if (why) throw new BadRequestError(why)
    }
    const db = this.db(tenantId)
    // as a run does it: what the workspace never records is not kept in a conversation either
    const safe = await recording(db, tenantId)
    const given = a.customer?.trim() || undefined
    // a conversation is kept under its customer key as the recording rules leave it. A key those rules change would be
    // the same for everybody: two email addresses both become the same placeholder, and each could go on with the other's talk
    if (given !== undefined && safe.text(given) !== given) throw new BadRequestError('This customer key is not kept as it is written by the recording rules of the workspace (it looks like an email address, a card number or another value that is never recorded). Use the id of the customer, not a personal detail.')
    let customer = given
    let conversation = a.conversation
    const made = !conversation
    if (conversation) {
      const [c] = await db.query('select id, assistant, customer, status from conversations where id = $1', [conversation])
      // somebody else's conversation is answered like one that does not exist
      if (!c || c.assistant !== name || (given !== undefined && (safe.text(given) || null) !== c.customer)) throw new NotFoundError(`no conversation "${conversation}"`)
      if (c.status === 'closed') throw new ConflictError('This conversation is closed.')
      if (given === undefined && c.customer) {
        if (hasRedaction(c.customer)) throw new BadRequestError('Name the customer of this conversation.')
        customer = c.customer as string
      }
      // an earlier turn whose run has ended since is written down first
      await this.settleOpen(tenantId, conversation)
    } else {
      conversation = newId('conv')
    }
    const turnId = newId('turn')
    const askedId = newId('turn')
    let before: ConversationTurn[]
    try {
      before = await db.transaction(async (tx) => {
        // a new conversation is written with its first turns or not at all: a message that cannot be kept leaves no empty conversation
        if (made) await tx.query('insert into conversations (tenant_id, id, assistant, customer, started_by) values ($1,$2,$3,$4,$5)', [tenantId, conversation, name, given ? safe.text(given) || null : null, a.by])
        // one message of a conversation at a time: the row is held while the two turns are written
        await tx.query('select id from conversations where id = $1 for update', [conversation])
        const turns = (await tx.query('select * from conversation_turns where conversation = $1 order by n', [conversation])).map(turnOf)
        if (turns.some((t) => t.status === 'pending')) throw new ConflictError(PENDING)
        const n = (turns.at(-1)?.n ?? 0) + 1
        await tx.query(`insert into conversation_turns (tenant_id, id, conversation, n, role, text, status, by) values ($1,$2,$3,$4,'customer',$5,'done',$6)`, [tenantId, askedId, conversation, n, safe.text(a.message), a.by])
        await tx.query(`insert into conversation_turns (tenant_id, id, conversation, n, role, text, status) values ($1,$2,$3,$4,'assistant','','pending')`, [tenantId, turnId, conversation, n + 1])
        await tx.query('update conversations set updated_at = now() where id = $1', [conversation])
        return turns
      })
    } catch (e) {
      // two messages at the same moment: the second one lost
      if (isUnique(e)) throw new ConflictError(PENDING)
      throw e
    }
    // the settings as they are now go with the turn, so a replay of its run uses the settings of that day
    const input: AssistantTurnInput = {
      assistant: name, settings: { ...structuredClone(assistant.settings), ...(a.reads ? { knowledge: [...new Set(a.reads.knowledge)], customerKnowledge: a.reads.customerKnowledge } : {}) }, conversation, message: a.message,
      history: historyOf(before, assistant.settings.history), misses: missesInARow(before),
    }
    let runId: string
    try {
      // the id of the pending turn is the request id: a repeated call finds the run of the first
      runId = (await this.deps.starter.api(tenantId, assistant.workflow, input, { requestId: turnId, customer, kind: 'chat' })).runId
    } catch (e) {
      const started = await this.runOf(db, turnId)
      if (!started) {
        // nothing was started: the two turns go, and the conversation is as it was
        await db.query('delete from conversation_turns where id = any($1::text[])', [[turnId, askedId]])
        if (made) await db.query('delete from conversations where id = $1', [conversation])
        throw e
      }
      runId = started
    }
    a.started?.(runId)
    await db.query('update conversation_turns set run_id = $2 where id = $1', [turnId, runId])
    const turn = (await this.waitFor(tenantId, runId)) ? await this.settle(tenantId, runId) : await this.turn(db, turnId)
    return { conversation: await this.conversationRow(db, conversation), turn, settings: assistant.settings }
  }

  /**
   * Whether the assistant is still answering the last message of a conversation, after every run that has ended
   * since is written down. `ask` refuses the next message while this is so. A route that counts messages asks it
   * first, so that a message it will refuse is not counted.
   */
  async answering(tenantId: string, conversation: string): Promise<boolean> {
    await this.settleOpen(tenantId, conversation)
    return (await this.db(tenantId).query(`select 1 from conversation_turns where conversation = $1 and status = 'pending' limit 1`, [conversation])).length > 0
  }

  /** The run that the request id of a turn started, if there is one. */
  private async runOf(db: Database, turnId: string): Promise<string | undefined> {
    return (await db.query('select id from runs where source_key = $1 order by created_at limit 1', [`api:${turnId}`]))[0]?.id
  }

  private async runState(db: Database, runId: string): Promise<RunState | undefined> {
    const [r] = await db.query<RunState>(
      `select r.id, r.status, r.error, r.cost_usd, r.bundle_id, (select w.kind from run_waits w where w.tenant_id = r.tenant_id and w.id = r.waiting_on) as waits_for from runs r where r.id = $1`,
      [runId],
    )
    return r
  }

  /** True when the run has ended or waits for a person; false when the time limit came first. */
  private async waitFor(tenantId: string, runId: string): Promise<boolean> {
    const db = this.db(tenantId)
    const until = Date.now() + (this.deps.waitMs ?? 60_000)
    for (;;) {
      const run = await this.runState(db, runId)
      if (run && (ENDED.includes(run.status) || (run.status === 'waiting' && run.waits_for === 'person'))) return true
      const left = until - Date.now()
      if (left <= 0) return false
      // with the worker in this process, one pass of it; else somebody else works and this only looks again
      const worked = this.deps.kick ? await this.deps.kick().catch(() => false) : false
      if (!worked) await sleep(Math.min(this.deps.pollMs ?? 100, left))
    }
  }

  private async turn(db: Database, id: string): Promise<ConversationTurn> {
    return turnOf((await db.query('select * from conversation_turns where id = $1', [id]))[0]!)
  }

  private async conversationRow(db: Database, id: string): Promise<Conversation> {
    const [r] = await db.query('select c.*, (select count(*) from conversation_turns t where t.conversation = c.id)::int as turns from conversations c where c.id = $1', [id])
    if (!r) throw new NotFoundError(`no conversation "${id}"`)
    return conversationOf(r)
  }

  /**
   * Writes what the run of a turn has come to into the turn. Safe to call any number of times, and from two places
   * at once: every write names the state it expects, and a second call finds nothing left to do.
   *
   * - the run ended well: the turn is `done` with the reply of the assistant box and the cost;
   * - the run failed or was cancelled, or no assistant box answered in it: the turn is `failed`;
   * - the run asks a person: the turn is `done` with what the customer was told, and the conversation waits for a person;
   * - the person has answered and the run has ended: their words are added as a turn of their own, once.
   * A run that still works changes nothing.
   */
  async settle(tenantId: string, runId: string): Promise<ConversationTurn> {
    const db = this.db(tenantId)
    const [row] = await db.query(`select * from conversation_turns where run_id = $1 and role = 'assistant'`, [runId])
    if (!row) throw new NotFoundError(`no turn of a conversation belongs to the run ${runId}`)
    const run = await this.runState(db, runId)
    if (!run) return turnOf(row)
    const over = ENDED.includes(run.status)
    if (row.status === 'pending' && (over || (run.status === 'waiting' && run.waits_for === 'person'))) await this.writeReply(db, row, run)
    if (over) await this.closeHandover(db, row.id, run)
    return this.turn(db, row.id)
  }

  /** What the run record says of a turn: the reply of the assistant box, what the run cost, and the people who were asked. */
  private async facts(db: Database, run: RunState) {
    const nodes = await db.query('select node_id, output, tokens_in, tokens_out from node_runs where run_id = $1 order by started_at, visit', [run.id])
    const [bundle] = run.bundle_id ? await db.query('select ir from bundles where id = $1', [run.bundle_id]) : []
    // by what the box is, not by what it is called: an assistant may name a workflow that somebody else drew
    const boxes = new Set(Object.entries((bundle?.ir?.nodes ?? {}) as Record<string, { use?: string }>).filter(([, n]) => n.use === ASSISTANT_BOX).map(([id]) => id))
    const reply = [...nodes].reverse().find((n) => boxes.has(n.node_id) && isReply(n.output))?.output as AssistantReply | undefined
    const cost: TurnCost = { usd: Number(run.cost_usd ?? 0), tokensIn: nodes.reduce((n, r) => n + Number(r.tokens_in ?? 0), 0), tokensOut: nodes.reduce((n, r) => n + Number(r.tokens_out ?? 0), 0) }
    const reviews = await db.query<{ status: string; answer: HumanAnswer | null; answered_by: string | null }>('select status, answer, answered_by from reviews where run_id = $1 order by asked_at, id', [run.id])
    return { reply, cost, reviews }
  }

  private async writeReply(db: Database, row: Record<string, any>, run: RunState) {
    const { reply, cost, reviews } = await this.facts(db, run)
    const failed = run.status === 'failed' || run.status === 'cancelled' || !reply
    if (failed) {
      const error = run.status === 'cancelled' ? 'the run was cancelled' : run.status === 'failed' ? (run.error ?? 'the run failed') : 'no assistant box gave an answer in this run'
      // what the box had found stays with the turn, for the client's own people
      await db.query(`update conversation_turns set status = 'failed', error = $2, reply = $3::jsonb, cost = $4::jsonb where id = $1 and status = 'pending'`, [row.id, error, reply ? JSON.stringify(reply) : null, JSON.stringify(cost)])
      return
    }
    // a person was asked in this run, whether they have answered by now or not
    const asked = reviews.length > 0
    const wrote = await db.query(
      `update conversation_turns set status = 'done', text = $2, reply = $3::jsonb, cost = $4::jsonb, handover = $5 where id = $1 and status = 'pending' returning id`,
      [row.id, reply.answer, JSON.stringify(reply), JSON.stringify(cost), asked ? 'open' : null],
    )
    if (wrote.length) await db.query(`update conversations set status = case when $2::boolean and status <> 'closed' then 'waiting-person' else status end, updated_at = now() where id = $1`, [row.conversation, asked])
  }

  /** The run of a turn that went to a person has ended: the words of the person become a turn, and the handover is closed. */
  private async closeHandover(db: Database, turnId: string, run: RunState) {
    const [row] = await db.query(`select id, tenant_id, conversation, text from conversation_turns where id = $1 and handover = 'open'`, [turnId])
    if (!row) return
    const { cost, reviews } = await this.facts(db, run)
    const answered = [...reviews].reverse().find((r) => r.status === 'answered' && r.answer)
    const words = personWords(answered?.answer, row.text)
    await db.transaction(async (tx) => {
      await tx.query('select id from conversations where id = $1 for update', [row.conversation])
      // whoever closes it adds the turn: a second call finds it closed
      const closed = await tx.query(`update conversation_turns set handover = 'closed', cost = $2::jsonb where id = $1 and handover = 'open' returning id`, [turnId, JSON.stringify(cost)])
      if (!closed.length) return
      if (words) {
        const [{ n }] = await tx.query('select coalesce(max(n), 0)::int + 1 as n from conversation_turns where conversation = $1', [row.conversation])
        await tx.query(
          `insert into conversation_turns (tenant_id, id, conversation, n, role, text, status, run_id, by) values ($1,$2,$3,$4,'person',$5,'done',$6,$7) on conflict do nothing`,
          // the name as the review has it in its own column, as the customer's turn has the name of who sent it
          [row.tenant_id, newId('turn'), row.conversation, n, words, run.id, answered?.answered_by ?? answered?.answer?.by ?? null],
        )
      }
      await tx.query(
        `update conversations set status = case when status = 'closed' then status when exists (select 1 from conversation_turns t where t.conversation = $1 and t.handover = 'open') then 'waiting-person' else 'open' end, updated_at = now() where id = $1`,
        [row.conversation],
      )
    })
  }

  /** Settles every turn of a conversation that is not settled yet. */
  private async settleOpen(tenantId: string, conversation: string) {
    const db = this.db(tenantId)
    const rows = await db.query(`select id, run_id from conversation_turns where conversation = $1 and role = 'assistant' and (status = 'pending' or handover = 'open') order by n`, [conversation])
    for (const r of rows) {
      // the program stopped between the turn and its run: the run is looked for by its request id
      const runId = (r.run_id as string | null) ?? (await this.runOf(db, r.id))
      if (!runId) {
        await db.query(
          `update conversation_turns set status = 'failed', error = 'the run of this turn was never started' where id = $1 and status = 'pending' and run_id is null and created_at < now() - ($2 || ' milliseconds')::interval`,
          [r.id, String(NEVER_STARTED_MS)],
        )
        continue
      }
      if (!r.run_id) await db.query('update conversation_turns set run_id = $2 where id = $1 and run_id is null', [r.id, runId])
      await this.settle(tenantId, runId)
    }
  }

  /** The conversations of one assistant, newest first. The state of each is as it was last written: open one to bring it up to date. */
  async conversations(tenantId: string, name: string, o: { limit?: number; offset?: number; customer?: string } = {}): Promise<Conversation[]> {
    await this.get(tenantId, name)
    const rows = await this.db(tenantId).query(
      `select c.*, (select count(*) from conversation_turns t where t.conversation = c.id)::int as turns from conversations c
        where c.assistant = $1 and ($4::text is null or c.customer = $4) order by c.updated_at desc, c.id limit $2 offset $3`,
      [name, Math.min(Math.max(o.limit || 50, 1), 200), Math.max(o.offset || 0, 0), o.customer ?? null],
    )
    return rows.map(conversationOf)
  }

  /** One conversation with its turns, brought up to date first: a run that has ended since, or a person who has answered, is written down. */
  async conversation(tenantId: string, id: string): Promise<ConversationRecord> {
    const db = this.db(tenantId)
    const [c] = await db.query('select assistant from conversations where id = $1', [id])
    if (!c) throw new NotFoundError(`no conversation "${id}"`)
    await this.settleOpen(tenantId, id)
    const assistant = await this.get(tenantId, c.assistant)
    const turns = (await db.query('select * from conversation_turns where conversation = $1 order by n', [id])).map(turnOf)
    return { conversation: await this.conversationRow(db, id), turns, settings: assistant.settings }
  }
}

function cleanTitle(title: unknown): string {
  const t = typeof title === 'string' ? title.trim() : ''
  if (!t) throw new BadRequestError('Give the assistant a title.')
  if (t.length > 120) throw new BadRequestError('The title is longer than 120 characters.')
  return t
}
