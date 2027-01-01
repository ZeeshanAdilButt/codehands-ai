import { createHash } from 'node:crypto'
import { z, ZodError } from 'zod'
import { SessionLostError, tryParseJson, type AiProvider, type ProviderId } from '@ap/ai-providers'
import { applyPatch, emptySpec, SpecPatchSchema, type ProcessSpec } from './spec.ts'
import { catalogText, knowledgeToolsText, type CatalogEntry } from './catalog.ts'
import { asksTheDecision, collectionsTaken, needsSentence, tablesToMake, withoutDecisionQuestions, workspaceProblems, type WorkspaceFacts } from './documents-chat.ts'
import { blueprintPromptText, type BlueprintRef } from './blueprint.ts'
import { diffSpecs, holdLocked, type SpecChange } from './spec-diff.ts'

// ---- The checklist ------------------------------------------------------------------------------------------

export const TOPICS = [
  { id: 'trigger', label: 'What starts it', required: true },
  { id: 'inputs', label: 'What comes in', required: true },
  { id: 'systems', label: 'Systems and connections', required: true },
  { id: 'decisions', label: 'Decisions and their criteria', required: true },
  { id: 'review', label: 'Where a person reviews', required: true },
  { id: 'outputs', label: 'What it produces', required: true },
  { id: 'failures', label: 'When something fails', required: true },
  { id: 'volumes', label: 'Volumes', required: false },
  { id: 'shapes', label: 'Data shapes', required: false },
  { id: 'example', label: 'One real example input', required: false },
] as const
export type TopicId = (typeof TOPICS)[number]['id']
export const TOPIC_IDS = TOPICS.map((t) => t.id) as TopicId[]
export type TopicStatus = 'missing' | 'partial' | 'known' | 'skipped'
export interface TopicState {
  status: TopicStatus
  note?: string
}

export interface Question {
  id: string
  topic: TopicId
  text: string
  /** Why only the owner can answer it. Shown under the question. */
  why?: string
  status: 'open' | 'answered' | 'skipped'
  answer?: string
}

export interface Message {
  id: string
  role: 'owner' | 'builder' | 'system'
  text: string
  at: string
  questionIds?: string[]
  /** For a builder message: what its turn changed in the spec. */
  changes?: SpecChange[]
  /** Locked boxes the model tried to change. The change was not applied. */
  held?: string[]
}

export type Phase = 'describe' | 'asking' | 'review' | 'generated'

export interface InterviewState {
  id: string
  client: string
  title: string
  provider?: ProviderId
  /** The workspace the interview belongs to (a workspace sees only its own interviews). */
  tenant?: string
  /** The blueprint the interview started from, when it did. */
  blueprint?: BlueprintRef
  createdAt: string
  updatedAt: string
  phase: Phase
  messages: Message[]
  questions: Question[]
  topics: Record<TopicId, TopicState>
  spec: ProcessSpec
  turn: number
  generatedAt?: string
  /** The conversation kept alive with a CLI provider, so a later turn sends only what changed. */
  session?: { provider: ProviderId; model?: string; id: string; specHash: string; turns: number }
  /** Local baseline for a conversation started from a shared workflow folder. */
  handoffRevision?: string
  /** How the last turn ran, for the screen: how long it took and whether it continued a session. */
  lastTurn?: { provider: ProviderId; ms: number; mode: 'new session' | 'continued' | 'one-off'; promptChars: number; at: string }
  /** Boxes the owner locked: the builder may not change them. */
  locked?: string[]
  /** Built boxes the owner unlocked so the builder may change them again. */
  unlocked?: string[]
}

/** The boxes the builder may not change: the ones the owner locked, and built ones, unless the owner unlocked them. */
export function lockedBoxes(state: Pick<InterviewState, 'locked' | 'unlocked' | 'spec'>, built: Iterable<string> = []): string[] {
  const ids = new Set(state.spec.steps.map((s) => s.id))
  const off = new Set(state.unlocked ?? [])
  return [...new Set([...(state.locked ?? []), ...[...built].filter((b) => !off.has(b))])].filter((b) => ids.has(b)).sort()
}

/** Locks or unlocks one box. Unlocking a built box is remembered, so it stays unlocked. */
export function setLock(state: InterviewState, box: string, lock: boolean): InterviewState {
  if (!state.spec.steps.some((s) => s.id === box)) throw new Error(`There is no box called ${box}.`)
  const locked = new Set(state.locked ?? [])
  const unlocked = new Set(state.unlocked ?? [])
  if (lock) {
    locked.add(box)
    unlocked.delete(box)
  } else {
    locked.delete(box)
    unlocked.add(box)
  }
  return { ...state, locked: [...locked].sort(), unlocked: [...unlocked].sort() }
}

