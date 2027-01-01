import { defineBlueprint } from '@ap/blueprints'
import { chatAnswer, chatModel, chatNothing, chatStart, type ChatScript } from '../../../blueprints/_kit.ts'

/**
 * The smallest blueprint with a chat assistant, for tests and to copy from. blueprint.yaml says what is set up (two
 * collections of documents and the assistant), tests/cases.yaml has one chat turn in each case, and this file plays
 * the model. Nothing calls a real model.
 */

/**
 * Plays the model for the turns of the shop desk. It reads the question and the numbered sources that the assistant
 * box found, and answers from the source that fits, with its number. Every other turn is declined, so that the model
 * of another blueprint, or the practice answer of the stand-in model, plays it.
 */
export const shopDeskScript: ChatScript = (turn) => {
  // a follow-up is made into a full question. Only the one this sample knows.
  if (turn.kind === 'rewrite') return /saturday/i.test(turn.message) && /shop open/i.test(turn.history) ? 'When is the shop open on Saturday?' : undefined
  // not a turn of this blueprint's assistant
  if (!turn.collections.includes('shop-help')) return undefined
  const source = (words: RegExp) => turn.sources.find((s) => words.test(s.text))
  if (/talk to a person/i.test(turn.message)) return chatAnswer('I will ask a colleague to help you.', { askedForPerson: true })
  if (/boats?\b/i.test(turn.question)) return chatNothing()
  if (/send .*back/i.test(turn.question)) {
    // what was agreed with the customer of this conversation comes before the general page
    const agreed = source(/as agreed in writing/)
    if (agreed) return chatAnswer(`You have 60 days, as agreed with you [${agreed.n}].`)
    const page = source(/within 30 days/)
    return page ? chatAnswer(`You can send it back within 30 days [${page.n}].`) : chatNothing()
  }
  if (/shop open/i.test(turn.question)) {
    const page = source(/open from 9 to 17/)
    if (!page) return chatNothing()
    return chatAnswer(/saturday/i.test(turn.question) ? `On Saturday the shop is open from 10 to 14 [${page.n}].` : `The shop is open from 9 to 17 on weekdays [${page.n}].`)
  }
  return undefined
}

export default defineBlueprint(import.meta.url, {
  fakeModel: chatModel(shopDeskScript),
  // a case is one message to the assistant "shop-desk"
  start: chatStart('shop-desk'),
})
