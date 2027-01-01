import { defineBlueprint } from '@ap/blueprints'
import { chatAnswer, chatModel, chatNothing, chatStart, type ChatScript } from '../_kit.ts'

/**
 * The help center chat of a made-up online shop. blueprint.yaml says what a workspace gets (the collection of help
 * articles and the assistant), tests/cases.yaml has one chat turn in each case, and this file plays the model.
 * Nothing here calls a real model.
 */

/** The collection this blueprint brings. A turn that may not search it is a turn of another assistant. */
const ARTICLES = 'help-articles'

/**
 * What the script knows: a question it recognises, the words of the passage that answers it, and what it says with
 * the number of that passage. When the passage is not among the sources, it says that nothing covers the question,
 * as a careful model would, and never answers from memory.
 */
const KNOWN: { ask: RegExp; passage: RegExp; say: (n: number) => string }[] = [
  { ask: /express delivery (take|arrive)|how (long|fast).*express/i, passage: /Express delivery arrives on the next working day/, say: (n) => `Express delivery arrives on the next working day [${n}].` },
  { ask: /how long.*(standard )?delivery take|when.*(parcel|order) arrive/i, passage: /Standard delivery takes 2 to 4 working days/, say: (n) => `Standard delivery takes 2 to 4 working days [${n}].` },
  { ask: /(how much|what).*express.*cost|cost.*express/i, passage: /Express delivery costs EUR 9\.90/, say: (n) => `Express delivery costs EUR 9.90 for every order [${n}].` },
  { ask: /send .*back/i, passage: /within 30 days of the day it arrived/, say: (n) => `You can send an item back within 30 days of the day it arrived. It must be unused and in its box [${n}].` },
  { ask: /money .*back|refund/i, passage: /within 5 working days after the item reached our warehouse/, say: (n) => `We pay the money back within 5 working days after the item reached our warehouse [${n}].` },
  { ask: /guarantee|warranty/i, passage: /guarantee of 24 months/, say: (n) => `Every grinder and brewer has a Fernhollow guarantee of 24 months from the day of delivery [${n}].` },
  { ask: /change my order|change .*address/i, passage: /until the order is packed/, say: (n) => `You can change the address or the items until the order is packed. Open Orders in your account and select Change [${n}].` },
  // "pasword" too: the search finds the article through a typing mistake, and so does the script
  { ask: /(forgot|reset) .*pas+word/i, passage: /select Forgot password on the sign in page/, say: (n) => `Select Forgot password on the sign in page. A link to set a new one arrives within a few minutes [${n}].` },
  { ask: /(pause|skip).*subscription/i, passage: /pause the subscription for up to 3 months/, say: (n) => `You can pause the subscription for up to 3 months under Subscription in your account, at least 3 days before the next delivery [${n}].` },
]

/** Questions the articles do not answer. The script says so, and the assistant box tells the customer the words for that. */
const NOT_COVERED = /gift cards?|on a saturday/i

/**
 * Plays the model for the turns of the help center chat. It reads the full question and the numbered sources that the
 * assistant box found, and answers from the source that fits, with its number. Every turn that is not of this
 * blueprint is declined, so the model of another blueprint, or the practice answer of the stand-in model, plays it.
 */
export const helpCenterScript: ChatScript = (turn) => {
  // a follow-up names no collection, so only the one follow-up of the cases is played: both the message and what came before have to fit
  if (turn.kind === 'rewrite') return /^and express\?$/i.test(turn.message) && /customer: How long does standard delivery take\?/.test(turn.history) ? 'How long does express delivery take?' : undefined
  if (!turn.collections.includes(ARTICLES)) return undefined
  if (/talk to a person|speak to (a|an) (person|agent)/i.test(turn.message)) return chatAnswer('I will ask the support team to help you.', { askedForPerson: true })
  if (NOT_COVERED.test(turn.question)) return chatNothing()
  const known = KNOWN.find((k) => k.ask.test(turn.question))
  if (!known) return undefined
  const source = turn.sources.find((s) => known.passage.test(s.text))
  return source ? chatAnswer(known.say(source.n)) : chatNothing()
}

export default defineBlueprint(import.meta.url, {
  fakeModel: chatModel(helpCenterScript),
  // a case is one message to the assistant "help-chat"
  start: chatStart('help-chat'),
})
