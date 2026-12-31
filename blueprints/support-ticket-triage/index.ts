import type { ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addFakeApi, addFakeDatabase } from '../_kit.ts'
import triageTicket from './components/triage-ticket.ts'
import findAnswers from './components/find-answers.ts'
import draftReply from './components/draft-reply.ts'
import helpdeskReply from './components/helpdesk-reply.ts'

/** The articles as a table, for workflows that were deployed before the articles became documents (knowledge/help-center). */
const oldKnowledge = `
  create table kb_articles (id text primary key, category text not null, title text not null, body text not null, published boolean not null default true);
  insert into kb_articles values
    ('KB-101','billing','Charged twice for one order','A second charge is usually a pending authorisation that disappears within 3 business days. If it is still there after 3 days, reply with your order number and we refund the duplicate charge.',true),
    ('KB-102','billing','How to get a refund','Refunds go back to the original payment method within 5 business days. Reply with your order number to start one.',true),
    ('KB-201','account','Reset your password','Use the Forgot password link on the sign in page. The reset email arrives within a few minutes; check the spam folder if it does not.',true),
    ('KB-301','technical','Export fails with a timeout','Large exports time out. Filter by date range and export in pieces of 10,000 rows, or ask us to run the export for you.',true),
    ('KB-401','shipping','Where is my order','Tracking links are emailed when the parcel ships. Orders ship within 2 business days. Use the tracking link for the latest delivery status.',true),
    ('KB-501','other','Warranty terms','Hardware has a 2 year warranty. Software licences are not covered by the warranty but by the support plan.',true),
    ('KB-900','technical','Old export tool (retired)','This article is no longer published.',false);
`

/**
 * Plays a model for the support blueprint. Sorts by keywords. Drafts a reply from the first article it was given.
 * On a warranty question it first cites an article that was not provided, and cites correctly once told.
 */
export function supportModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  const text = req.prompt
  if (key === 'triage-ticket.main') {
    const subject = /Subject:(.*)\n/.exec(text)?.[1]?.trim() ?? ''
    const body = (text.split('Message:\n')[1] ?? '').split('\n\nReturn category')[0]
    const t = `${subject}\n${body}`.toLowerCase()
    const category = /charge|invoice|refund|payment|billed/.test(t) ? 'billing'
      : /password|log in|login|sign in|account/.test(t) ? 'account'
      : /export|error|crash|bug|not working|api|timeout|site is down|down/.test(t) ? 'technical'
      : /delivery|shipment|tracking|order status|parcel/.test(t) ? 'shipping' : 'other'
    const priority = /urgent|outage|losing|production|site is down|cannot work/.test(t) ? 'urgent' : /asap|soon|again/.test(t) ? 'high' : 'normal'
    const sentiment = /unacceptable|furious|terrible|worst|!!/.test(t) ? 'angry' : /thank|great|love/.test(t) ? 'happy' : 'neutral'
    return { category, priority, sentiment, summary: subject }
  }
  if (key === 'draft-reply.main') {
    const told = /not among the articles/.test(text)
    const head = text.split('\n\nYour earlier answer was rejected')[0]
    const section = head.split('Help articles:\n')[1] ?? ''
    const ids = [...section.matchAll(/"id":\s*"([\w.#-]+)"/g)].map((m) => m[1])
    const firstBody = /"text":\s*"([^"]*)"/.exec(section)?.[1]
    const warranty = /warranty/i.test(head.split('Help articles:')[0])
    if (warranty && !told) return { reply: 'Your hardware is covered for 3 years. Reply to claim.', usedArticles: ['KB-999'], confidence: 0.9 }
    if (!ids.length) return { reply: 'Thanks for your message. A member of our team will follow up with you shortly.', usedArticles: [], confidence: 0.3 }
    return { reply: `Thanks for getting in touch. ${firstBody}`, usedArticles: [ids[0]], confidence: 0.85 }
  }
  return { error: 'the demo model does not know this prompt' }
}

export default defineBlueprint(import.meta.url, {
  components: [triageTicket, findAnswers, draftReply, helpdeskReply],
  fakeModel: supportModel,
  oldSystems: ['knowledge'],
  async setup(p, tenantId) {
    const old = (await p.services.connections.list(tenantId)).some((c: { name: string }) => c.name === 'knowledge')
    if (old) await addFakeDatabase(p, tenantId, 'knowledge', oldKnowledge)
    const helpdesk = await addFakeApi(p, tenantId, 'helpdesk', 'SUG')
    return { helpdesk }
  },
})
