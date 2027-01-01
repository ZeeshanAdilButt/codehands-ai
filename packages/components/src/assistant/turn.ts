import { z } from 'zod'
import { isFatal, modelRequestTarget, stableStringify, type ModelSpec } from '@ap/core'
import type { AssistantHistoryTurn, AssistantReply, AssistantSettings, AssistantSource, AssistantStep, ComponentContext, KnowledgeAnswer, KnowledgePassage } from '@ap/ports'
import { MAX_ASSISTANT_STEPS } from './types.ts'

/**
 * One turn of an assistant: make the full question, search what it may read, let the model answer or name a tool, then
 * check the answer in code. Everything outside goes through `ctx.prompt`, `ctx.model` and `ctx.tools.call`, so the run
 * record holds the turn and a replay gives the same reply. Nothing here reads a clock or a random value.
 *
 * The model names a tool the way the long-running agent does (`{"action":"tool","tool":...,"input":...}`), and what it
 * may not do is told to it in its next step. What it may reach is decided here on every call, whatever it asks for:
 * the box itself may call any tool, so this file is the only gate. In a turn that has a customer, a table tool sees
 * and writes only the rows of that customer (`customerColumn` and `tableCall` below).
 */

/** The model's answer for one step. Only `action` and `answer` are required: the rest is read with care below. */
const Action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('tool'), tool: z.string(), input: z.any().optional() }),
  z.object({ action: z.literal('answer'), answer: z.string(), cites: z.any().optional(), found: z.any().optional(), askedForPerson: z.any().optional(), topic: z.any().optional() }),
])
type Answer = Extract<z.infer<typeof Action>, { action: 'answer' }>

/** Passages the first search may give the model, and the most it can have after its own searches. */
const FIRST_SOURCES = 12
const MAX_SOURCES = 20

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + '...' : s)
const list = (names: string[]) => names.join(', ') || 'none'
/** What the model is told of a table that has no column which says whose a row is. Such a table is not read in a turn of a customer. */
const notForCustomers = (table: string, column: string) =>
  `the table "${table}" is not set up for customers: it has no column "${column}" that says whose a row is, so it is not read or written in a conversation of a customer`

// ---- rules on words: plain English only, and meant to be read by a person ----

const PERSON = '(?:human|person|agent|representative|operator|someone|somebody|manager|supervisor|member of staff|staff)'
const ASKS = [
  new RegExp(`\\b(?:talk|speak|chat|write)\\s+(?:to|with)\\s+(?:(?:a|an|the|some|your|real|live|actual)\\s+){0,3}${PERSON}\\b`, 'i'),
  new RegExp(`\\b(?:need|want|get me|give me|get)\\s+(?:a|an)\\s+(?:(?:real|live|actual)\\s+)?${PERSON}\\b`, 'i'),
  /\b(?:real|live|actual)\s+(?:human|person|agent)\b/i,
  /\b(?:connect|transfer)\s+me\b|\bput\s+me\s+through\b|\bhand\s+me\s+over\b/i,
]
/** Whether a message asks, in plain words, for a person. */
export function asksForPerson(text: string): boolean {
  return ASKS.some((r) => r.test(text))
}

const stem = (w: string) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)
const words = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stem)
/** The first topic whose words are all in one of the texts. "refunds" is found in "a refund", not in "refunded". */
export function topicIn(topics: string[], texts: string[]): string | undefined {
  const have = new Set(texts.flatMap(words))
  return topics.find((t) => {
    const w = words(t)
    return w.length > 0 && w.every((x) => have.has(x))
  })
}

export interface TurnInput {
  message: string
  history: AssistantHistoryTurn[]
  /** How many answers in a row before this one found nothing. */
  misses: number
}
export interface TurnOptions {
  ctx: Pick<ComponentContext, 'prompt' | 'model' | 'tools' | 'customer'>
  settings: AssistantSettings
  /** The model that answers when the settings name none. */
  model: ModelSpec
  /** Prompt keys: `answer` when it may only say what was found, `open` when it may add what it knows, `rewrite` for a follow-up. */
  prompts: { answer: string; open: string; rewrite: string }
  /** The most steps this workflow lets a turn take, whatever the settings say. */
  maxSteps?: number
}

