import type { Http } from '@ap/ports'
import { createRestHttp, ok } from '../rest.ts'
import { parseSecret, type Deps, type DriverContext } from '../fetch.ts'

/**
 * Microsoft Dynamics 365 Business Central online, API v2.0
 * (https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/).
 * Base: https://api.businesscentral.dynamics.com/v2.0/{environment}/api/v2.0, then `/companies({id})/{entity}`.
 * Auth: service-to-service OAuth 2.0 client credentials (automation-apis-using-s2s-authentication page). Register an
 * app in Microsoft Entra, give it the application permission Dynamics 365 Business Central / API.ReadWrite.All, create
 * a client secret, then add the app on the "Microsoft Entra Applications" page in Business Central, set it Enabled and
 * give it permission sets (never SUPER). Token URL https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token,
 * scope https://api.businesscentral.dynamics.com/.default.
 * Limits (operational limits page): per user 6,000 OData requests per 5 minute sliding window, 5 concurrent, 100
 * connections, 95 queued; 20,000 entities per page maximum (413 above it); 10 minutes per request then 504; 429 means
 * back off. PATCH and DELETE need an `If-Match` header (`*` accepted).
 */
export const BC_HOST = 'https://api.businesscentral.dynamics.com'
export const BC_SCOPE = `${BC_HOST}/.default`

export class BusinessCentralClient {
  constructor(private http: Http, private companyId?: string) {}

  private async company(): Promise<string> {
    if (this.companyId) return this.companyId
    const b = ok(await this.http.request({ method: 'GET', url: '/companies' }), 'business central companies')
    const c = b.value?.[0]
    if (!c) throw new Error('business central: no company visible to this app (check its permission sets)')
    return (this.companyId = c.id)
  }

  companies(): Promise<{ id: string; name: string }[]> {
    return this.http.request({ method: 'GET', url: '/companies' }).then((r) => ok(r, 'business central companies').value ?? [])
  }

  /** Lists an entity, following `@odata.nextLink` up to `max` rows. */
  async list<T = Record<string, any>>(entity: string, o: { filter?: string; select?: string[]; expand?: string; top?: number; max?: number } = {}): Promise<T[]> {
    const c = await this.company()
    const q = new URLSearchParams()
    if (o.filter) q.set('$filter', o.filter)
    if (o.select) q.set('$select', o.select.join(','))
    if (o.expand) q.set('$expand', o.expand)
    if (o.top) q.set('$top', String(o.top))
    let url: string | undefined = `/companies(${c})/${entity}${q.size ? `?${q}` : ''}`
    const out: T[] = []
    const max = o.max ?? 1000
    while (url && out.length < max) {
      const b: any = ok(await this.http.request({ method: 'GET', url }), `business central list ${entity}`)
      out.push(...(b.value ?? []))
      url = b['@odata.nextLink']
    }
    return out.slice(0, max)
  }

  async create<T = Record<string, any>>(entity: string, body: Record<string, unknown>, o: { idempotencyKey?: string } = {}): Promise<T> {
    const c = await this.company()
    return ok(await this.http.request({ method: 'POST', url: `/companies(${c})/${entity}`, body, idempotencyKey: o.idempotencyKey }), `business central create ${entity}`)
  }

  async patch<T = Record<string, any>>(entity: string, id: string, body: Record<string, unknown>, etag = '*'): Promise<T> {
    const c = await this.company()
    return ok(await this.http.request({ method: 'PATCH', url: `/companies(${c})/${entity}(${id})`, body, headers: { 'if-match': etag } }), `business central patch ${entity}`)
  }

  findCustomer(number: string) {
    return this.list<{ id: string; number: string; displayName: string }>('customers', { filter: `number eq '${number.replace(/'/g, "''")}'`, top: 1 }).then((r) => r[0])
  }
  findItem(number: string) {
    return this.list<{ id: string; number: string; unitPrice: number }>('items', { filter: `number eq '${number.replace(/'/g, "''")}'`, top: 1 }).then((r) => r[0])
  }

  /**
   * A sales order with its lines in one request (deep insert, as the rate limit guidance recommends).
   * `externalDocumentNumber` carries the customer's PO number; a search first makes a repeat safe.
   */
  async createSalesOrder(o: { customerNumber: string; poNumber?: string; orderDate?: string; lines: { itemNumber: string; qty: number; unitPrice?: number }[] }): Promise<{ id: string; number: string; existing: boolean }> {
    if (o.poNumber) {
      const f = await this.list<{ id: string; number: string }>('salesOrders', { filter: `externalDocumentNumber eq '${o.poNumber.replace(/'/g, "''")}' and customerNumber eq '${o.customerNumber.replace(/'/g, "''")}'`, top: 1 })
      if (f[0]) return { ...f[0], existing: true }
    }
    const r = await this.create<{ id: string; number: string }>('salesOrders', {
      customerNumber: o.customerNumber,
      ...(o.poNumber ? { externalDocumentNumber: o.poNumber } : {}),
      ...(o.orderDate ? { orderDate: o.orderDate } : {}),
      salesOrderLines: o.lines.map((l) => ({ lineType: 'Item', lineObjectNumber: l.itemNumber, quantity: l.qty, ...(l.unitPrice !== undefined ? { unitPrice: l.unitPrice } : {}) })),
    })
    return { id: r.id, number: r.number, existing: false }
  }
}

/** Driver for kind `business-central`. settings: { tenantId, environment, companyId? }. Secret JSON: { clientId, clientSecret }. */
export function businessCentralDriver(deps: Deps = {}) {
  return async ({ settings, secret }: DriverContext): Promise<Http> => {
    const s = parseSecret(secret)
    if (!s || typeof s === 'string') throw new Error('business-central secret must be JSON: { clientId, clientSecret }')
    if (!settings.tenantId || !settings.environment) throw new Error('business-central connection needs settings.tenantId and settings.environment')
    return createRestHttp({
      ...deps,
      baseUrl: `${settings.host ?? BC_HOST}/v2.0/${encodeURIComponent(settings.environment)}/api/v2.0`,
      userAgent: 'CodeHandsAI/0.1',
      auth: { type: 'oauth2_client_credentials', tokenUrl: `https://login.microsoftonline.com/${encodeURIComponent(settings.tenantId)}/oauth2/v2.0/token`, clientId: s.clientId, clientSecret: s.clientSecret, scope: BC_SCOPE },
    })
  }
}