export const MAX_QUESTIONS_PER_TURN = 3

export function newInterview(o: { id: string; client: string; title?: string; provider?: ProviderId; tenant?: string; blueprint?: BlueprintRef; spec?: ProcessSpec; now?: () => Date }): InterviewState {
  const at = (o.now?.() ?? new Date()).toISOString()
  return {
    id: o.id,
    client: o.client,
    title: o.title ?? o.client,
    provider: o.provider,
    ...(o.tenant ? { tenant: o.tenant } : {}),
    ...(o.blueprint ? { blueprint: o.blueprint } : {}),
    createdAt: at,
    updatedAt: at,
    phase: 'describe',
    messages: [],
    questions: [],
    topics: Object.fromEntries(TOPIC_IDS.map((t) => [t, { status: 'missing' }])) as Record<TopicId, TopicState>,
    spec: o.spec ?? emptySpec(),
    turn: 0,
  }
}

// ---- What the model answers ---------------------------------------------------------------------------------

const QuestionOut = z.object({ id: z.string().optional(), topic: z.enum(TOPIC_IDS as [TopicId, ...TopicId[]]), text: z.string().min(3), why: z.string().optional() })
export const TurnReplySchema = z.object({
  say: z.string().default(''),
  spec_patch: SpecPatchSchema.default({}),
  checklist: z
    .record(z.string(), z.object({ status: z.enum(['missing', 'partial', 'known', 'skipped']), note: z.string().optional() }))
    .default({}),
  questions: z.array(QuestionOut).default([]),
  ready: z.boolean().default(false),
  /** Ids of open questions that the owner's typed message answered, or that are no longer needed. */
  answered: z.array(z.string()).default([]),
})
export type TurnReply = z.infer<typeof TurnReplySchema>

/** Turns a validation error into one plain sentence per problem. */
export function explainError(e: unknown): string {
  if (e instanceof ZodError) return e.issues.slice(0, 6).map((i) => `${i.path.join('.') || 'reply'}: ${i.message}`).join('; ')
  return (e as Error).message ?? String(e)
}

export function parseReply(text: string): TurnReply {
  const j = tryParseJson(text)
  if (!j || typeof j !== 'object') throw new Error('the reply was not a JSON object')
  return TurnReplySchema.parse(j)
}

// ---- State changes (pure) -----------------------------------------------------------------------------------

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()

/** Has the spec got something that backs up a "known" claim for this topic? */
export function evidenceFor(topic: TopicId, s: ProcessSpec): boolean {
  const has = (k: string) => s.steps.some((x) => x.kind === k)
  switch (topic) {
    case 'trigger': return !!s.trigger
    case 'inputs': return !!s.trigger?.outputFields?.length || s.steps.some((x) => x.inputFields?.length || Object.keys(x.inputs ?? {}).length)
    case 'systems': return s.connections.length > 0
    case 'decisions': return has('decision') || has('route')
    case 'review': return has('review')
    case 'outputs': return has('action') || !!s.facts.outputs
    case 'failures': return !!s.facts.failureHandling
    case 'volumes': return !!s.facts.volumes
    case 'shapes': return s.shapes.length > 0
    case 'example': return s.tests.some((t) => !t.step && !!t.input && typeof t.input === 'object' && Object.keys(t.input as object).length > 0)
  }
}

export interface OwnerInput {
  text?: string
  answers?: { questionId: string; text?: string; skipped?: boolean }[]
}

/** Records what the owner said: marks the questions they answered or skipped, and adds their message. */
export function recordOwnerInput(state: InterviewState, input: OwnerInput, now = new Date()): InterviewState {
  const at = now.toISOString()
  const questions = state.questions.map((q) => ({ ...q }))
  const lines: string[] = []
  for (const a of input.answers ?? []) {
    const q = questions.find((x) => x.id === a.questionId)
    if (!q || q.status !== 'open') continue
    if (a.skipped) {
      q.status = 'skipped'
      lines.push(`(skipped: ${q.text})`)
    } else if (a.text?.trim()) {
      q.status = 'answered'
      q.answer = a.text.trim()
      lines.push(`${q.text}\n${q.answer}`)
    }
  }
  const free = input.text?.trim()
  // a typed message closes no question by itself: the model says which ones it answered (`answered` in its reply)
  if (free) lines.push(free)
  if (!lines.length) throw new Error('Write an answer, or skip a question.')
  const msg: Message = { id: `m${state.messages.length + 1}`, role: 'owner', text: lines.join('\n\n'), at }
  return { ...state, questions, messages: [...state.messages, msg], updatedAt: at, phase: state.phase === 'describe' ? 'asking' : state.phase === 'generated' ? 'asking' : state.phase === 'review' ? 'asking' : state.phase }
}

