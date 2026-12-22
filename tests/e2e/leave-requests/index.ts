import type { Http, HttpRequest, HttpResponse, ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addFakeApi } from '../../../blueprints/_kit.ts'
import extractFields from '../../../blueprints/document-intake/components/extract-fields.ts'
import checkBalance from './components/check-balance.ts'
import recordLeave from './components/record-leave.ts'

interface Employee { id: string; name: string; email: string; managerName: string; managerEmail: string; balances: Record<string, number> }

/**
 * Stand-in for BambooHR: three employees with balances and managers, recorded time off, and a switch that makes it
 * answer 503 (BambooHR down). Paths are simplified, not the real BambooHR API.
 */
export class FakeBambooHR implements Http {
  down = false
  readonly requests: HttpRequest[] = []
  readonly timeOff: { id: string; employeeId: string; key?: string; body: any }[] = []
  readonly employees: Employee[] = [
    { id: 'E101', name: 'Sara Ahmed', email: 'sara.ahmed@company.example', managerName: 'Nadia Ali', managerEmail: 'nadia.ali@company.example', balances: { annual: 12, sick: 5 } },
    { id: 'E102', name: 'Omar Khan', email: 'omar.khan@company.example', managerName: 'Nadia Ali', managerEmail: 'nadia.ali@company.example', balances: { annual: 2, sick: 5 } },
    { id: 'E103', name: 'Lina Park', email: 'lina.park@company.example', managerName: 'Bilal Raza', managerEmail: 'bilal.raza@company.example', balances: { annual: 15, sick: 5 } },
  ]

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    if (this.down) return { status: 503, headers: {}, body: { error: 'BambooHR is unavailable' } }
    const url = new URL(req.url, 'http://bamboohr.test')
    if (req.method === 'GET' && url.pathname === '/employees') {
      const email = url.searchParams.get('email')?.toLowerCase()
      return { status: 200, headers: {}, body: this.employees.filter((e) => e.email === email) }
    }
    const m = /^\/employees\/([^/]+)\/time_off\/requests$/.exec(url.pathname)
    if (req.method === 'POST' && m) {
      const dup = req.idempotencyKey ? this.timeOff.find((t) => t.key === req.idempotencyKey) : undefined
      if (dup) return { status: 200, headers: {}, body: { id: dup.id, status: 'approved' } }
      const id = `TO-${2000 + this.timeOff.length + 1}`
      this.timeOff.push({ id, employeeId: m[1], key: req.idempotencyKey, body: req.body })
      return { status: 201, headers: {}, body: { id, status: 'approved' } }
    }
    return { status: 404, headers: {}, body: { error: 'not in the stand-in' } }
  }
}

/**
 * Plays the model for "Read the leave request": a careful reader of plain sentences. The first "Firstname Lastname"
 * is the employee, ISO dates are start and end (one date means a single day), and annual, sick or unpaid is the type.
 */
export function leaveReader(req: ModelRequest): unknown {
  if (req.meta?.promptKey !== 'extract-fields.main') return { error: 'the demo model does not know this prompt' }
  const doc = /<document>\n([\s\S]*?)\n<\/document>/.exec(req.prompt)?.[1] ?? ''
  const name = /\b([A-Z][a-z]+ [A-Z][a-z]+)\b/.exec(doc)?.[1] ?? null
  const dates = doc.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []
  const leaveType = /\b(annual|sick|unpaid)\b/i.exec(doc)?.[1]?.toLowerCase() ?? null
  const fields = { employeeName: name, startDate: dates[0] ?? null, endDate: dates[1] ?? dates[0] ?? null, leaveType }
  const found = Object.values(fields).filter((v) => v !== null).length
  return { fields, confidence: found === 4 ? 0.95 : 0.4 }
}

export default defineBlueprint(import.meta.url, {
  components: [extractFields, checkBalance, recordLeave],
  fakeModel: leaveReader,
  async setup(p, tenantId) {
    const bamboo = new FakeBambooHR()
    const instance = `${tenantId}:bamboohr`
    p.registerHttp(instance, bamboo)
    await p.services.connections.upsert(tenantId, { name: 'bamboohr', env: 'live', kind: 'fake', settings: { instance }, readOnly: false, rateLimitPerMin: 600 })
    const mail = await addFakeApi(p, tenantId, 'hr-mail', 'MAIL')
    return { bamboo, mail }
  },
})