export function assistantTurn(o: TurnOptions, input: TurnInput): Promise<AssistantReply> {
  return new Turn(o, input).go()
}

class Turn {
  private steps: AssistantStep[] = []
  private sources: AssistantSource[] = []
  /** Table rows and answers of named tools: what an answer may rest on besides the sources. */
  private other = 0
  /** The collections this turn may search. */
  private bases: string[] = []

  constructor(private o: TurnOptions, private input: TurnInput) {}

  private get s() {
    return this.o.settings
  }

  async go(): Promise<AssistantReply> {
    const { message } = this.input
    const earlier = this.s.history > 0 ? this.input.history.slice(-this.s.history) : []
    const history = earlier.length ? earlier.map((t) => `${t.role}: ${clip(t.text, 800)}`).join('\n') : '(this is the first message)'
    const question = earlier.length && this.s.followUps === 'rewrite' ? await this.rewrite(message, history) : message
    this.bases = await this.collections()
    await this.firstSearch(question)
    const answer = await this.loop({ message, question, history })
    return this.checked(answer, question)
  }

  // ---- the model ----

  private async ask(key: string, vars: Record<string, unknown>): Promise<unknown> {
    const { ctx } = this.o
    const p = await ctx.prompt(key, vars)
    const target = this.s.model ? { model: this.s.model } : modelRequestTarget(this.o.model)
    const res = await ctx.model.generate({ ...target, prompt: p.text, meta: { promptKey: key } })
    return res.json
  }

  /** A follow-up ("and for the other one?") as a question that can be searched without the conversation. */
  private async rewrite(message: string, history: string): Promise<string> {
    const j = (await this.ask(this.o.prompts.rewrite, { history, message })) as { question?: unknown } | undefined
    const question = typeof j?.question === 'string' && j.question.trim() ? j.question.trim() : message
    this.steps.push({ kind: 'rewrite', name: 'follow-up', detail: question })
    return question
  }

  // ---- what it may read ----

  /** The collections named in the settings, then the ones that belong to the customer of this run. */
  private async collections(): Promise<string[]> {
    const { ctx } = this.o
    const bases = [...new Set(this.s.knowledge)]
    if (!this.s.customerKnowledge || !ctx.customer) return bases
    try {
      const all = (await ctx.tools.call<{ bases?: { name: string; customer?: string | null }[] }>('list-knowledge', {})).bases ?? []
      const own = all.filter((b) => b.customer === ctx.customer).map((b) => b.name).sort()
      this.steps.push({ kind: 'tool', name: 'list-knowledge', detail: `collections of the customer: ${list(own)}`, found: own.length })
      for (const b of own) if (!bases.includes(b)) bases.push(b)
    } catch (e) {
      this.steps.push({ kind: 'tool', name: 'list-knowledge', detail: this.failed(e) })
    }
    return bases
  }

  /** A tool that failed is told to the model. What ends the run (a limit, a replay with no record of the call) is not caught. */
  private failed(e: unknown): string {
    if (isFatal(e) && (e as { code?: string }).code !== 'no_tool') throw e
    return `failed: ${(e as Error).message}`
  }

  private async search(base: string, question: string, more: { take?: number; tags?: string[] } = {}): Promise<{ passages: KnowledgePassage[]; error?: string }> {
    try {
      const a = await this.o.ctx.tools.call<KnowledgeAnswer>('search-knowledge', { base, question, ...more })
      const passages = a.found ? a.passages ?? [] : []
      const notes = [passages.length ? `${list(a.searched ?? [])}: ${passages.map((p) => p.id).join(', ')}` : 'nothing fits', ...(a.warnings ?? [])]
      this.steps.push({ kind: 'search', name: base, detail: notes.join('. '), found: passages.length })
      return { passages }
    } catch (e) {
      const error = this.failed(e)
      this.steps.push({ kind: 'search', name: base, detail: error, found: 0 })
      return { passages: [], error }
    }
  }