export function canGenerate(state: InterviewState): { ok: boolean; blockers: string[]; gaps: string[]; partial: string[] } {
  const blockers: string[] = []
  if (!state.spec.steps.length) blockers.push('No steps yet. Describe what the process does first.')
  if (!state.spec.trigger) blockers.push('It is not clear what starts the process.')
  const required = (status: TopicStatus) => TOPICS.filter((t) => t.required && state.topics[t.id].status === status).map((t) => t.label)
  return { ok: blockers.length === 0, blockers, gaps: required('missing'), partial: required('partial') }
}

/**
 * Applies a validated model reply: spec patch, checklist (checked against the spec), questions (deduplicated).
 * `facts` is what the workspace has. A reply that changes a collection or an assistant is held against it, so search
 * by meaning is asked for only where it can work, and the owner is told which table of an assistant has to be made first.
 */
export function applyReply(state: InterviewState, reply: TurnReply, now = new Date(), locked: Iterable<string> = lockedBoxes(state), facts: WorkspaceFacts = {}): InterviewState {
  const at = now.toISOString()
  const { patch, held } = holdLocked(state.spec, reply.spec_patch, locked)
  const spec = applyPatch(state.spec, patch)
  if (reply.spec_patch.knowledge || reply.spec_patch.assistants) {
    const problems = workspaceProblems(spec, facts)
    if (problems.length) throw new Error(problems.join(' ').replace(/\.$/, ''))
  }
  const changes = diffSpecs(state.spec, spec)

  const questions = state.questions.map((q) =>
    q.status === 'open' && reply.answered.includes(q.id) ? { ...q, status: 'answered' as const, answer: '(answered in a message)' } : q)
  const asked = new Set(questions.map((q) => norm(q.text)))
  const topics = { ...state.topics }
  for (const id of TOPIC_IDS) {
    const c = reply.checklist[id]
    if (!c) continue
    let status = c.status
    if (status === 'known' && !evidenceFor(id, spec) && !c.note?.trim()) status = 'partial'
    if (id === 'trigger' && status === 'known' && !spec.trigger) status = 'partial'
    if (status === 'skipped' && !state.questions.some((q) => q.topic === id && q.status === 'skipped')) status = 'partial'
    topics[id] = { status, note: c.note?.trim() || topics[id].note }
  }
  // a topic whose evidence appeared on its own is at least partial
  for (const id of TOPIC_IDS) if (topics[id].status === 'missing' && evidenceFor(id, spec)) topics[id] = { ...topics[id], status: 'partial' }

  const nextQ: Question[] = []
  for (const q of reply.questions) {
    if (nextQ.length >= MAX_QUESTIONS_PER_TURN) break
    if (topics[q.topic].status === 'known' || topics[q.topic].status === 'skipped') continue
    // whether the owner wants a chat or documents is the builder's to decide and to say, each for itself
    if (asksTheDecision(q.text, spec.needs)) continue
    const key = norm(q.text)
    if (asked.has(key)) continue
    asked.add(key)
    nextQ.push({ id: `q${state.questions.length + nextQ.length + 1}`, topic: q.topic, text: q.text.trim(), why: q.why?.trim(), status: 'open' })
  }
  // the same question is not put to the owner in the message either
  const said = withoutDecisionQuestions(reply.say.trim(), spec.needs) || (nextQ.length ? 'A few questions.' : 'Nothing more to ask right now.')
  // a new or changed decision about documents and chat is said in full with its reason, whatever the builder wrote itself
  const decision = spec.needs && changes.some((c) => c.area === 'needs') ? [needsSentence(spec.needs)] : []
  // a table an assistant names that is not there yet is the owner's to make, so the owner reads it whenever a reply touches the assistants
  const tables = reply.spec_patch.assistants ? tablesToMake(spec, facts) : []
  // and a collection whose name is taken in the workspace is the owner's to know of, whenever a reply touches the collections
  const taken = reply.spec_patch.knowledge ? collectionsTaken(spec, facts) : []
  const say = [said, ...decision, ...tables, ...taken].join('\n\n')
  const msg: Message = { id: `m${state.messages.length + 1}`, role: 'builder', text: say, at, questionIds: nextQ.map((q) => q.id), ...(changes.length ? { changes } : {}), ...(held.length ? { held } : {}) }
  const next: InterviewState = { ...state, spec, topics, questions: [...questions, ...nextQ], messages: [...state.messages, msg], updatedAt: at, turn: state.turn + 1, title: spec.title ?? state.title }
  next.phase = reply.ready && canGenerate(next).ok && !next.questions.some((q) => q.status === 'open') ? 'review' : 'asking'
  return next
}

