import { parseWorkflow, type WorkflowIR } from '@ap/core'
import type { AssistantSettings } from '@ap/ports'

/** The component a workflow has to start with to be the workflow of an assistant. */
export const CHAT_TRIGGER = 'triggers/chat'
/** The box whose output is the reply of a turn. */
export const ASSISTANT_BOX = 'agents/assistant'

/** The name of the workflow an assistant gets when it names no other. A collection lists this name to say who may search it. */
export const ownWorkflow = (name: string): string => `assistant-${name}`

/**
 * The workflow of one assistant: a message starts it, the assistant box answers, and when the box says that a person
 * should take over, a person is asked, with `forPerson` of the reply as the data of the review. The settings travel
 * with every message, so only two things are fixed here:
 * who is asked (`handover.to`), and the model the box falls back to when the settings name none (the stand-in, which
 * a deployment answers with what the workspace runs with).
 */
export function assistantWorkflow(name: string, settings: Pick<AssistantSettings, 'handover'>): WorkflowIR {
  return parseWorkflow({
    workflow: ownWorkflow(name),
    description: `One turn of a conversation with the assistant "${name}".`,
    nodes: {
      message: { use: CHAT_TRIGGER, label: 'A message arrives' },
      answer: {
        use: ASSISTANT_BOX,
        label: 'Answer from what it may read',
        in: { message: '$.trigger.message', history: '$.trigger.history', settings: '$.trigger.settings', misses: '$.trigger.misses' },
      },
      handover: { use: 'decisions/rules', label: 'Does a person take over?', config: { rules: ['data.handover exists'] }, in: { data: '$.nodes.answer' } },
      person: {
        use: 'reviews/person',
        label: 'A person answers',
        config: {
          who: settings.handover.to.trim() || 'a person',
          question: 'This conversation was passed to a person. Write what the customer should be told in the field "answer", or as your comment, and approve.',
        },
        // not the whole reply: the review is read by everybody who may read reviews, so it holds the question, what the
        // customer was told and the titles of the documents that were found, and no passage, step or setting
        in: { data: '$.nodes.answer.forPerson', why: '$.nodes.answer.handover.reason' },
      },
    },
    edges: ['message -> answer', 'answer -> handover', 'handover.yes -> person'],
  })
}

/** Why a workflow cannot be the workflow of an assistant, or nothing when it can: it has to start with the chat trigger. */
export function notAChatWorkflow(ir: WorkflowIR): string | undefined {
  const entered = new Set(ir.edges.map((e) => e.to))
  const starts = Object.entries(ir.nodes).filter(([id]) => !entered.has(id))
  if (!starts.some(([, n]) => n.use === CHAT_TRIGGER)) return `the workflow "${ir.workflow}" does not start with the chat trigger (${CHAT_TRIGGER})`
  return undefined
}
