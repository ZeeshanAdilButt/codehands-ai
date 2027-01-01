/** What the assistant screens share: what the API gives, the words for it, and what leaves the settings form. */
export type SourceDetail = 'none' | 'titles' | 'quotes'
export interface Handover { whenAsked: boolean; afterMisses: number; topics: string[]; to: string; message: string }
export interface AssistantSettings {
  instructions: string; model: string
  knowledge: string[]; customerKnowledge: boolean; tables: string[]; tools: string[]
  grounded: boolean; nothingFound: string; followUps: 'rewrite' | 'as-is'; history: number; maxSteps: number
  show: { customer: SourceDetail; admin: 'none' | 'full' }
  handover: Handover
  api: boolean
}
export interface Assistant { name: string; title: string; settings: AssistantSettings; workflow: string; revision: number; createdAt: string; updatedAt: string }
export type ConversationStatus = 'open' | 'waiting-person' | 'closed'
export interface Conversation { id: string; assistant: string; customer?: string; status: ConversationStatus; turns: number; startedBy?: string; createdAt?: string; updatedAt: string }

type Role = 'customer' | 'assistant' | 'person'
type Status = 'pending' | 'done' | 'failed'
export interface CustomerSource { n: number; title: string; link?: string; heading?: string; page?: number; quote?: string }
/** A turn as the server gives it for a customer. The customer side of the test chat is drawn from this and from nothing else. */
export interface CustomerTurn { id: string; n: number; role: Role; text: string; at: string; status: Status; handedOver: boolean; sources?: CustomerSource[] }
export interface AdminSource { n: number; id: string; base: string; document: string; title: string; heading?: string; page: number; text: string; match: number; by: string[]; link?: string }
export interface Step { kind: 'rewrite' | 'search' | 'tool' | 'model' | 'check'; name?: string; detail?: string; found?: number }
export interface TurnCost { usd: number; tokensIn: number; tokensOut: number }
export type HandoverRule = 'asked' | 'misses' | 'topic' | 'model'
/** The same turn as the server gives it for the client's own people. */
export interface AdminTurn extends Omit<CustomerTurn, 'sources'> {
  runId?: string; found?: boolean; question?: string; steps?: Step[]; cost?: TurnCost
  handover?: { rule: HandoverRule; reason: string } | null; handoverState?: 'open' | 'closed'
  cites?: number[]; sources?: AdminSource[]; by?: string; error?: string
}
export interface Transcript<T> { conversation: Conversation; turns: T[] }

/** The workflow an assistant gets when it names no other. A collection lists this name when it limits who may search it. */
export const ownWorkflow = (name: string) => `assistant-${name}`
export const assistantAt = (name: string, rest = '') => `/v1/assistants/${encodeURIComponent(name)}${rest}`
export const conversationAt = (id: string, as?: 'customer') => `/v1/conversations/${encodeURIComponent(id)}${as ? '?as=customer' : ''}`

/** The one line every assistant screen carries about what was tried. */
export const STAND_IN = 'Tried only with stand-in models so far: in our tests no real model has answered a turn. Try yours in the test chat before a customer writes to it.'

export const SHOW_CUSTOMER: Record<SourceDetail, [string, string]> = {
  none: ['Nothing of the sources', 'The answer alone. Marks such as [1] are taken out of the text before it leaves the server.'],
  titles: ['The titles of the sources', 'The title of each source the answer cites, and its link when the document has one.'],
  quotes: ['The titles and the quoted passages', 'The title, the heading, the page and the passage itself, for each source the answer cites.'],
}
export const SHOW_ADMIN: Record<'none' | 'full', [string, string]> = {
  full: ['Everything', 'Every passage that was found with its match, which search found it, and what each step did.'],
  none: ['No passages', 'No sources and no detail of the steps, for workspaces where the documents are not for everybody who may open this page. The run record still holds them, behind the permissions of runs.'],
}
export const ROLE: Record<Role, string> = { customer: 'Customer', assistant: 'Assistant', person: 'Person' }
export const CONVERSATION: Record<ConversationStatus, string> = { open: 'Open', 'waiting-person': 'Waits for a person', closed: 'Closed' }
export const RULE: Record<HandoverRule, string> = {
  asked: 'The customer asked for a person',
  misses: 'Too many answers in a row found nothing',
  topic: 'The question is about a topic that goes to a person',
  model: 'The model asked for a person',
}
const STEP: Record<Step['kind'], string> = { rewrite: 'Made the message a full question', search: 'Searched', tool: 'Called', model: 'Asked the model', check: 'Checked' }

