import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { createPgliteDatabase } from '@ap/adapters'
import type { BlueprintCase } from '@ap/blueprints'
import { readAssistantPrompt, type AssistantPromptParts } from '@ap/components'
import type { Database, Http, HttpRequest, HttpResponse, ModelRequest } from '@ap/ports'

/**
 * Small helpers the blueprints share to build their fake outside systems. Real clients connect real systems
 * through connections; these stand in for them in tests and in the demo engine. Nothing here touches a network.
 */

// ---- a blueprint with a chat assistant: a case is one turn, and the model is a script ----

/**
 * The `start` of a blueprint whose cases are turns of a chat: `defineBlueprint(import.meta.url, { start: chatStart('help') })`.
 * The input of a case is `{ message, customer?, history? }`:
 * - `message`: what the customer writes in this turn. The run of this turn is the run the case is compared with.
 * - `customer`: the customer key of the conversation. Left out, the conversation has no customer.
 * - `history`: earlier messages of the same customer, oldest first. Each is asked as a real turn of the same
 *   conversation before `message`, so the scripted model has to answer those too.
 * A case that asks another assistant of the blueprint says so with `start: { assistant: <name> }`.
 *
 * The case then checks the run like any other (`status`, `path`, and `outputs` of the assistant box such as
 * `answer.found`, `answer.cites`, `answer.handover.rule`), and with `customer_view`, `admin_view` and `conversation`
 * what each audience is shown. `answers` of the case answer the person review of a handover.
 */
export function chatStart(assistant: string): (p: any, tenantId: string, c: BlueprintCase, input: unknown) => Promise<string> {
  return async (p, tenantId, c, input) => {
    const given = (input && typeof input === 'object' ? input : {}) as { message?: unknown; customer?: unknown; history?: unknown }
    if (typeof given.message !== 'string' || !given.message.trim()) throw new Error(`case "${c.name}": the input of a chat case needs a "message"`)
    const history = given.history ?? []
    if (!Array.isArray(history) || history.some((m) => typeof m !== 'string' || !m.trim())) throw new Error(`case "${c.name}": "history" is a list of the customer's earlier messages, as text`)
    const name = typeof c.start?.assistant === 'string' ? c.start.assistant : assistant
    const who = { by: `case: ${c.name}`, ...(typeof given.customer === 'string' && given.customer.trim() ? { customer: given.customer.trim() } : {}) }
    let conversation: string | undefined
    for (const message of history as string[]) {
      const earlier = await p.assistants.ask(tenantId, name, { message, conversation, ...who })
      if (earlier.turn.status === 'pending') throw new Error(`case "${c.name}": the earlier message "${message}" got no answer in time`)
      conversation = earlier.conversation.id
    }
    const r = await p.assistants.ask(tenantId, name, { message: given.message, conversation, ...who })
    return r.turn.runId
  }
}

const UNKNOWN = { error: 'the demo model does not know this prompt' }

/** What a script gives back for a turn: an action of the assistant box, plain words (an answer, or the full question of a follow-up), or nothing when the turn is not one it plays. */
export type ChatScript = (turn: AssistantPromptParts, req: ModelRequest) => unknown

/**
 * A blueprint's scripted model for the turns of its assistant. The script gets the prompt of the assistant box read
 * back into its parts (`kind`, `message`, `question`, `history`, `sources`, `collections`, `tables`, `seen`,
 * `instructions`) and gives back what the model says:
 * - for `kind` `answer` or `open`: `chatAnswer(...)`, `chatNothing()`, `chatTool(...)`, or plain words for an answer;
 * - for `kind` `rewrite` (a follow-up): the full question as plain words;
 * - nothing (`undefined`) for a turn it does not play.
 *
 * Decline every turn that is not this blueprint's own. Every assistant of a workspace asks with the same prompt keys,
 * so on a server that hosts all blueprints this script is also shown the turns of other assistants: begin it with a
 * line such as `if (turn.kind !== 'rewrite' && !turn.collections.includes('help-articles')) return undefined`. A
 * follow-up (`rewrite`) names no collection and no assistant, so answer one only when both `turn.message` and
 * `turn.history` are those of your own case, and decline every other. A turn that nobody plays gets the practice
 * answer of the stand-in model, which says that it is practice.
 *
 * The script reads a turn by the labelled lines of the prompts of the assistant box ("Sources:", "The full question:"
 * and so on). A workspace whose prompts no longer have those lines gets no scripted answer.
 *
 * `other` plays the prompts that are not of the assistant box (the blueprint's other boxes).
 */
export function chatModel(script: ChatScript, other?: (req: ModelRequest) => unknown | Promise<unknown>): (req: ModelRequest) => Promise<unknown> {
  return async (req) => {
    const turn = readAssistantPrompt(req)
    if (!turn) return other ? other(req) : UNKNOWN
    const said = await script(turn, req)
    if (said === undefined || said === null) return UNKNOWN
    if (typeof said !== 'string') return said
    return turn.kind === 'rewrite' ? { question: said } : chatAnswer(said)
  }
}