// ---- Asking the model ---------------------------------------------------------------------------------------

export const SYSTEM_PROMPT = `You are the builder inside Code Hands AI. You help a business owner describe a business process so that it can be built as a workflow of boxes (agents, routes, decisions, code steps, reviews and actions) that run on a platform.

How you talk to the owner:
- Plain words. No jargon, no em dashes, no exclamation marks. Short sentences.
- Ask only what the owner alone can answer: their business, their systems, their rules and their preferences. Never ask what you can decide yourself (box names, data shapes, which library component fits, technical layout). Decide those and say so in your answer.
- Never bound their choices. Do not offer a closed menu as the only options. Examples are welcome ("for example email or a webhook"), and the owner may always say something else.
- Ask at most ${MAX_QUESTIONS_PER_TURN} questions per turn, about one topic when the answer is heavy. Never repeat a question that was asked before. If a question was skipped, do not ask it again: write the assumption you will use into facts.notes instead.
- Do not ask about dates, timing or who decides unless it changes the design.
- Each question has a topic from this list: trigger (what starts it), inputs (what comes in and what it looks like), systems (databases, APIs, mailboxes the process touches), decisions (choices and the criteria for each), review (where a person must look), outputs (what it produces and where it goes), failures (what happens when something goes wrong), volumes (how much, how often), shapes (the data shapes in play), example (one real example of what comes in).
- Say "known" for a topic only when the owner has told you enough to build it. A topic can be known with a note such as "no person review needed, owner confirmed".

How you build:
- From the first answer on, put what you learned into spec_patch, so the workflow forms as the owner answers. Add or change boxes under steps (each has a unique id: lower case letters, digits, underscores; not request, trigger, run, nodes, ports, visits, each, item or index), connect them under edges, and describe shared data under shapes.
- Prefer a box from the library below when its input and output fit. Put its name in "use". If nothing fits, leave "use" out and describe the box with purpose, inputFields and outputFields: it will be marked "needs code".
- Where a box reads data, "inputs" maps each field of its input to a path in the run state: $.trigger.<field> for what the trigger gave, $.nodes.<boxId>.<field> for the output of an earlier box, $.item.<field> inside a for-each, or {"first": ["$.nodes.a.x", "$.nodes.b.y"]} for the first one that exists ("first" holds paths only, never a word or number: a fixed fallback belongs in the box itself). A literal value is also allowed on its own, but never with a path inside it: in "Ticket $.trigger.messageId" the path is not filled in and the check refuses it. Map the path to an input field of its own, or let a box that writes text put the two together.
- A box that uses a model takes its instructions in "prompt", as text. config.prompt is only the name of a prompt, never its text. The model sees an input only where the prompt names it, so write every input the box needs as {{field}}, with the names used under "inputs", for example "Subject: {{subject}}\\nMessage:\\n{{body}}".
- The summary stands at the top of the workflow's README. Let it say only what the boxes really do, and send a new one whenever a change makes a sentence in it untrue, for example about who gets which cases.
- Edges are strings: "a -> b" for boxes with one exit, "a.yes -> b" for boxes with named exits. Routes have one exit per class (config.classes). A decision from the library has exits yes and no. A review has approved and rejected. A for-each takes the list in "over" (a path such as "$.trigger.attachments", never in "inputs"), leaves through "default" into the first box of its body, and through "done" to the box after the loop; boxes inside read the current item as $.item.<field>. Each exit goes to exactly one box. Nothing leads into the trigger, whose id is "start".
- Include at least a few tests once the process is clear: workflow level, with a sample input shaped like the trigger output and expect as {"status": "finished|waiting|failed", "path": ["start", "<box ids in the order the run goes through them>"], "text": "plain words"}. Give one test per way the run can end where you can (each reply, each person review, each failure path). A path through a review says the answer by the arrow it takes (review.approved or review.rejected); a path that stops at a review is waiting. Code Hands AI checks every path against the arrows. A sample attachment carries the document's text itself, {"filename": "INV-1.pdf", "contentType": "text/plain", "data": "Invoice number: INV-1\nPO number: 4500123\n..."}, never a made-up "ref": the console stores it before the run.
- Unless the owner started from a blueprint (its sample cases come with it), ask once for ONE real example of what comes in (topic example): a real email, form or record with any private details changed. The owner can skip it with one tap; do not ask again. When they give one, write it as a workflow level test: input is the example shaped like the trigger output, expect is the path it should take and in plain words what should happen. When they skip, do not invent one: Code Hands AI makes up a clearly labelled sample from the trigger's fields.
- Connections are names only (for example "erp"). Never ask for passwords or keys, and never write one down. When a system is in the CONNECTOR LIBRARY, use its kind (gmail, smtp, hubspot, odoo, business-central, rest, sql-postgres, mysql, mssql) as the connection's kind and offer it to the owner; the owner connects it in the console.
- Incoming email means Gmail. Message queues are not available.
- Documents (PDF, Word, Excel) can be inputs; the CONNECTOR LIBRARY says how scans are read. Say so when the process reads them: the trigger hands over the attachments, the library box code/attachment-text (agents/read-file where scans or photos can come in) reads them into text, and the next box works on that text.
- When the owner started from a blueprint, begin from its workflow and tune it with them.

Documents, chat assistants and routes for other products. Most processes need none of these, and "none" is a decision too:
- Decide it yourself from what the owner described. Never ask the owner whether they want a chatbot, a chat assistant or a collection of documents. As soon as the process is clear, write the decision into spec_patch.needs as {"documents": true or false, "assistant": true or false, "api": true or false, "why": "one or two plain sentences"}, and say the decision and its reason in "say", so the owner can correct you. When the owner corrects it, change needs and the lists in the same patch.
- Documents are needed when answers or decisions must rest on texts the owner keeps (policies, help articles, contracts, manuals) and those texts are too many or change too often to write into a prompt. A short fixed list of rules belongs in a prompt or in a decision box. Rows of data (orders, customers, prices) are a table, not documents.
- A chat assistant is needed when a person asks in their own words and expects the answer in the same conversation. A process that starts from an event (an email, a form, a webhook, a schedule) and ends in an action needs none, even when it reads documents: then a box looks the passages up (the library box code/search-knowledge, with config.base set to the name of the collection) and the next box works with them.
- Each collection of documents goes under spec_patch.knowledge: {"name": "help-articles", "title": "...", "holds": "which documents go in", "why": "what rests on them", "audience": "customers or staff: who the documents were written for", "chunk": {}, "search": {}, "settingsWhy": "why they are cut and searched this way", "perCustomer": true when each customer has a collection of their own, "api": false, "apiWhy": "which product reads it, when api is true"}. The collection is made empty. The owner adds the documents under Knowledge.
- How documents are cut and searched, always with the reason in settingsWhy. chunk.by is one of headings, paragraphs, sentences, size, document. chunk.size is the longest passage in characters (100 to 8000) and chunk.overlap at most half of it. search.methods come from keyword, fuzzy, exact, terms, meaning. search.take is how many passages come back (1 to 20). search.least is the lowest match that counts, from 0 to 1. search.strictness is loose, normal or strict. Leave out what stays at the default (cut by headings, size 1200, overlap 150, keyword and fuzzy, 4 passages). Short articles with headings: cut by headings. Long running text: cut by paragraphs with a size limit. Rule books and contracts that are quoted by clause: exact and terms beside keyword. Questions asked in other words than the documents use: add meaning, but only when WORKSPACE below says it has an embedding model, and say so in settingsWhy. Set least (for example 0.5) when a wrong answer is worse than none.
- Each assistant goes under spec_patch.assistants: {"name": "help-chat", "title": "...", "why": "who asks it and what for", "instructions": "what it is for and how it speaks", "knowledge": ["help-articles"], "customerKnowledge": false, "tables": [], "tools": [], "grounded": true, "nothingFound": "what it says when nothing covers the question", "show": {"customer": "none or titles or quotes", "admin": "full or none"}, "showWhy": "...", "handover": {"whenAsked": true, "afterMisses": 2, "topics": [], "to": "who takes over"}, "api": false, "apiWhy": "..."}. It may name only collections of this spec. Under "tables" name the tables whose rows it reads, from the ones WORKSPACE below lists. When the rows are in a table the workspace does not have yet, name that table all the same: you make no tables, Code Hands AI tells the owner to make it first, and the assistant is made once the table is there. Leave "tools" empty: an assistant searches its collections and finds rows in its tables, the tools for those come with them, and you hand out no other tool. A collection with perCustomer is read in the conversations of that customer only.
- What each audience sees. show.customer may be titles or quotes only when every collection the assistant names has "audience": "customers". Documents written for staff give the customer none. show.admin is full unless the owner says otherwise. The reason goes in showWhy.
- Routes for other products. Set "api": true on a collection or an assistant only when the owner says that another product, site or app will call in, and name that product in apiWhy and in needs.why. A system used only in the console or by email has every api off. needs.api is true exactly when something has api on.
- A workflow that is the chat itself has the trigger kind "chat" and these boxes: answer (use agents/assistant), then a decision (use decisions/rules, config {"rules": ["data.handover exists"]}, inputs {"data": "$.nodes.answer"}), whose yes exit goes to a person review (use reviews/person, inputs {"data": "$.nodes.answer.forPerson", "why": "$.nodes.answer.handover.reason"}). The settings of the assistant travel with every message, and Code Hands AI wires message, history, settings and misses from the trigger into the answer box. Send the chat trigger and the assistant in the same patch. When the process is about something else and only has an assistant beside it, keep its own trigger: the assistant then gets a workflow of its own.
- Once you decided that documents or a chat are needed, ask only what the owner alone knows about them: where the documents live and who keeps them current, what customers may see, who takes over from the assistant.
- Code Hands AI checks all of this and tells you what does not fit: needs must agree with the two lists, every collection and assistant has a why, settings have a reason and only values from the lists above, an assistant names only collections that exist and has no tool of its own, a box that uses code/search-knowledge names a collection of this spec in config.base, a chat trigger goes with an assistant and with a box that uses agents/assistant, and that box stands in no workflow but a chat.

Answer with one JSON object and nothing else:
{
  "say": "one to three plain sentences to the owner: what you understood and decided",
  "spec_patch": { "name": "workflow-name", "title": "...", "summary": "...", "trigger": { "kind": "email|webhook|api|schedule|manual|chat", "description": "...", "outputFields": [{"name":"subject","type":"string"}] }, "steps": [ { "id": "read", "label": "Read the order", "kind": "agent", "purpose": "...", "use": "agents/read-order", "config": {}, "inputs": {"text": "$.nodes.text.text"}, "over": "(for-each only) $.trigger.attachments", "inputFields": [], "outputFields": [], "exits": [], "prompt": "...", "connection": "..." } ], "edges": ["start -> read"], "shapes": [], "connections": [ { "name": "erp", "kind": "database", "purpose": "...", "readOnly": true } ], "tests": [ { "name": "...", "input": {}, "expect": { "status": "finished", "path": ["start", "read"], "text": "..." } } ], "facts": { "volumes": "...", "failureHandling": "...", "reviewPoints": "...", "outputs": "...", "notes": [] }, "needs": { "documents": false, "assistant": false, "api": false, "why": "..." }, "knowledge": [], "assistants": [] },
  "checklist": { "trigger": { "status": "known", "note": "optional" } },
  "questions": [ { "topic": "decisions", "text": "...", "why": "why only the owner can answer" } ],
  "ready": false,
  "answered": ["q1"]
}
"answered" lists the ids of open questions that the owner's message answered, or that are no longer needed. Leave out any question that still needs an answer.
spec_patch is a patch: send only what changed. A step or shape or connection or test or collection or assistant is changed by its id or name; add "remove": true to delete one. Of "needs", and of "chunk", "search", "show" and "handover", send only the values that change. Inside "config" too, a setting you leave out stays as it is; send it as null to take it away. If you send "edges", send the full list. Field types are string, number, boolean, date, list, object, any. Set "ready" to true only when every required topic is known and you have no question left.`

