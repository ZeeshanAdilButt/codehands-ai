import type { ModelRequest } from '@ap/ports'
import { addClaimTable, defineBlueprint } from '@ap/blueprints'
import { addCompanions } from '../_companions.ts'
import { addFakeApi, addFakeDatabase } from '../_kit.ts'
import { addSentMail } from '../_sent-mail.ts'
import claimFacts from './components/claim-facts.ts'
import claimFile from './components/claim-file.ts'
import claimPage from './components/claim-page.ts'
import papersNeeded from './components/papers-needed.ts'
import policyFacts from './components/policy-facts.ts'

const WHEN = [
  /\d{1,2} (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{4}/,
  /\d{1,2}\/\d{1,2}\/\d{4}/,
  /\b(?:last|on) (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i,
  /\b(?:yesterday|last night)\b/i,
]
const HAPPENED = /\b(ran into|burst|fell|skidded|reversed into|tore|broke|hit)\b/
const DETAILS: Record<string, RegExp> = {
  plate: /registration number is ([A-Z]{2} \d{4} [A-Z])/,
  otherDriver: /other driver is ([^.\n]+)/,
  whereIsTheVehicle: /car is (at [^.\n]+)/,
  rooms: /\b(kitchen|hall|bathroom)\b/,
  stopped: /(water is turned off)/,
  phone: /\b(01632 960\d{3})\b/,
}

/**
 * Plays the models of this sample, so it runs without a key and costs nothing. It is a careless reader on purpose: it
 * never notices that somebody was hurt, so the cases show that the code does.
 */
export function claimModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  if (key === 'claim-kind.main') {
    const mail = req.prompt.slice(req.prompt.lastIndexOf('\nSubject:'))
    const [vehicle, home] = [/\b(car|van|motorbike)\b/i.test(mail), /\b(kitchen|hall|window|tiles|pipe)\b/i.test(mail)]
    if (!HAPPENED.test(mail)) return { label: 'no_claim', reason: 'nobody reports a loss' }
    if (vehicle === home) return { label: 'unclear', reason: 'it is both or neither' }
    return vehicle ? { label: 'motor', reason: 'a loss to a vehicle' } : { label: 'home', reason: 'a loss to a home' }
  }
  if (key !== 'claim-facts.main' && key !== 'claim-details.main') return { error: 'the demo model does not know this prompt' }
  const text = /<document>\n([\s\S]*)\n<\/document>/.exec(req.prompt)?.[1] ?? ''
  const found: Record<string, string | null> = {}
  if (key === 'claim-facts.main') {
    const body = text.slice(text.indexOf('\n\n'))
    Object.assign(found, {
      policyNumber: /\bKM-[MH]-\d{5}\b/.exec(text)?.[0] ?? null,
      lossDay: WHEN.map((w) => w.exec(body)?.[0]).find(Boolean) ?? null,
      place: /\b[A-Z][a-z]+ (?:Street|Lane|Road)\b/.exec(body)?.[0] ?? null,
      whatHappened: body.split(/(?<=[.!?])\s+|\n\n/).map((s) => s.trim()).find((s) => HAPPENED.test(s)) ?? null,
      reportedBy: /regards\n(.+)/.exec(body)?.[1]?.trim() ?? null,
      hurt: null,
    })
  } else {
    const wanted = JSON.parse(/Fields:\n(\[[\s\S]*?\n\])\n\n<document>/.exec(req.prompt)?.[1] ?? '[]') as { name: string }[]
    for (const { name } of wanted) found[name] = DETAILS[name]?.exec(text)?.[1] ?? null
  }
  return { fields: found, quotes: found, confidence: 0.9 }
}

const POLICIES = `
  create table policies (number text primary key, holder text not null, email text not null, kind text not null, starts date not null, ends date);
  insert into policies values
    ('KM-M-20417', 'Dora Whitlock', 'dora.whitlock@post.example', 'motor', '2026-01-01', '2026-12-31'),
    ('KM-M-20688', 'Joel Brandt', 'joel.brandt@post.example', 'motor', '2026-09-12', '2027-09-11'),
    ('KM-M-21190', 'Piet Marsden', 'piet.marsden@post.example', 'motor', '2026-03-01', '2027-02-28'),
    ('KM-H-30552', 'Noor Halvard', 'noor.halvard@post.example', 'home', '2025-06-01', null),
    ('KM-H-31007', 'Etta Lowe', 'etta.lowe@post.example', 'home', '2024-02-01', null),
    ('KM-H-31240', 'Imke Sorell', 'imke.sorell@post.example', 'home', '2026-04-01', null);
`

/** What the sample needs in a workspace. After a restart only the stand-ins are made again: the rest is saved, and may have been changed. */
async function setup(p: any, tenantId: string) {
  const wasHere = (await p.services.connections.list(tenantId)).some((c: { name: string }) => c.name === 'claims-system')
  if (!wasHere) {
    await addClaimTable(p, tenantId, 'claim-first-notice', 'claim_notices_seen')
    await addCompanions(p, tenantId, { from: import.meta.url, blueprint: 'claim-first-notice', names: ['claim-motor', 'claim-home'] })
    await p.services.ingress.defineSource(tenantId, { name: 'claim-notices', kind: 'email', workflow: 'claim-first-notice', settings: { mailbox: 'claims@keelmark.example' } })
  }
  const policies = await addFakeDatabase(p, tenantId, 'claims-policies', POLICIES)
  const mail = await addSentMail(p, tenantId, 'claims-mail', 'keelmark.example')
  const claims = await addFakeApi(p, tenantId, 'claims-system', 'CLM')
  return { policies, mail, claims }
}

export default defineBlueprint(import.meta.url, {
  components: [claimFacts, policyFacts, papersNeeded, claimPage, claimFile],
  fakeModel: claimModel,
  setup,
})
