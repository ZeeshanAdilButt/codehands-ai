import type { ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addClaimTable } from '../_kit.ts'
import { addNordline, restoreNordline } from '../_nordline.ts'
import checkClaim from './components/check-claim.ts'
import createCreditNote from './components/create-credit-note.ts'
import fillLetter from './components/fill-letter.ts'
import readComplaint from './components/read-complaint.ts'

/** Plays the model of this sample, so it runs without a key and costs nothing. It copies what an email says, no more. */
export function complaintModel(req: ModelRequest): unknown {
  if (req.meta?.promptKey !== 'read-complaint.main') return { error: 'the demo model does not know this prompt' }
  const email = /<email>\n([\s\S]*)\n<\/email>/.exec(req.prompt)?.[1] ?? ''
  const mail = `${/\nSubject: (.*)/.exec(req.prompt)?.[1] ?? ''}\n${email}`
  const units = '(?:boxes|box|pieces|m|metres)'
  return {
    orderNumber: (/order\s+([A-Z]{2}-\d{4})\b/i.exec(mail) ?? /\b([A-Z]{2}-\d{4})\b/.exec(mail))?.[1],
    // "something is missing" is what is wrong, but "missing" alone in a reply is not
    problem: /instead|wrong (goods|bolts|item)/i.test(mail) ? 'wrong_item' : /damaged|broken|rusty/i.test(mail) ? 'damaged' : /missing|did not (come|arrive)/i.test(mail) ? 'missing' : undefined,
    code: /\b[A-Z]{2,}(?:-[A-Z0-9]+){2,}\b/.exec(mail)?.[0],
    // the number that is missing or damaged, before any other number of goods
    qty: (new RegExp(`(\\d[\\d.,]*)\\s*${units}[^.\\n]{0,30}(?:missing|damaged|rusty)`, 'i').exec(mail) ?? new RegExp(`(\\d[\\d.,]*)\\s*${units}\\b`, 'i').exec(mail))?.[1],
  }
}

/** What the sample needs in a workspace. Safe to run again: it adds what is missing and keeps the rest. */
async function setup(p: any, tenantId: string, o: { dataDir?: string } = {}) {
  const nordline = await addNordline(p, tenantId, o)
  await addClaimTable(p, tenantId, 'wrong-delivery', 'nordline_credits_done')
  await p.services.policy.set(tenantId, 'wrong-delivery', {
    id: 'nordline-every-credit', component: 'actions/create-credit-note', when: { path: 'credit.amount', gt: 0 }, then: 'review', message: 'No credit without the approval of a person',
  })
  await p.services.ingress.defineSource(tenantId, { name: 'nordline-complaints', kind: 'email', workflow: 'wrong-delivery', settings: { mailbox: 'service@nordline.example' } })
  return nordline
}

export default defineBlueprint(import.meta.url, {
  components: [readComplaint, fillLetter, checkClaim, createCreditNote],
  fakeModel: complaintModel,
  setup,
  setupAgain: true,
  restore: restoreNordline,
})
