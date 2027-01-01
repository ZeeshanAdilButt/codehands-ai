import type { ModelRequest } from '@ap/ports'
import { parseClientTables } from '@ap/core'
import { defineBlueprint } from '@ap/blueprints'
import { addCompanions } from '../_companions.ts'
import { addFakeApi } from '../_kit.ts'
import { addSentMail } from '../_sent-mail.ts'
import addressQuestion from './components/address-question.ts'
import checkReferral from './components/check-referral.ts'
import questionSafe from './components/question-safe.ts'
import referralEntry from './components/referral-entry.ts'

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const DAY = '\\d{1,2} [A-Z][a-z]+ \\d{4}'
const iso = (day: string) => {
  const [d, m, y] = day.split(' ')
  return `${y}-${String(MONTHS.indexOf(m!.toLowerCase()) + 1).padStart(2, '0')}-${d!.padStart(2, '0')}`
}

/** What a model makes of the two scans. It reads the typed lines of the first and misses the note in the margin. */
const SCANS: Record<string, string> = {
  'fr-2218-scan-with-note.pdf': 'Fennick Road Surgery\n12 Fennick Road, Oldmere\n\nOur reference: FR-2218\n23 September 2026\n\nRe: Anselm Reed\n\nDear colleagues,\n\nMr Reed has had pain in the neck since August.\n\nWe ask for an appointment in your back clinic.\n\nKind regards\nDr Hanna Pellow',
  'faint-fax.pdf': '[unreadable]',
}

/** Plays the models of this sample, so it runs without a key and costs nothing. It copies what the letters in `fixtures/` say. */
export function referralModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  const scan = key === 'read-file.scan' ? SCANS[req.files?.[0]?.filename ?? ''] : undefined
  if (scan) return { page_1: scan }
  if (key !== 'referral-letter.main') return { error: 'the demo model does not know this prompt' }
  const text = /<document>\n([\s\S]*)\n<\/document>/.exec(req.prompt)?.[1] ?? ''
  const all = (re: RegExp) => [...text.matchAll(re)].map((m) => m[1]!)
  const practice = text.split('\n')[0]!.trim()
  const question = /We ask for [^.]+\./.exec(text)?.[0] ?? null
  const patients = all(/^Re: ([^,\n]+)/gm)
  const born = all(new RegExp(`date of birth (${DAY})`, 'g'))
  // one word is all it copies; that the sentence says "not urgent" is for the code to keep
  const soon = all(/\b(urgent|routine|soon)\b/g)
  const reference = /Our reference: (\S+)/.exec(text)?.[1] ?? null
  const date = new RegExp(`^(${DAY})`, 'm').exec(text)?.[1]
  return {
    fields: { patientName: patients, birthDate: born.map(iso), practice, question, howSoon: soon, reference, letterDate: date ? iso(date) : null },
    quotes: { patientName: patients, birthDate: born, practice, question, howSoon: soon, reference, letterDate: date ?? null },
    confidence: 0.9,
  }
}

const PRACTICES = [
  { name: 'Fennick Road Surgery', email: 'office@fennick-road.example' },
  { name: 'Oldmere Family Practice', email: 'post@oldmere-family.example' },
  { name: 'Marrable and Partners', email: 'desk@marrable.example' },
]

/** What the sample needs in a workspace. After a restart only the stand-ins are made again: the rest is saved, and may have been changed. */
async function setup(p: any, tenantId: string) {
  const wasHere = (await p.services.connections.list(tenantId)).some((c: { name: string }) => c.name === 'referral-list')
  if (!wasHere) {
    const folder = 'blueprint:referral-letters'
    const tables = parseClientTables('tables: { referring_practices: { columns: { name: text, email: text }, key: [name], required: [email] } }')
    const plan = await p.services.clientTables.plan(tenantId, folder, tables)
    if (plan.statements.length) await p.services.clientTables.apply(tenantId, folder, tables, { hash: plan.hash, by: folder })
    for (const env of ['live', 'staging'] as const) for (const row of PRACTICES) await p.services.clientTables.rows(tenantId, env).insert('referring_practices', row)
    await p.services.policy.set(tenantId, 'referral-letters', {
      id: 'referral-decided-by-a-person', component: 'actions/http-request', when: { path: 'params.decided_by', equals: 'a person' }, then: 'review', message: 'Nothing goes on the referral list that a person did not decide',
    })
    await addCompanions(p, tenantId, { from: import.meta.url, blueprint: 'referral-letters', names: ['referral-mail'] })
    await p.services.ingress.defineSource(tenantId, { name: 'referral-answers', kind: 'email', workflow: 'referral-mail', settings: { mailbox: 'referrals@tallow-bridge.example' } })
  }
  const mail = await addSentMail(p, tenantId, 'referral-mail', 'tallow-bridge.example')
  const list = await addFakeApi(p, tenantId, 'referral-list', 'REF')
  return { mail, list }
}

export default defineBlueprint(import.meta.url, {
  components: [checkReferral, addressQuestion, questionSafe, referralEntry],
  fakeModel: referralModel,
  setup,
})
