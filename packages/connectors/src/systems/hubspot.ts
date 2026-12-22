import type { Http } from '@ap/ports'
import { createRestHttp, ok } from '../rest.ts'
import { parseSecret, realSleep, type Deps, type DriverContext } from '../fetch.ts'

/**
 * HubSpot CRM (https://developers.hubspot.com/docs/api-reference/crm-contacts-v3/guide).
 * Auth: a private app token or an OAuth access token, both sent as `Authorization: Bearer`.
 * Scopes: crm.objects.contacts.read/write, crm.objects.companies.read/write, crm.objects.deals.read/write.
 * Limits (usage guidelines page): private apps 100 requests per 10 s (Free and Starter) or 190 (Professional,
 * Enterprise), with a daily cap of 250,000 / 625,000 / 1,000,000 per account; public OAuth apps 110 per 10 s per
 * installing account. Search: 5 requests per second, 200 results per page, 10,000 results per query.
 * Batch endpoints take at most 100 records. 429 carries X-HubSpot-RateLimit-* headers.
 * Note: HubSpot stopped allowing new legacy private apps on 26 Oct 2026; new installs use the developer platform
 * and OAuth. The token goes in the same header, so this connector works for both.
 */
export const HUBSPOT_BASE = 'https://api.hubapi.com'

export type HubSpotObject = 'contacts' | 'companies' | 'deals' | 'tickets' | (string & {})
export interface HubSpotFilter {
  propertyName: string
  operator: 'EQ' | 'NEQ' | 'LT' | 'LTE' | 'GT' | 'GTE' | 'BETWEEN' | 'IN' | 'NOT_IN' | 'HAS_PROPERTY' | 'NOT_HAS_PROPERTY' | 'CONTAINS_TOKEN' | 'NOT_CONTAINS_TOKEN'
  value?: string | number
  values?: (string | number)[]
  highValue?: string | number
}
export interface HubSpotRecord {
  id: string
  properties: Record<string, string | null>
  createdAt?: string
  updatedAt?: string
}

export class HubSpotClient {
  private lastSearch = 0
  constructor(private http: Http, private o: { sleep?: (ms: number) => Promise<void>; now?: () => number; apiPath?: string } = {}) {}

  private path(p: string) {
    return `${this.o.apiPath ?? '/crm/v3/objects'}${p}`
  }

  async get(type: HubSpotObject, idOrKey: string, o: { idProperty?: string; properties?: string[] } = {}): Promise<HubSpotRecord | undefined> {
    const q = new URLSearchParams()
    if (o.idProperty) q.set('idProperty', o.idProperty)
    if (o.properties?.length) q.set('properties', o.properties.join(','))
    const r = await this.http.request({ method: 'GET', url: this.path(`/${type}/${encodeURIComponent(idOrKey)}${q.size ? `?${q}` : ''}`) })
    if (r.status === 404) return undefined
    return ok(r, `hubspot get ${type}`)
  }

  /** One page of a search. HubSpot allows 5 search calls a second, so calls are spaced 200 ms apart. */
  async search(type: HubSpotObject, o: { filters?: HubSpotFilter[]; filterGroups?: { filters: HubSpotFilter[] }[]; query?: string; properties?: string[]; limit?: number; after?: string; sort?: { propertyName: string; direction: 'ASCENDING' | 'DESCENDING' } }): Promise<{ results: HubSpotRecord[]; after?: string; total?: number }> {
    const sleep = this.o.sleep ?? realSleep
    const now = this.o.now ?? Date.now
    const wait = this.lastSearch + 200 - now()
    if (wait > 0) await sleep(wait)
    this.lastSearch = now()
    const body = {
      filterGroups: o.filterGroups ?? (o.filters ? [{ filters: o.filters }] : []),
      ...(o.query ? { query: o.query } : {}),
      properties: o.properties ?? [],
      limit: Math.min(o.limit ?? 100, 200),
      ...(o.after ? { after: o.after } : {}),
      ...(o.sort ? { sorts: [o.sort] } : {}),
    }
    const b = ok(await this.http.request({ method: 'POST', url: this.path(`/${type}/search`), body }), `hubspot search ${type}`)
    return { results: b.results ?? [], after: b.paging?.next?.after, total: b.total }
  }

  /** All results up to `max` (HubSpot itself stops at 10,000 per query). */
  async searchAll(type: HubSpotObject, o: Parameters<HubSpotClient['search']>[1], max = 1000): Promise<HubSpotRecord[]> {
    const out: HubSpotRecord[] = []
    let after = o.after
    do {
      const p = await this.search(type, { ...o, after })
      out.push(...p.results)
      after = p.after
    } while (after && out.length < max)
    return out.slice(0, max)
  }

  async create(type: HubSpotObject, properties: Record<string, unknown>): Promise<HubSpotRecord> {
    return ok(await this.http.request({ method: 'POST', url: this.path(`/${type}`), body: { properties } }), `hubspot create ${type}`)
  }

  async update(type: HubSpotObject, id: string, properties: Record<string, unknown>, o: { idProperty?: string } = {}): Promise<HubSpotRecord> {
    return ok(await this.http.request({ method: 'PATCH', url: this.path(`/${type}/${encodeURIComponent(id)}${o.idProperty ? `?idProperty=${encodeURIComponent(o.idProperty)}` : ''}`), body: { properties } }), `hubspot update ${type}`)
  }

  /** Creates or updates by a unique property such as email. 100 records at most per call; larger lists are split. */
  async upsert(type: HubSpotObject, idProperty: string, records: { id: string; properties: Record<string, unknown> }[]): Promise<HubSpotRecord[]> {
    const out: HubSpotRecord[] = []
    for (let i = 0; i < records.length; i += 100) {
      const b = ok(
        await this.http.request({ method: 'POST', url: this.path(`/${type}/batch/upsert`), body: { inputs: records.slice(i, i + 100).map((r) => ({ id: r.id, idProperty, properties: r.properties })) } }),
        `hubspot upsert ${type}`,
      )
      out.push(...(b.results ?? []))
    }
    return out
  }
}

/** Driver for kind `hubspot`. Secret: the private app token or OAuth access token. settings: { baseUrl? }. */
export function hubspotDriver(deps: Deps = {}) {
  return async ({ settings, secret }: DriverContext): Promise<Http> => {
    const s = parseSecret(secret)
    const token = typeof s === 'string' ? s : s?.token
    if (!token) throw new Error('hubspot connection needs the access token as its secret')
    return createRestHttp({ ...deps, baseUrl: settings.baseUrl ?? HUBSPOT_BASE, userAgent: 'CodeHandsAI/0.1', auth: { type: 'bearer', token } })
  }
}