  /** Keeps a passage as a numbered source. Gives its number, or undefined when there is no room for one more. */
  private add(base: string, p: KnowledgePassage, max: number): number | undefined {
    const known = this.sources.find((s) => s.base === base && s.id === p.id)
    if (known) return known.n
    if (this.sources.length >= max) return undefined
    const n = this.sources.length + 1
    // `link` is the `url` detail of the document, which the knowledge store hands on only when it is a web address
    this.sources.push({ n, id: p.id, base, document: p.document, title: p.title, ...(p.heading ? { heading: p.heading } : {}), page: p.page, text: p.text, match: p.match, by: Object.keys(p.by ?? {}).sort(), ...(typeof p.link === 'string' && p.link ? { link: p.link } : {}) })
    return n
  }

  /** Searches every collection with the full question. The best of each comes first, then the second of each, and so on. */
  private async firstSearch(question: string) {
    const found: KnowledgePassage[][] = []
    for (const base of this.bases) found.push((await this.search(base, question)).passages)
    const most = Math.max(0, ...found.map((f) => f.length))
    for (let i = 0; i < most; i++) {
      for (const [b, passages] of found.entries()) if (passages[i]) this.add(this.bases[b]!, passages[i]!, FIRST_SOURCES)
    }
  }

  private renderSources(sources = this.sources): string {
    if (!sources.length) return '(none)'
    return sources.map((s) => `[${s.n}] ${s.title}${s.heading ? ` / ${s.heading}` : ''}\n${s.text}`).join('\n\n')
  }

  // ---- the steps ----

  /** The tools the model may name in this turn. */
  private allowed(): string[] {
    return [...new Set([...(this.bases.length ? ['search-knowledge'] : []), ...(this.s.tables.length ? ['table-find'] : []), ...this.s.tools])]
  }

  private toolList(): string {
    const lines = this.allowed().map((t) => {
      if (t === 'search-knowledge') return `search-knowledge, input {"base":"<collection>","question":"<what to look for>"}, on the collections: ${list(this.bases)}`
      // the names of the tables end the line: the stand-in model of the demo engine reads them from there
      if (t === 'table-find') return `table-find, input {"table":"<table>","where":{"<column>":"<equal value>"},"limit":10}${this.heldNote()}, on the tables: ${list(this.s.tables)}`
      return t.startsWith('table-') ? `${t}${this.heldNote()}, on the tables: ${list(this.s.tables)}` : t
    })
    return lines.join('\n') || '(none)'
  }

  // ---- the rows of one customer ----

  /**
   * The column of a table that holds the customer key, when the calls of this turn are held to the rows of one
   * customer: `customer`, or the column the settings name for the table. Undefined when the turn has no customer (a
   * person of the team in the console, or an assistant for the client's own people), and when the settings say that
   * all customers share the table.
   */
  private customerColumn(table: string): string | undefined {
    if (!this.o.ctx.customer) return undefined
    const named = this.s.tableCustomer ?? {}
    return Object.hasOwn(named, table) ? named[table] ?? undefined : 'customer'
  }

  /** What the model is told of the table tools in a turn of a customer: it gets only that customer's rows. Empty when no table is held to a customer. */
  private heldNote(): string {
    const shared = this.s.tables.filter((t) => !this.customerColumn(t))
    if (shared.length === this.s.tables.length) return ''
    return `, only the rows of the customer of this conversation${shared.length ? ` (every row of: ${list(shared)})` : ''}`
  }

  /**
   * What a table tool is called with, put together from the fields the tool knows, so nothing else the model wrote
   * reaches it. With `held`, the call sees and writes only the rows of the customer of the turn: the column is set
   * here, whatever the model sent for it. A string says why the call is refused. Undefined: a tool this file does not
   * know, which is called with what the model wrote.
   */
  private tableCall(tool: string, table: string, given: Record<string, unknown>, held: string | undefined): Record<string, unknown> | string | undefined {
    const own = held ? { [held]: this.o.ctx.customer } : undefined
    const object = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
    if (tool === 'table-find') {
      const where = object(given.where)
      const limit = given.limit
      return { table, ...(where || own ? { where: { ...where, ...own } } : {}), limit: Number.isInteger(limit) && (limit as number) > 0 ? Math.min(limit as number, 50) : 10 }
    }
    if (tool === 'table-insert') return { table, row: own ? { ...object(given.row), ...own } : given.row }
    if (tool === 'table-update') {
      if (!held) return { table, key: given.key, set: given.set }
      // whose a row is does not change in a turn of that customer
      const { [held]: _whose, ...set } = object(given.set) ?? {}
      return { table, key: given.key, set, where: own }
    }
    if (tool === 'table-claim') return { table, key: given.key, about: given.about, ...(own ? { where: own } : {}) }
    return held ? `the tool "${tool}" cannot be held to the rows of one customer, so it is not called in a conversation of a customer` : undefined
  }

