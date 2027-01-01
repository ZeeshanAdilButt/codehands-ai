import type { AdminTurnView, AssistantSettings, AssistantSource, AssistantStep, Audience, Conversation, ConversationTurn, CustomerSourceView, CustomerTurnView, StepView } from '@ap/ports'

/**
 * What leaves the server of a turn. Each view is put together field by field from an allow list: a field that is
 * added to a stored turn later is in no view until somebody writes it down here. Nothing starts from the whole
 * turn with fields taken away. See docs/assistants.md.
 */

/** A source mark such as `[1]` or `[1, 2]`, with the space before it. */
const MARK = /[ \t]*\[\d+(?:\s*,\s*\d+)*\]/g

/** The text without its source marks, for a customer who is shown no sources. */
export const withoutMarks = (text: string): string => text.replace(MARK, '').trim()

/**
 * One step of a turn for an audience. A customer learns only which kind of step it was. The detail of a step can
 * repeat passages, rows of a table or the model's own words, so it is for an admin with `show.admin` `full` only.
 * The events of a streamed answer use this too.
 */
export function stepFor(settings: AssistantSettings, audience: Audience, step: AssistantStep): StepView {
  if (audience !== 'admin') return { kind: step.kind }
  return {
    kind: step.kind,
    name: step.name,
    ...(settings.show?.admin === 'full' ? { detail: step.detail } : {}),
    ...(step.found === undefined ? {} : { found: step.found }),
  }
}

function customerSource(detail: 'titles' | 'quotes', s: AssistantSource): CustomerSourceView {
  const view: CustomerSourceView = { n: s.n, title: s.title, ...(s.link ? { link: s.link } : {}) }
  if (detail === 'quotes') {
    if (s.heading) view.heading = s.heading
    view.page = s.page
    view.quote = s.text
  }
  return view
}

const adminSource = (s: AssistantSource): AssistantSource => ({
  n: s.n, id: s.id, base: s.base, document: s.document, title: s.title, ...(s.heading ? { heading: s.heading } : {}), page: s.page, text: s.text, match: s.match, by: [...(s.by ?? [])], ...(s.link ? { link: s.link } : {}),
})

function customerView(settings: AssistantSettings, turn: ConversationTurn): CustomerTurnView {
  // anything but the two known words shows no sources
  const detail = settings.show?.customer === 'titles' || settings.show?.customer === 'quotes' ? settings.show.customer : 'none'
  const own = turn.role === 'assistant'
  const view: CustomerTurnView = {
    id: turn.id,
    n: turn.n,
    role: turn.role,
    text: own && detail === 'none' ? withoutMarks(turn.text) : turn.text,
    at: turn.at,
    status: turn.status,
    handedOver: own && !!turn.reply?.handover,
  }
  if (own && detail !== 'none' && turn.status === 'done') {
    // only what the answer rests on: the other passages the search found are not the customer's to read
    const cites = new Set(turn.reply?.cites ?? [])
    view.sources = (turn.reply?.sources ?? []).filter((s) => cites.has(s.n)).map((s) => customerSource(detail, s))
  }
  return view
}

function adminView(settings: AssistantSettings, turn: ConversationTurn): AdminTurnView {
  const reply = turn.role === 'assistant' ? turn.reply : undefined
  const view: AdminTurnView = { id: turn.id, n: turn.n, role: turn.role, text: turn.text, at: turn.at, status: turn.status, handedOver: !!reply?.handover }
  if (turn.runId) view.runId = turn.runId
  if (turn.by) view.by = turn.by
  if (turn.cost) view.cost = { usd: turn.cost.usd, tokensIn: turn.cost.tokensIn, tokensOut: turn.cost.tokensOut }
  if (turn.error) view.error = turn.error
  if (turn.handover) view.handoverState = turn.handover
  if (reply) {
    view.found = reply.found
    view.question = reply.question
    view.steps = (reply.steps ?? []).map((s) => stepFor(settings, 'admin', s))
    view.handover = reply.handover ? { rule: reply.handover.rule, reason: reply.handover.reason } : null
    view.cites = [...(reply.cites ?? [])]
    if (settings.show?.admin === 'full') view.sources = (reply.sources ?? []).map(adminSource)
  }
  return view
}

/**
 * A conversation as one audience may see it. A customer learns that it is theirs to write in and whether a person
 * was asked, not who started it or under which customer key it is kept.
 */
export function conversationFor(audience: Audience, c: Conversation): Conversation | Pick<Conversation, 'id' | 'assistant' | 'status' | 'turns' | 'updatedAt'> {
  if (audience !== 'admin') return { id: c.id, assistant: c.assistant, status: c.status, turns: c.turns, updatedAt: c.updatedAt }
  return { id: c.id, assistant: c.assistant, ...(c.customer ? { customer: c.customer } : {}), status: c.status, turns: c.turns, startedBy: c.startedBy, createdAt: c.createdAt, updatedAt: c.updatedAt }
}

/** A stored turn as one audience may see it. Every route that gives out a turn calls this. */
export function viewFor(settings: AssistantSettings, audience: 'customer', turn: ConversationTurn): CustomerTurnView
export function viewFor(settings: AssistantSettings, audience: 'admin', turn: ConversationTurn): AdminTurnView
export function viewFor(settings: AssistantSettings, audience: Audience, turn: ConversationTurn): CustomerTurnView | AdminTurnView
export function viewFor(settings: AssistantSettings, audience: Audience, turn: ConversationTurn): CustomerTurnView | AdminTurnView {
  // an audience nobody knows gets the smaller view
  return audience === 'admin' ? adminView(settings, turn) : customerView(settings, turn)
}