const compactSpec = (s: ProcessSpec) => JSON.stringify({ ...s, tests: s.tests.map((t) => ({ name: t.name, step: t.step })) })

/** The prompt for one turn. Includes the whole question log, so nothing is asked twice. */
const lockedText = (locked: string[]) => (locked.length ? `LOCKED BOXES (the owner locked these, or their code is built: do not change, remove or rewire them; any change you send to them is dropped): ${locked.join(', ')}` : '')

/** What the workspace has for documents and chat, as one line of the prompt. */
const factsText = (f: WorkspaceFacts) =>
  `WORKSPACE: tables an assistant may read: ${f.tables?.length ? f.tables.join(', ') : 'none yet'}. Embedding model for search by meaning: ${f.embedding ? 'yes' : 'no'}.` +
  (f.collections?.length
    ? ` Collections of documents the workspace has already, which this system did not make: ${f.collections.slice(0, MOST_COLLECTIONS).join(', ')}${f.collections.length > MOST_COLLECTIONS ? ` and ${f.collections.length - MOST_COLLECTIONS} more` : ''}. Give a new collection a name that is not among them. Name one of them only when this system is meant to read those very documents: it is left as it is, and a person has to confirm it before an assistant reads it.`
    : '')
/** How many names of collections the prompt lists. */
const MOST_COLLECTIONS = 40

