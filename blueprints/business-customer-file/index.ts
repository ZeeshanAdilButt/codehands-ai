import type { Http, HttpRequest, HttpResponse, ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addFakeApi } from '../_kit.ts'
import companyFile from './components/company-file.ts'
import lineUp from './components/line-up.ts'
import openPoints from './components/open-points.ts'

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const KINDS: [RegExp, string][] = [
  [/^Application for a business account$/m, 'application'], [/^Extract from the company register$/m, 'register extract'], [/^List of shareholders$/m, 'shareholder list'],
  [/^Electricity bill$/m, 'proof of address'], [/^Resolution of the shareholders$/m, 'resolution'], [/^Trust deed$/m, 'trust deed'], [/^Cover letter$/m, 'other'],
]

const KINDS_OF_HOLDER: [RegExp, string][] = [[/trust/i, 'trust'], [/company|entity|legal person/i, 'company'], [/person|individual/i, 'person']]

/** The scan in `fixtures/`, as a model copies it: one 8 of the company number became a 3. */
const MISREAD = `Business accounts desk
Application for a business account
Company name            Quillmere Trading Ltd
Company number          40713862
Registered address      14 Quay Street, Tarnwick
Directors               Petra Lundh
Who owns or controls it   Mara Ostrel, Jonas Verrin
Date                    7 December 2026`

/** Plays the model of this sample, so it runs without a key and costs nothing. It reads the papers in `fixtures/`. */
export function customerDocumentModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  if (key === 'read-file.scan' && /^application-scan/.test(req.files?.[0]?.filename ?? '')) return { page_1: MISREAD }
  if (key !== 'customer-document.main') return { error: 'the demo model does not know this prompt' }
  const doc = /<document>\n([\s\S]*?)\n<\/document>/.exec(req.prompt)?.[1] ?? ''
  const fields: Record<string, unknown> = {}
  const quotes: Record<string, unknown> = {}
  const take = (name: string, value: unknown, quote: unknown) => { fields[name] = value; quotes[name] = quote }
  const line = (label: string) => new RegExp(`^ *(?:${label}) {2,}(.+)$`, 'm').exec(doc)?.[1]?.trim()
  const one = (name: string, label: string) => { const v = line(label); if (v) take(name, v, v) }
  const several = (name: string, label: string) => { const v = line(label)?.split(', '); if (v) take(name, v, v) }

  const kind = KINDS.find(([r]) => r.test(doc))
  if (kind) take('kind', kind[1], kind[0].exec(doc)![0])
  one('company', 'Company name|Customer|Trust')
  one('number', 'Company number')
  one('address', 'Registered address|Supply address')
  several('directors', 'Directors')
  several('declared', 'Who owns or controls it')
  several('trustees', 'Trustee')
  const date = /^(\d+) (\w+) (\d{4})$/.exec(line('Date') ?? '')
  if (date) take('issued', `${date[3]}-${String(MONTHS.indexOf(date[2]!.toLowerCase()) + 1).padStart(2, '0')}-${date[1]!.padStart(2, '0')}`, date[0])
  // a list can have a column that says what each shareholder is. Where it has none, nothing is said about it
  const rows = [...doc.matchAll(/^ *(\S.*?) {2,}(?:(\S.*?) {2,})?\d+ {2,}(\d+(?:\.\d+)?) %$/gm)]
  if (rows.length) take('owners', rows.map((r) => `${r[1]}: ${r[3]}`), rows.map((r) => r[0].trim()))
  const kinds = rows.flatMap((r) => { const k = KINDS_OF_HOLDER.find(([word]) => word.test(r[2] ?? '')); return k ? [{ entry: `${r[1]}: ${k[1]}`, words: r[0].trim() }] : [] })
  if (kinds.length) take('owner_kinds', kinds.map((k) => k.entry), kinds.map((k) => k.words))
  return { fields, quotes, confidence: 0.95 }
}

/** A company register that can only be read. Both companies in it are made up. */
export class CompanyRegister implements Http {
  readonly requests: HttpRequest[] = []
  private readonly entries: Record<string, object> = {
    40718862: { number: '40718862', name: 'QUILLMERE TRADING LIMITED', status: 'active', address: '14 Quay Street, Tarnwick', directors: ['Lundh, Petra'] },
    40713862: { number: '40713862', name: 'SABLEFIN TACKLE LIMITED', status: 'active', address: '3 Net Lane, Corveth', directors: ['Ansel Druitt'] },
  }
  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    const entry = this.entries[decodeURIComponent(req.url.split('/companies/')[1] ?? '')]
    if (req.method !== 'GET') return { status: 405, headers: {}, body: { error: 'the register can only be read' } }
    return entry ? { status: 200, headers: {}, body: entry } : { status: 404, headers: {}, body: { error: 'no such company' } }
  }
}

export default defineBlueprint(import.meta.url, {
  components: [companyFile, lineUp, openPoints],
  fakeModel: customerDocumentModel,
  async setup(p, tenantId) {
    const register = new CompanyRegister()
    const instance = `${tenantId}:company-register`
    p.registerHttp(instance, register)
    await p.services.connections.upsert(tenantId, { name: 'company-register', env: 'live', kind: 'fake', settings: { instance }, readOnly: true, rateLimitPerMin: 600 })
    const customers = await addFakeApi(p, tenantId, 'customer-file-store', 'BCF')
    await p.services.policy.set(tenantId, 'business-customer-file', {
      id: 'business-customer-file-approved', component: 'actions/http-request', when: { path: 'body.record', equals: 'business customer file' }, then: 'review', message: 'No file is stored without the approval of a person',
    })
    return { register, customers }
  },
})
