/**
 * Chat assistants: an agent with its own settings that answers questions from the documents, the tables and the
 * tools it was given. Every turn of a conversation is one recorded run. These are the shapes that the box, the
 * service, the routes and the screens share. See docs/assistants.md.
 */

/** How much of a source a customer is shown: nothing, its title, or the title with the quoted passage. */
export const SOURCE_DETAILS = ['none', 'titles', 'quotes'] as const
export type SourceDetail = (typeof SOURCE_DETAILS)[number]

/** When a conversation goes to a person. The rules are decided in code, not left to the model. */
export interface AssistantHandover {
  /** Hand over when the customer asks for a person. */
  whenAsked: boolean
  /** Hand over after this many answers in a row that found nothing. 0 means never. */
  afterMisses: number
  /** Hand over when the question is about one of these topics, in plain words. */
  topics: string[]
  /** Who is asked: a role or a person, as the person review box takes it. Empty means whoever may answer reviews. */
  to: string
  /** What the customer is told when the conversation goes to a person. */
  message: string
}

export interface AssistantSettings {
  /** What the assistant is for and how it speaks. */
  instructions: string
  /** The model that answers. Empty means the default model of the workspace. */
  model: string
  /** The collections of documents (knowledge bases) it may search. */
  knowledge: string[]
  /** Also search the collections that belong to the customer of the conversation. */
  customerKnowledge: boolean
  /** The client's own tables it may look things up in. */
  tables: string[]
  /**
   * For a table, the column that holds the customer key of a row. In a turn that has a customer, the table tools see
   * and write only the rows of that customer, whatever the model asks for. A table that is not named here is held to
   * its column `customer`. `null` says that the table is shared by all customers and has no such column. A table with
   * no such column and no entry here is not read or written in a turn that has a customer.
   */
  tableCustomer: Record<string, string | null>
  /** Other tools it may call, by name. */
  tools: string[]
  /** Answer only from what was found. With nothing found it says `nothingFound`. */
  grounded: boolean
  /** What it says when nothing it may read covers the question. */
  nothingFound: string
  /** Whether a follow-up is rewritten into a full question before it is searched. */
  followUps: 'rewrite' | 'as-is'
  /** How many earlier turns the model sees. */
  history: number
  /** How many model steps one turn may take. */
  maxSteps: number
  /** What each audience is shown of the sources. Enforced where the answer leaves the server. */
  show: { customer: SourceDetail; admin: 'none' | 'full' }
  handover: AssistantHandover
  /** Whether the routes for other products may reach this assistant. */
  api: boolean
}

export const DEFAULT_ASSISTANT_SETTINGS: AssistantSettings = {
  instructions: '',
  model: '',
  knowledge: [],
  customerKnowledge: false,
  tables: [],
  tableCustomer: {},
  tools: [],
  grounded: true,
  nothingFound: 'I could not find this in what I am allowed to read.',
  followUps: 'rewrite',
  history: 6,
  maxSteps: 4,
  show: { customer: 'titles', admin: 'full' },
  handover: { whenAsked: true, afterMisses: 0, topics: [], to: '', message: 'I have passed this to a person. They will answer here.' },
  api: false,
}

export interface Assistant {
  name: string
  title: string
  settings: AssistantSettings
  /** The workflow that runs one turn. Its name is what a collection lists when it limits who may search it. */
  workflow: string
  revision: number
  createdAt: string
  updatedAt: string
}

/** One passage an answer may rest on, as the box found it. Only the admin view may carry all of it. */
export interface AssistantSource {
  /** The number the answer cites, from 1. */
  n: number
  /** The passage. */
  id: string
  /** The collection it is in. */
  base: string
  document: string
  title: string
  heading?: string
  page: number
  text: string
  /** How well it matched, between 0 and 1. */
  match: number
  /** Which searches found it. */
  by: string[]
  /** The `url` detail of the document, when it has one. */
  link?: string
}

/** One thing the box did in a turn, for the admin view. */
export interface AssistantStep {
  kind: 'rewrite' | 'search' | 'tool' | 'model' | 'check'
  name: string
  detail: string
  found?: number
}

/**
 * Why a turn went to a person. `asked`: the customer asked for one. `misses`: too many answers in a row found nothing.
 * `topic`: the question is about a topic on the list. `model` is kept for a rule that is not built: the box never gives it.
 */
