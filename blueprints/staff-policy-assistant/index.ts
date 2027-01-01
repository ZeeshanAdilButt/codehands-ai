import { defineBlueprint } from '@ap/blueprints'
import { chatAnswer, chatModel, chatNothing, chatStart, type ChatScript } from '../_kit.ts'

/**
 * Staff ask about internal policies in a chat. blueprint.yaml holds the collection and the assistant,
 * tests/cases.yaml has the chat turns, and this file plays the model. Nothing calls a real model.
 */

/** What the script knows to answer: the question, the words that mark the passage it rests on, and what it says. */
const ANSWERS: { asked: RegExp; passage: RegExp; say: string }[] = [
  { asked: /notice|before .*leave|book.*leave/i, passage: /at least 10 working days/, say: 'Ask at least 10 working days ahead, or 3 for a single day (LV-1).' },
  { asked: /"WT-3"/i, passage: /evening meal up to 35 dollars/, say: 'WT-3 covers lunch up to 18 dollars and the evening meal up to 35 dollars.' },
  { asked: /evening meal/i, passage: /evening meal up to 35 dollars/, say: 'The evening meal is covered up to 35 dollars (WT-3).' },
  { asked: /lunch/i, passage: /Lunch on a work trip is covered up to 18 dollars/, say: 'Lunch is covered up to 18 dollars (WT-3).' },
  { asked: /hotel/i, passage: /120 dollars a night/, say: 'The hotel limit is 120 dollars a night, and 160 in the capital (WT-2).' },
]

export const policyDeskScript: ChatScript = (turn) => {
  // a follow-up has no collection to tell it apart: only the one of the case here is answered
  if (turn.kind === 'rewrite') return /^and for lunch\?$/i.test(turn.message) && /evening meal on a work trip/i.test(turn.history) ? 'How much can I spend on lunch on a work trip?' : undefined
  if (!turn.collections.includes('staff-policies')) return undefined
  if (/speak to (a|the) (person|manager)/i.test(turn.message)) return chatAnswer('I will ask the office manager.', { askedForPerson: true })
  if (/complaint/i.test(turn.message)) return chatAnswer('A complaint is for the office manager.', { topic: 'complaint' })
  if (/gym|dog\b/i.test(turn.question)) return chatNothing()
  const known = ANSWERS.find((a) => a.asked.test(turn.question))
  if (!known) return undefined
  const source = turn.sources.find((s) => known.passage.test(s.text))
  return source ? chatAnswer(`${known.say} [${source.n}]`) : chatNothing()
}

export default defineBlueprint(import.meta.url, {
  fakeModel: chatModel(policyDeskScript),
  // a case is one question to the assistant "policy-desk"
  start: chatStart('policy-desk'),
})