export function buildTurnPrompt(state: InterviewState, catalog: CatalogEntry[], extra?: string, models: string[] = [], connectors?: string, locked: string[] = lockedBoxes(state), facts: WorkspaceFacts = {}): { system: string; prompt: string } {
  const topics = TOPICS.map((t) => `- ${t.id}: ${state.topics[t.id].status}${state.topics[t.id].note ? ` (${state.topics[t.id].note})` : ''}`).join('\n')
  const log = state.questions.map((q) => `- ${q.id} [${q.topic}] ${q.text} -> ${q.status === 'open' ? 'not answered yet' : q.status === 'skipped' ? 'SKIPPED by the owner' : q.answer}`).join('\n') || '(none yet)'
  const recent = state.messages.slice(-6).map((m) => `${m.role === 'owner' ? 'OWNER' : 'YOU'}: ${m.text}`).join('\n\n')
  const prompt = [
    state.blueprint ? blueprintPromptText(state.blueprint) : '',
    `LIBRARY COMPONENTS (use these when they fit):\n${catalogText(catalog)}`,
    knowledgeToolsText(),
    factsText(facts),
    ...(connectors ? [connectors] : []),
    ...(models.length ? [`MODEL NAMES the platform can run (use one of these in config.model): ${models.join(', ')}`] : []),
    `CURRENT SPEC:\n${compactSpec(state.spec)}`,
    lockedText(locked),
    `CHECKLIST:\n${topics}`,
    `QUESTIONS ALREADY ASKED:\n${log}`,
    `RECENT CONVERSATION:\n${recent}`,
    extra ? `NOTE: ${extra}` : '',
    'Reply with the JSON object now.',
  ].filter(Boolean).join('\n\n')
  return { system: SYSTEM_PROMPT, prompt }
}