  private async loop(vars: { message: string; question: string; history: string }): Promise<Answer | undefined> {
    const max = Math.min(this.s.maxSteps, this.o.maxSteps ?? this.s.maxSteps, MAX_ASSISTANT_STEPS)
    const key = this.s.grounded ? this.o.prompts.answer : this.o.prompts.open
    const seen: string[] = [] // what came back from tools, and what was refused
    for (let n = 1; n <= max; n++) {
      const raw = await this.ask(key, {
        ...vars,
        instructions: this.s.instructions.trim() || '(nothing was written)',
        sources: this.renderSources(),
        tools: this.toolList(),
        seen: seen.join('\n') || '(nothing yet)',
        topics: list(this.s.handover.topics),
        left: n === max ? 'This is your last step: give the answer now.' : `You have ${max - n + 1} steps left.`,
      })
      const a = Action.safeParse(raw)
      if (!a.success) {
        const why = `your answer was not one of the allowed actions: ${a.error.issues.map((i) => `${i.path.join('.') || 'answer'} ${i.message}`).join('; ')}`
        this.steps.push({ kind: 'model', name: 'answer', detail: why })
        seen.push(why)
        continue
      }
      if (a.data.action === 'answer') {
        this.steps.push({ kind: 'model', name: 'answer', detail: clip(a.data.answer, 600) })
        return a.data
      }
      seen.push(await this.useTool(a.data.tool, a.data.input))
    }
    this.steps.push({ kind: 'check', name: 'steps', detail: `no answer in ${max} steps` })
    return undefined
  }

  /** Calls a tool for the model, or says why not. The answer is what the model reads in its next step. */
  private async useTool(tool: string, input: unknown): Promise<string> {
    const refuse = (why: string) => {
      this.steps.push({ kind: 'tool', name: tool, detail: `refused: ${why}` })
      return why
    }
    if (!this.allowed().includes(tool)) return refuse(`tool "${tool}" is not allowed here; allowed: ${list(this.allowed())}`)
    const given = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}

    // the allow lists go by the name of the tool, so a tool named in `tools` is held to them too
    if (tool === 'search-knowledge') {
      const { base, question, take, tags } = given
      if (typeof base !== 'string' || typeof question !== 'string' || !question.trim()) return refuse('search-knowledge needs the input {"base":"<collection>","question":"<what to look for>"}')
      if (!this.bases.includes(base)) return refuse(`the collection "${base}" is not one you may search; allowed: ${list(this.bases)}`)
      const more = { ...(Number.isInteger(take) && (take as number) > 0 ? { take: Math.min(take as number, 20) } : {}), ...(Array.isArray(tags) && tags.every((t) => typeof t === 'string') ? { tags: tags as string[] } : {}) }
      const r = await this.search(base, question, more)
      if (r.error) return `tool search-knowledge ${r.error}`
      const had = this.sources.length
      const numbers = r.passages.map((p) => this.add(base, p, MAX_SOURCES)).filter((n): n is number => n !== undefined)
      const fresh = this.sources.slice(had)
      if (!numbers.length) return `search-knowledge found nothing in "${base}" for: ${question}`
      const again = numbers.filter((n) => n <= had)
      return [`search-knowledge found in "${base}":`, ...(again.length ? [`sources you already have: ${again.map((n) => `[${n}]`).join(', ')}`] : []), ...(fresh.length ? [this.renderSources(fresh)] : [])].join('\n')
    }
    let payload: unknown = input ?? {}
    // the column that says whose a row is, when this call is held to the rows of the customer of the turn
    let held: string | undefined
    if (tool.startsWith('table-')) {
      const { table } = given
      if (typeof table !== 'string') return refuse(`${tool} needs a "table" in its input; allowed: ${list(this.s.tables)}`)
      if (!this.s.tables.includes(table)) return refuse(`the table "${table}" is not one you may use; allowed: ${list(this.s.tables)}`)
      held = this.customerColumn(table)
      const built = this.tableCall(tool, table, given, held)
      if (typeof built === 'string') return refuse(built)
      if (built) payload = built
    }