/** The model answers. Source marks such as `[1]` in the words count as cites, so `cites` is only for a cite without a mark. */
export function chatAnswer(answer: string, more: { cites?: number[]; found?: boolean; askedForPerson?: boolean; topic?: string | null } = {}) {
  return { action: 'answer', answer, cites: more.cites ?? [], found: more.found ?? true, askedForPerson: more.askedForPerson ?? false, topic: more.topic ?? null }
}

/** The model says that nothing it has covers the question. The customer is told the `nothingFound` words of the assistant. */
export function chatNothing(words = 'Nothing I was given covers this.') {
  return chatAnswer(words, { found: false })
}

/** The model asks for a tool, for example `chatTool('table-find', { table: 'orders', where: { order_no: 'A-1' } })`. What came back is in `turn.seen` of its next step. */
export function chatTool(tool: string, input: Record<string, unknown> = {}) {
  return { action: 'tool', tool, input }
}

// ---- fake outside systems ----

/** An embedded database seeded with `seedSql`, registered under a connection name for this tenant. */
export async function addFakeDatabase(p: any, tenantId: string, name: string, seedSql: string, o: { readOnly?: boolean } = {}): Promise<Database> {
  const db = await createPgliteDatabase()
  await db.exec(seedSql)
  const instance = `${tenantId}:${name}`
  p.registerDatabase(instance, db)
  await p.services.connections.upsert(tenantId, { name, env: 'live', kind: 'pglite', settings: { instance }, readOnly: o.readOnly ?? true, rateLimitPerMin: 600 })
  return db
}

export interface StoredRecord {
  id: string
  key?: string
  method: string
  path: string
  body: any
}

/**
 * A fake REST system. Every POST or PUT to a path is stored; the same idempotency key never stores twice.
 * `GET` of a path returns what was stored there. Records are public so tests can look at them. With `file` they are
 * kept there, so they are still known after a restart.
 */
export class FakeApi implements Http {
  readonly records: StoredRecord[] = []
  readonly requests: HttpRequest[] = []
  constructor(private prefix = 'REC', private file?: string) {
    if (file && existsSync(file)) this.records.push(...JSON.parse(readFileSync(file, 'utf8')))
  }

  /** Written beside and then moved, so a stop half way leaves the old file. */
  private keep() {
    if (!this.file) return
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.records, null, 2))
    renameSync(`${this.file}.tmp`, this.file)
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    const path = req.url.replace(/^https?:\/\/[^/]+/, '')
    if (req.method === 'PUT') {
      // an upsert: the same path replaces what is stored there
      const at = this.records.findIndex((r) => r.path === path)
      if (at >= 0) {
        this.records[at] = { ...this.records[at], body: req.body, key: req.idempotencyKey }
        this.keep()
        return { status: 200, headers: {}, body: { id: this.records[at].id, status: 'updated' } }
      }
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const dup = req.idempotencyKey ? this.records.find((r) => r.key === req.idempotencyKey) : undefined
      if (dup) return { status: 200, headers: {}, body: { id: dup.id, status: 'already created' } }
      const id = `${this.prefix}-${1000 + this.records.length + 1}`
      this.records.push({ id, key: req.idempotencyKey, method: req.method, path, body: req.body })
      this.keep()
      return { status: 201, headers: {}, body: { id, status: 'created' } }
    }
    if (req.method === 'GET') {
      const rows = this.records.filter((r) => r.path === path)
      return { status: rows.length ? 200 : 404, headers: {}, body: rows.map((r) => r.body) }
    }
    return { status: 405, headers: {}, body: { error: 'not supported by the fake' } }
  }
  at(path: string): StoredRecord[] {
    return this.records.filter((r) => r.path === path)
  }
}

/** A fake REST system registered as a writable connection for this tenant. */
export async function addFakeApi(p: any, tenantId: string, name: string, prefix: string): Promise<FakeApi> {
  const api = new FakeApi(prefix)
  const instance = `${tenantId}:${name}`
  p.registerHttp(instance, api)
  await p.services.connections.upsert(tenantId, { name, env: 'live', kind: 'fake', settings: { instance }, readOnly: false, rateLimitPerMin: 600 })
  return api
}

/** `12,50`, `1.250,00`, `1,250.00` and `12.5` all read as numbers. Used by the fake models to play a careful reader. */
export function readNumber(text: string): number {
  const t = text.trim().replace(/[^\d.,-]/g, '')
  const lastComma = t.lastIndexOf(',')
  const lastDot = t.lastIndexOf('.')
  if (lastComma > lastDot) return Number(t.replace(/\./g, '').replace(',', '.'))
  return Number(t.replace(/,/g, ''))
}