/** Names typed with commas or on lines of their own, each once. */
export const listOf = (text: string): string[] => [...new Set(text.split(/[,\n]/).map((x) => x.trim()).filter(Boolean))]
export const textOf = (list: string[]) => list.join(', ')

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const differing = <T extends object>(before: T, after: T): Partial<T> => Object.fromEntries(Object.entries(after).filter(([k, v]) => !same(v, (before as Record<string, unknown>)[k]))) as Partial<T>

/**
 * What a save sends: only the settings that differ from the saved ones. The server lays them over what it has, and its
 * audit log then names what was really changed. A list is sent whole, because the server takes a list as it comes.
 */
export function changedSettings(before: AssistantSettings, after: AssistantSettings): Partial<Omit<AssistantSettings, 'show' | 'handover'>> & { show?: Partial<AssistantSettings['show']>; handover?: Partial<Handover> } {
  const { show, handover, ...plain } = differing(before, after)
  return { ...plain, ...(show ? { show: differing(before.show, after.show) } : {}), ...(handover ? { handover: differing(before.handover, after.handover) } : {}) }
}

/** Why the form cannot be saved as it is, or nothing. The server checks the same again. */
export function wrongIn(s: AssistantSettings): string | undefined {
  const whole = (n: number, from: number, to: number) => Number.isInteger(n) && n >= from && n <= to
  if (!whole(s.history, 0, 50)) return 'Earlier turns the model sees: a whole number from 0 to 50.'
  if (!whole(s.maxSteps, 1, 12)) return 'Model steps for one turn: a whole number from 1 to 12.'
  if (!whole(s.handover.afterMisses, 0, 1000)) return 'Answers in a row that found nothing: a whole number, 0 for never.'
  if (s.grounded && !s.nothingFound.trim()) return 'Write what it says when nothing was found.'
  return undefined
}

/** A collection in the picker of an assistant, as far as the picker needs it. */
export interface Pickable { name: string; title: string; customer: string | null; access: { workflows: string[] | null } }
/**
 * Why a collection cannot be one an assistant names, or nothing. The server refuses these when it is saved, and a run that
 * may not search a collection fails, so the picker says it before.
 */
export function cannotName(base: Pickable, workflow?: string): string | undefined {
  if (base.customer) return `Belongs to the customer ${base.customer}. Turn on "the customer's own collections" to read it in that customer's conversations.`
  // before an assistant is made its workflow has no name yet, so only the server can say this then
  if (workflow && base.access.workflows && !base.access.workflows.includes(workflow)) return `Open to a list of workflows that leaves out ${workflow}. Add it under "Who may search it" of the collection.`
  return undefined
}