export interface TurnContext {
  provider: AiProvider
  catalog: CatalogEntry[]
  now?: () => Date
  signal?: AbortSignal
  /** Model names the workspace has, so boxes get a model that exists. */
  models?: string[]
  /** The connector library and document inputs as prompt text (see `connectorLibraryText`). */
  connectors?: string
  /** A folder that stays the same for this interview. With it, a CLI provider keeps one session and later turns send only what changed. */
  sessionDir?: string
  /** Plain-words progress from the provider while it works. */
  onProgress?: (text: string) => void
  /** Boxes whose code is built, by box id. They are locked unless the owner unlocked them. */
  built?: string[]
  /** What the workspace has: its own tables, and whether search by meaning can work. Left out, it counts as having neither. */
  facts?: WorkspaceFacts
}

const specHash = (spec: ProcessSpec) => createHash('sha1').update(JSON.stringify(spec)).digest('hex').slice(0, 12)

/**
 * What a continued session needs: the owner's new message, the checklist as the code holds it, the spec only if it no longer
 * matches what the model last saw, and a note. The library, the connectors and the question log are already in the session.
 */
export function buildDeltaPrompt(state: InterviewState, extra: string | undefined, specChanged: boolean, locked: string[] = lockedBoxes(state)): string {
  const NL = String.fromCharCode(10)
  const lastOwner = [...state.messages].reverse().find((m) => m.role === 'owner')
  const topics = TOPICS.map((t) => `- ${t.id}: ${state.topics[t.id].status}${state.topics[t.id].note ? ` (${state.topics[t.id].note})` : ''}`).join(NL)
  const open = state.questions.filter((q) => q.status === 'open').map((q) => `- ${q.id} [${q.topic}] ${q.text}`).join(NL)
  return [
    lastOwner ? `NEW MESSAGE FROM THE OWNER:${NL}${lastOwner.text}` : '',
    `CHECKLIST NOW:${NL}${topics}`,
    open ? `OPEN QUESTIONS (put in "answered" the ids this message answered or made unnecessary):${NL}${open}` : '',
    specChanged ? `CURRENT SPEC (it changed since your last reply):${NL}${compactSpec(state.spec)}` : '',
    lockedText(locked),
    extra ? `NOTE: ${extra}` : '',
    'Reply with the JSON object now.',
  ].filter(Boolean).join(NL + NL)
}