    let out: unknown
    try {
      out = await this.o.ctx.tools.call(tool, payload)
    } catch (e) {
      const error = this.failed(e)
      // the table has no such column: it was never read, and the model is told why in plain words
      if (held && error.includes(`has no column "${held}"`)) return refuse(notForCustomers(given.table as string, held))
      this.steps.push({ kind: 'tool', name: tool, detail: error })
      return `tool ${tool} ${error}`
    }
    // sorted keys: the same answer gives the same words to the model, live and in a replay
    const text = stableStringify(out) ?? 'null'
    const rows = tool === 'table-find' ? ((out as { rows?: unknown[] } | null)?.rows?.length ?? 0) : undefined
    this.other += rows ?? 1
    this.steps.push({ kind: 'tool', name: tool, detail: `${clip(stableStringify(payload) ?? '', 200)} answered ${clip(text, 400)}`, ...(rows === undefined ? {} : { found: rows }) })
    return `tool ${tool} answered: ${clip(text, 1500)}`
  }

  // ---- what is not left to the model ----

  private checked(a: Answer | undefined, question: string): AssistantReply {
    const s = this.s
    const check = (name: string, detail: string) => this.steps.push({ kind: 'check', name, detail })
    let answer = a?.answer.trim() ?? ''
    let found = !!answer && a?.found !== false && a?.found !== 'false'

    // cites: what the model lists and what it marks in the text, and of those only the sources it was given
    const have = new Set(this.sources.map((x) => x.n))
    const listed = Array.isArray(a?.cites) ? (a.cites as unknown[]).map(Number).filter((n) => Number.isInteger(n)) : []
    const marked = [...answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]))
    const named = [...new Set([...listed, ...marked])]
    let cites = named.filter((n) => have.has(n)).sort((x, y) => x - y)
    const dropped = named.filter((n) => !have.has(n)).sort((x, y) => x - y)
    if (dropped.length) {
      check('cites', `dropped ${dropped.map((n) => `[${n}]`).join(', ')}: not among the sources`)
      answer = answer.replace(/[ \t]*\[(\d+)\]/g, (mark, n) => (have.has(Number(n)) ? mark : ''))
    }

    const nothing = this.sources.length === 0 && this.other === 0
    if (!found || (s.grounded && nothing)) {
      if (a && found) check('grounded', 'it answered, but nothing it may read was found')
      else if (a) check('found', answer ? 'the model said that nothing covers the question' : 'the model gave no answer')
      answer = s.nothingFound
      found = false
      cites = []
    }

    // to a person: the rules of the settings, in this order
    const h = s.handover
    const misses = this.input.misses + 1
    const flagged = a?.askedForPerson === true || a?.askedForPerson === 'true'
    const topic = h.topics.length ? topicIn(h.topics, [this.input.message, question]) ?? (typeof a?.topic === 'string' ? h.topics.find((t) => words(t).join(' ') === words(a.topic as string).join(' ')) : undefined) : undefined
    let handover: AssistantReply['handover'] = null
    if (h.whenAsked && (flagged || asksForPerson(this.input.message))) handover = { rule: 'asked', reason: 'the customer asked for a person' }
    else if (topic) handover = { rule: 'topic', reason: `the question is about "${topic}"` }
    else if (h.afterMisses > 0 && !found && misses >= h.afterMisses) handover = { rule: 'misses', reason: misses === 1 ? 'the answer found nothing' : `${misses} answers in a row found nothing` }
    if (handover) {
      check('handover', handover.reason)
      // the answer is what the customer is told. What the model wrote is in its step, for the person who takes over.
      if (h.message.trim()) {
        answer = h.message
        cites = []
      }
    }
    // `forPerson` is the data of the review when a person takes over: what was asked, what the customer was told and
    // which documents were found, by title. The passages, the steps and the settings stay in the turn, which has views
    // of its own. It is in every reply, because a workflow can only give the review box a value that is always there.
    const forPerson = { question, answer, sources: [...new Set(this.sources.map((x) => x.title))] }
    return { answer, found, question, sources: this.sources, cites, steps: this.steps, handover, forPerson }
  }
}
