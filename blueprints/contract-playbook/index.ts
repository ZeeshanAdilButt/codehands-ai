import type { ModelRequest } from '@ap/ports'
import { addClaimTable, defineBlueprint } from '@ap/blueprints'
import { addFakeApi } from '../_kit.ts'
import compareClause from './components/compare-clause.ts'
import contractFindings from './components/contract-findings.ts'
import type { Attached } from './components/schemas.ts'
import splitClauses from './components/split-clauses.ts'

interface Look {
  topic: string
  /** The words of the clause that are about it. */
  words: RegExp
  rate: (found: RegExpExecArray, attached: Attached[]) => { rating: string; reason: string; quote?: string }
}
const fine = (reason: string): Look['rate'] => () => ({ rating: 'standard', reason })
const bad = (reason: string): Look['rate'] => () => ({ rating: 'not accepted', reason })
const inAttached = (attached: Attached[], words: RegExp) => attached.map((a) => words.exec(a.text)?.[0]).find(Boolean)

/** What the stand-in looks for. It knows the sentences of the made-up contracts in `fixtures/` and no others. */
const LOOKS: Look[] = [
  { topic: 'Instructions', words: /The Provider handles Personal Data only on the written instructions of the Customer/, rate: fine('Only on written instructions, as the rule asks.') },
  { topic: 'Confidentiality', words: /Everyone who works with Personal Data is bound to confidentiality in writing/, rate: fine('Everyone is bound in writing.') },
  { topic: 'Security', words: /The Provider keeps the security measures listed in Annex A for all systems/, rate: (_f, attached) => {
    const left = inAttached(attached, /(?:Clause|Section) 3\.1 does not\s+apply to the test systems/)
    return left ? { rating: 'not accepted', reason: 'An annex leaves out the test systems, and the rule wants all systems.', quote: left } : { rating: 'standard', reason: 'The measures are in an annex and count for all systems.' }
  } },
  { topic: 'Breach notice', words: /tells the Customer about a breach of Personal Data within (\d+) hours/, rate: (f) => (Number(f[1]) <= 24 ? { rating: 'standard', reason: `${f[1]} hours are within the rule.` } : Number(f[1]) <= 48 ? { rating: 'accepted fallback', reason: `${f[1]} hours are the fallback.` } : { rating: 'not accepted', reason: `${f[1]} hours are too long.` }) },
  { topic: 'Subprocessors', words: /uses a new subprocessor only after the prior written consent of the Customer/, rate: fine('Consent comes first.') },
  { topic: 'Subprocessors', words: /keeps a list of its subprocessors/, rate: fine('A list is more than the rule asks for.') },
  { topic: 'Subprocessors', words: /may add a new subprocessor without telling the Customer/, rate: bad('The rule asks for consent, and here we would not even be told.') },
  { topic: 'Subprocessors', words: /binds each subprocessor\s+to the same duties/, rate: fine('The same duties, as the rule asks.') },
  { topic: 'Requests from people', words: /helps the Customer to answer requests from people about their Personal Data\s+within 5 working days/, rate: fine('Help within 5 working days.') },
  { topic: 'Audit', words: /The Customer may audit the Provider once a year and after every breach/, rate: fine('Once a year and after every breach.') },
  { topic: 'Deletion and return', words: /returns or deletes all Personal Data within 30 days and confirms it\s+in writing/, rate: fine('Within 30 days, and confirmed in writing.') },
  { topic: 'Liability', words: /The liability of each party under this agreement is limited to 100% of the Fees/, rate: (_f, attached) => {
    const month = inAttached(attached, /"Fees" means the fees paid for the last full month/)
    return month ? { rating: 'not accepted', reason: 'The limit looks like the rule, but "Fees" are only those of one month.', quote: month } : { rating: 'standard', reason: 'The limit is the fees of twelve months.' }
  } },
  { topic: 'Payment', words: /pays each invoice within 30 days after it arrives/, rate: bad('30 days fit the rule of 2026 but not the one of 2024, which is stricter.') },
]

/** Plays the model of this sample, so it runs without a key and costs nothing. It says nothing about how well a real model compares. */
export function playbookModel(req: ModelRequest): unknown {
  if (req.meta?.promptKey !== 'compare-clause.main') return { error: 'the demo model does not know this prompt' }
  const between = (tag: string) => new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(req.prompt)?.[1] ?? ''
  const clause = between('clause')
  const attached = JSON.parse(between('attached') || '[]') as Attached[]
  const rules = JSON.parse(between('rules') || '[]') as { id: string; topic: string }[]
  const findings = LOOKS.flatMap((l) => {
    const found = l.words.exec(clause)
    const ids = rules.filter((r) => r.topic === l.topic).map((r) => r.id)
    if (!found || !ids.length) return []
    return [{ rules: ids, quote: found[0], ...l.rate(found, attached) }]
  })
  return { findings: findings.length ? findings : [{ rating: 'not covered', rules: [], quote: clause.split('\n')[0], reason: 'No rule is about this.' }] }
}

export default defineBlueprint(import.meta.url, {
  components: [splitClauses, compareClause, contractFindings],
  fakeModel: playbookModel,
  async setup(p, tenantId) {
    const contracts = await addFakeApi(p, tenantId, 'contracts', 'REV')
    await addClaimTable(p, tenantId, 'contract-playbook', 'contract_reviews_done')
    await p.services.policy.set(tenantId, 'contract-playbook', {
      id: 'every-contract-review', component: 'actions/http-request', when: { path: 'body.kind', equals: 'contract-review' }, then: 'review', message: 'No review of a contract is filed without a lawyer',
    })
    return { contracts }
  },
})
