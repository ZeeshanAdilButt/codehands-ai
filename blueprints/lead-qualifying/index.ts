import type { ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addFakeApi, addFakeDatabase } from '../_kit.ts'
import leadForm from './components/lead-form.ts'
import checkCrm from './components/check-crm.ts'
import scoreLead from './components/score-lead.ts'
import crmUpsertLead from './components/crm-upsert-lead.ts'
import notifySales from './components/notify-sales.ts'

const crm = `
  create table contacts (email text primary key, status text not null);
  create table accounts (domain text primary key, name text not null, owner text not null);
  insert into contacts values ('old@initech.io','customer');
  insert into accounts values ('globex.com','Globex','Priya'),('initech.io','Initech','Marco');
`

/**
 * Plays a model that scores leads by simple signals: budget, team size, a company name, buying words,
 * spam words, a free mailbox, a known account. A message that says "just looking" is first labelled hot by mistake
 * and labelled correctly once the box says the label does not match the score.
 */
export function leadModel(req: ModelRequest): unknown {
  if (req.meta?.promptKey !== 'score-lead.main') return { error: 'the demo model does not know this prompt' }
  const text = req.prompt
  const told = /, not (hot|warm|cold)/.test(text)
  const json = (label: string) => {
    const m = new RegExp(`${label}:\\s*(\\{[\\s\\S]*?\\n\\})`).exec(text)
    return m ? (JSON.parse(m[1]) as Record<string, any>) : {}
  }
  const lead = json('Lead')
  const known = json('CRM')
  const msg = String(lead.message ?? '').toLowerCase()
  const reasons: string[] = []
  let score = 10
  if ((lead.budget ?? 0) >= 5000) { score += 30; reasons.push(`budget of ${lead.budget} a month`) }
  else if ((lead.budget ?? 0) >= 1000) { score += 15; reasons.push(`some budget (${lead.budget})`) }
  if ((lead.teamSize ?? 0) >= 10) { score += 20; reasons.push(`team of ${lead.teamSize}`) }
  else if ((lead.teamSize ?? 0) >= 3) { score += 10; reasons.push(`small team of ${lead.teamSize}`) }
  if (lead.company) { score += 15; reasons.push('names a company') }
  if (/demo|quote|pricing|trial|proposal|timeline|this quarter/.test(msg)) { score += 20; reasons.push('asks for a demo, quote or pricing') }
  if (/seo|backlink|crypto|casino|guest post/.test(msg)) { score -= 35; reasons.push('looks like spam') }
  if (lead.freeMail) { score -= 15; reasons.push('free mailbox') }
  if (known.knownAccount) { score += 10; reasons.push(`known account owned by ${known.accountOwner}`) }
  score = Math.max(0, Math.min(100, score))
  let fit = score >= 70 ? 'hot' : score >= 40 ? 'warm' : 'cold'
  if (/just looking/.test(msg) && !told) fit = 'hot'
  const nextStep = fit === 'hot' ? 'call within one business day' : fit === 'warm' ? 'send the intro email and case study' : 'add to the monthly newsletter'
  return { score, fit, reasons: reasons.length ? reasons : ['no strong signals'], nextStep }
}

export default defineBlueprint(import.meta.url, {
  components: [leadForm, checkCrm, scoreLead, crmUpsertLead, notifySales],
  fakeModel: leadModel,
  async setup(p, tenantId) {
    const db = await addFakeDatabase(p, tenantId, 'crm', crm)
    const crmApi = await addFakeApi(p, tenantId, 'crm-api', 'LEAD')
    const chat = await addFakeApi(p, tenantId, 'chat', 'MSG')
    return { crm: db, crmApi, chat }
  },
})