/** One turn of the test chat: the two answers of the server for it, side by side. */
export interface Pair { id: string; n: number; customer?: CustomerTurn; admin?: AdminTurn }
/** Puts the two transcripts next to each other by the id of the turn, in the order of the conversation. Nothing moves from one side to the other. */
export function pairs(admin: AdminTurn[], customer: CustomerTurn[]): Pair[] {
  const out = new Map<string, Pair>()
  for (const t of admin) out.set(t.id, { id: t.id, n: t.n, admin: t })
  for (const t of customer) out.set(t.id, { ...(out.get(t.id) ?? { id: t.id, n: t.n }), customer: t })
  return [...out.values()].sort((a, b) => a.n - b.n)
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * What the server gave the client's own people for a turn and did not give the customer, in words. It is read off the two
 * answers as they came: it describes what the server left out, it hides nothing itself.
 */
export function heldBack(p: Pair): string[] {
  const a = p.admin
  if (!a || a.role !== 'assistant') return []
  const c = p.customer
  const out: string[] = []
  if (!c) return ['the whole turn']
  const shown = c.sources ?? []
  const found = a.sources ?? []
  if (c.text !== a.text && a.status === 'done') out.push('the source marks in the text')
  if (found.length) {
    const unseen = found.filter((s) => !shown.some((x) => x.n === s.n)).length
    if (unseen) out.push(shown.length ? `${count(unseen, 'passage')} that the search found and the answer does not cite` : `all ${count(found.length, 'source')}`)
    if (shown.length && !shown.some((s) => s.quote !== undefined)) out.push('the text of the passages')
    out.push('how well each passage matched and which search found it', 'the ids of the documents and the name of the collection')
  }
  if (a.steps?.length) out.push(`the ${count(a.steps.length, 'step')} it took`)
  if (a.question) out.push('the full question that was searched')
  if (a.cost) out.push('the cost')
  if (a.runId) out.push('the id of the run')
  if (a.handover) out.push('why a person was asked')
  if (a.error) out.push('why the turn failed')
  return out
}

/** One step of a turn in a few words. The detail, when the settings let it through, is shown under it as it came. */
export function stepWords(s: Step): string {
  const what = s.name && s.kind !== 'rewrite' ? `${STEP[s.kind]} ${s.name}` : STEP[s.kind]
  return s.found === undefined ? what : `${what}: ${s.found ? `${s.found} found` : 'nothing found'}`
}

/** "$0.0012, 1,240 tokens in and 86 out", or that it cost nothing, as a stand-in model does. */
export function costWords(c: TurnCost): string {
  const tokens = `${c.tokensIn.toLocaleString('en-US')} tokens in and ${c.tokensOut.toLocaleString('en-US')} out`
  return c.usd ? `$${c.usd < 1 ? c.usd.toFixed(4) : c.usd.toFixed(2)}, ${tokens}` : `No cost, ${tokens}`
}

/** Whether an answer is still being written, so the chat looks again and takes no second message. */
export const answering = (turns: { status: Status }[] | undefined) => !!turns?.some((t) => t.status === 'pending')

/** What `GET /v1/assistants/tools` gives: the tools that can be ticked, and the connections whose tools it does not know. */
export interface ToolList { tools: { name: string; description: string; reads: boolean }[]; unlisted: string[] }

/**
 * The checkboxes of "Other tools". A name that is saved and not on the list stays one of them, so that saving the form
 * does not drop it without a word.
 */
export function toolItems(list: ToolList | undefined, saved: string[]): { value: string; label: string; note?: string }[] {
  const listed = (list?.tools ?? []).map((t) => {
    // the first sentence is enough to know a tool by
    const about = t.description.split(/(?<=\.)\s/)[0] ?? ''
    const note = [t.reads ? 'Only reads.' : '', about, t.name.startsWith('table-') ? 'Only on the tables ticked above.' : ''].filter(Boolean).join(' ')
    return { value: t.name, label: t.name, ...(note ? { note } : {}) }
  })
  const other = saved.filter((n) => !listed.some((t) => t.value === n)).map((n) => ({ value: n, label: n, ...(list ? { note: 'Saved for this assistant and not on the list of tools here.' } : {}) }))
  return [...listed, ...other]
}

/** A chat assistant of a blueprint that was not made, and the reason the server gave. */
export interface WaitingAssistant { name: string; why: string }

/** What a person is told about the assistants of a blueprint that were not made, or nothing when none is waiting. */
export function waitingWords(waiting: WaitingAssistant[] | undefined): string | undefined {
  return waiting?.length ? waiting.map((w) => `The chat assistant "${w.name}" was not made: ${w.why.replace(/[.\s]+$/, '')}.`).join(' ') : undefined
}

/** Whether a move to live is all an assistant waits for. */
export const waitsForLive = (w: WaitingAssistant) => /is not live in this workspace yet\.?$/.test(w.why)

/**
 * The same right after a deploy or a test of a draft. The console tries again at the move to live, which helps only
 * the assistants that wait for that, so the sentence is said when all of them do.
 */
export function draftWaitingWords(waiting: WaitingAssistant[] | undefined): string | undefined {
  const said = waitingWords(waiting)
  return said && (waiting!.every(waitsForLive) ? `${said} The console tries again when this workflow is made live.` : said)
}

const removedWords = (removed: string[]) => removed.map((n) => `The chat assistant "${n}" was removed from this workspace, so it was not made again. Add one under Assistants if you want it back.`).join(' ')

/** What a move to live did for the assistants of the blueprint the workflow came from. */
export function liveWords(r: { made: string[]; waiting: WaitingAssistant[]; removed?: string[] }): string | undefined {
  const made = r.made.length ? `Made the chat ${r.made.length === 1 ? 'assistant' : 'assistants'} ${r.made.map((n) => `"${n}"`).join(', ')}. See Assistants.` : undefined
  return [made, waitingWords(r.waiting), removedWords(r.removed ?? [])].filter(Boolean).join(' ') || undefined
}

/** What an assistant may read, in a few words, for the list. */
export function readsWords(s: Pick<AssistantSettings, 'knowledge' | 'customerKnowledge' | 'tables' | 'tools'>): string {
  const parts = [
    s.knowledge.length ? count(s.knowledge.length, 'collection') : '',
    s.customerKnowledge ? "the customer's own collections" : '',
    s.tables.length ? count(s.tables.length, 'table') : '',
    s.tools.length ? count(s.tools.length, 'tool') : '',
  ].filter(Boolean)
  return parts.length ? parts.join(', ') : 'Nothing yet'
}