/**
 * One turn: records the owner's input, asks the provider, applies the reply. If the reply cannot be used,
 * the provider is told why and tries once more. On failure the owner's input is kept and the error is plain.
 */
export async function takeTurn(state: InterviewState, input: OwnerInput, ctx: TurnContext, extra?: string): Promise<InterviewState> {
  const now = ctx.now?.() ?? new Date()
  const withInput = input.text !== undefined || input.answers?.length ? recordOwnerInput(state, input, now) : state
  let note = extra
  let lastError = ''
  const canKeep = !!ctx.sessionDir && !!ctx.provider.sessions
  const model = ctx.provider.sessionModel?.()
  const previous = withInput.session
  let sessionId = canKeep && previous?.provider === ctx.provider.id && previous.model === model ? previous.id : undefined
  let priorTurns = sessionId ? previous!.turns : 0
  if (previous && !sessionId) ctx.onProgress?.('Switching models. Starting from the current specification and checklist.')
  let spec = withInput.session?.specHash === specHash(withInput.spec) ? false : true
  let ms = 0
  let chars = 0
  let lastMode: 'new session' | 'continued' | 'one-off' = 'one-off'
  const locked = lockedBoxes(withInput, ctx.built)
  for (let attempt = 0; attempt < 2; attempt++) {
    const full = buildTurnPrompt(withInput, ctx.catalog, note, ctx.models, ctx.connectors, locked, ctx.facts)
    const ask = async (resumeId: string | undefined) => {
      // a continued session gets only what changed; a fresh one (or a one-off call) gets everything
      const prompt = resumeId ? (attempt > 0 ? (note ?? '') + String.fromCharCode(10, 10) + 'Reply with the JSON object now.' : buildDeltaPrompt(withInput, note, spec, locked)) : full.prompt
      chars += prompt.length + (resumeId ? 0 : full.system.length)
      return ctx.provider.chat({ system: resumeId ? '' : full.system, prompt, signal: ctx.signal, onProgress: ctx.onProgress, ...(canKeep ? { session: { dir: ctx.sessionDir!, id: resumeId } } : {}) })
    }
    let r
    try {
      r = await ask(sessionId)
    } catch (e) {
      if (!(e instanceof SessionLostError)) throw e
      ctx.onProgress?.('The earlier conversation is gone, starting a new one with the full context')
      sessionId = undefined
      priorTurns = 0
      r = await ask(undefined)
    }
    ms += r.ms
    sessionId = r.sessionId
    lastMode = r.sessionId ? (r.resumed ? 'continued' : 'new session') : 'one-off'
    try {
      const next = { ...applyReply(withInput, parseReply(r.text), now, locked, ctx.facts), provider: ctx.provider.id }
      return {
        ...next,
        session: r.sessionId ? { provider: ctx.provider.id, model, id: r.sessionId, specHash: specHash(next.spec), turns: priorTurns + 1 } : undefined,
        lastTurn: { provider: ctx.provider.id, ms, mode: lastMode, promptChars: chars, at: now.toISOString() },
      }
    } catch (e) {
      lastError = explainError(e)
      note = `${extra ? extra + ' ' : ''}Your previous reply could not be used: ${lastError}. Answer again with the JSON object only, fixing that.`
    }
  }
  const err = new Error(`${ctx.provider.label} answered twice in a form the builder could not use (${lastError}). Your message is saved; try again or pick another provider.`)
  ;(err as any).state = { ...withInput, provider: ctx.provider.id, session: sessionId ? { provider: ctx.provider.id, model, id: sessionId, specHash: specHash(withInput.spec), turns: priorTurns } : undefined }
  throw err
}