export const HANDOVER_RULES = ['asked', 'misses', 'topic', 'model'] as const
export type HandoverRule = (typeof HANDOVER_RULES)[number]

/** What the assistant box gives back for one turn. */
export interface AssistantReply {
  /**
   * What the customer is told. With nothing found it is `nothingFound` of the settings. When the turn goes to a person it
   * is the handover message of the settings (what the model wrote is then in its step, which only the admin view shows).
   */
  answer: string
  /** False when nothing it may read covered the question. */
  found: boolean
  /** The full question that was searched (a follow-up rewritten, or the message as typed). */
  question: string
  sources: AssistantSource[]
  /** The `n` of the sources the answer rests on. Empty when the answer is not the model's own. */
  cites: number[]
  steps: AssistantStep[]
  /** null, never left out, when the turn stays with the assistant. The reason is for the client's own people. */
  handover: null | { rule: HandoverRule; reason: string }
  /**
   * What the person who takes over is given in the review: the full question, what the customer was told, and the
   * titles of the documents the search found. No passage, no step and no setting: a review is read by everybody who
   * may read reviews, and they are not all allowed the admin view of a turn. The box puts it in every reply, and it is
   * used only when `handover` is not null. A reply that was kept before this field was added has none. The person
   * writes the words for the customer into `answer`.
   */
  forPerson?: { question: string; answer: string; sources: string[] }
}

/** An earlier turn, as the model is shown it. */
export interface AssistantHistoryTurn {
  role: 'customer' | 'assistant' | 'person'
  text: string
}

/** What a run of an assistant's workflow starts with (the output of the chat trigger). */
export interface AssistantTurnInput {
  assistant: string
  /** The settings as they were when the turn was asked, so that a replay uses the same ones. */
  settings: AssistantSettings
  conversation: string
  message: string
  history: AssistantHistoryTurn[]
  /** How many answers in a row before this one found nothing. */
  misses: number
}

export type TurnRole = 'customer' | 'assistant' | 'person'
export type TurnStatus = 'pending' | 'done' | 'failed'

export interface TurnCost {
  usd: number
  tokensIn: number
  tokensOut: number
}

/** A stored turn, with everything. It never leaves the server as it is: see the two views below. */
export interface ConversationTurn {
  id: string
  conversation: string
  n: number
  role: TurnRole
  text: string
  status: TurnStatus
  at: string
  runId?: string
  reply?: AssistantReply
  cost?: TurnCost
  /** Who wrote it: the person who answered a handover, or who asked from the console. */
  by?: string
  /** On the turn of an assistant that went to a person: `open` while the person has not answered, then `closed`. */
  handover?: 'open' | 'closed'
  /** Why a turn failed, as the run says it. Only the admin view may carry it. */
  error?: string
}

export type ConversationStatus = 'open' | 'waiting-person' | 'closed'

export interface Conversation {
  id: string
  assistant: string
  customer?: string
  status: ConversationStatus
  turns: number
  startedBy: string
  createdAt: string
  updatedAt: string
}

/** A source as a customer may see it. Which fields are there depends on `show.customer`. */
export interface CustomerSourceView {
  n: number
  title: string
  link?: string
  heading?: string
  page?: number
  quote?: string
}

/** A turn as the customer sees it. Built from an allow list: nothing else of the turn is in it. */
export interface CustomerTurnView {
  id: string
  n: number
  role: TurnRole
  text: string
  at: string
  status: TurnStatus
  handedOver: boolean
  sources?: CustomerSourceView[]
}

/** A step as it leaves the server. `detail` can repeat the text of passages, so it is there only for an admin with `show.admin` `full`. */
export interface StepView {
  kind: AssistantStep['kind']
  name?: string
  detail?: string
  found?: number
}

/**
 * A turn as the client's own people see it. `text` is the text as it is stored, with its source marks. `sources` and the
 * `detail` of the steps are there only when `show.admin` is `full`.
 */
export interface AdminTurnView extends Omit<CustomerTurnView, 'sources'> {
  runId?: string
  found?: boolean
  question?: string
  steps?: StepView[]
  cost?: TurnCost
  handover?: AssistantReply['handover']
  /** Whether the person who was asked has answered yet. */
  handoverState?: 'open' | 'closed'
  cites?: number[]
  sources?: AssistantSource[]
  by?: string
  error?: string
}

export type Audience = 'customer' | 'admin'
