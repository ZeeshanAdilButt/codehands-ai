import { describe, it, expect } from 'vitest'
import { BusinessCentralClient, businessCentralDriver, hubspotDriver, HubSpotClient, odooDriver, OdooClient, connectorDrivers } from '@ap/connectors'
import { fakeFetch, noSleep } from './connectors-helpers.ts'

describe('HubSpot', () => {
  it('searches with filters, pages with `after`, spaces search calls 200 ms apart and upserts in batches of 100', async () => {
    const pages = [
      { results: [{ id: '1', properties: { email: 'a@x.test' } }], paging: { next: { after: '2' } } },
      { results: [{ id: '2', properties: { email: 'b@x.test' } }] },
    ]
    let i = 0
    const f = fakeFetch((r) => {
      if (r.url.endsWith('/search')) return { json: pages[i++] }
      if (r.url.endsWith('/batch/upsert')) return { json: { results: JSON.parse(r.body!).inputs.map((x: any, n: number) => ({ id: String(n), properties: x.properties })) } }
      return undefined
    })
    const http = await hubspotDriver({ fetch: f.fetch, sleep: noSleep })({ settings: {}, secret: 'pat-token' })
    const waits: number[] = []
    let clock = 1000
    const hs = new HubSpotClient(http, { sleep: async (ms) => void ((clock += ms), waits.push(ms)), now: () => clock })
    const all = await hs.searchAll('contacts', { filters: [{ propertyName: 'email', operator: 'CONTAINS_TOKEN', value: 'x.test' }], properties: ['email'] })
    expect(all.map((r) => r.id)).toEqual(['1', '2'])
    const first = f.seen[0]
    expect(first.url).toBe('https://api.hubapi.com/crm/v3/objects/contacts/search')
    expect(first.headers.authorization).toBe('Bearer pat-token')
    expect(JSON.parse(first.body!)).toMatchObject({ filterGroups: [{ filters: [{ propertyName: 'email', operator: 'CONTAINS_TOKEN', value: 'x.test' }] }], limit: 100 })
    expect(JSON.parse(f.seen[1].body!).after).toBe('2')
    expect(waits).toEqual([200]) // the second search call waited out the 5 per second limit
    const recs = Array.from({ length: 205 }, (_, n) => ({ id: `u${n}@x.test`, properties: { firstname: 'A' } }))
    const up = await hs.upsert('contacts', 'email', recs)
    expect(up).toHaveLength(205)
    const batches = f.seen.filter((s) => s.url.endsWith('/batch/upsert'))
    expect(batches.map((b) => JSON.parse(b.body!).inputs.length)).toEqual([100, 100, 5])
    expect(JSON.parse(batches[0].body!).inputs[0]).toMatchObject({ idProperty: 'email', id: 'u0@x.test' })
  })

  it('reads one contact by email and treats 404 as missing', async () => {
    const f = fakeFetch((r) => (r.url.includes('nobody') ? { status: 404, json: { message: 'not found' } } : { json: { id: '9', properties: { email: 'a@x.test' } } }))
    const hs = new HubSpotClient(await hubspotDriver({ fetch: f.fetch })({ settings: {}, secret: 't' }))
    expect((await hs.get('contacts', 'a@x.test', { idProperty: 'email', properties: ['email'] }))?.id).toBe('9')
    expect(f.seen[0].url).toBe('https://api.hubapi.com/crm/v3/objects/contacts/a%40x.test?idProperty=email&properties=email')
    expect(await hs.get('contacts', 'nobody')).toBeUndefined()
  })

  it('backs off on 429', async () => {
    let n = 0
    const f = fakeFetch(() => (++n === 1 ? { status: 429, headers: { 'retry-after': '1' }, json: { policyName: 'TEN_SECONDLY_ROLLING' } } : { json: { id: '1', properties: {} } }))
    const hs = new HubSpotClient(await hubspotDriver({ fetch: f.fetch, sleep: noSleep })({ settings: {}, secret: 't' }))
    expect((await hs.create('contacts', { email: 'a@x.test' })).id).toBe('1')
    expect(n).toBe(2)
  })
})

describe('Odoo (JSON-2)', () => {
  function odooFake() {
    const orders: any[] = []
    const f = fakeFetch((r) => {
      expect(r.headers.authorization).toBe('Bearer key123')
      expect(r.headers['x-odoo-database']).toBe('mycompany')
      const path = new URL(r.url).pathname
      const body = JSON.parse(r.body ?? '{}')
      if (path === '/json/2/res.partner/search_read') return { json: body.domain[0][2] === 'Northwind Traders' ? [{ id: 7, name: 'Northwind Traders' }] : [] }
      if (path === '/json/2/product.product/search_read') return { json: [{ id: 42, default_code: body.domain[0][2], list_price: 0.12 }] }
      if (path === '/json/2/sale.order/search_read') return { json: orders.filter((o) => o.client_order_ref === body.domain[1][2]).map((o) => ({ id: o.id })) }
      if (path === '/json/2/sale.order/create') {
        const id = 500 + orders.length
        orders.push({ id, ...body.vals_list[0] })
        return { json: [id] }
      }
      if (path === '/json/2/res.partner/create') return { status: 403, json: { name: 'odoo.exceptions.AccessError', message: 'no' } }
      return undefined
    })
    return { f, orders }
  }

  it('finds the customer and products, creates a draft sale order once, and reports API errors', async () => {
    const { f, orders } = odooFake()
    const http = await odooDriver({ fetch: f.fetch })({ settings: { baseUrl: 'https://mycompany.odoo.com/', database: 'mycompany' }, secret: 'key123' })
    const odoo = new OdooClient(http)
    const partner = await odoo.findPartner('Northwind Traders')
    expect(partner?.id).toBe(7)
    expect(f.seen[0].url).toBe('https://mycompany.odoo.com/json/2/res.partner/search_read')
    expect(JSON.parse(f.seen[0].body!).domain).toEqual([['name', '=ilike', 'Northwind Traders']])
    const prod = await odoo.findProduct('BOLT-M8')
    const a = await odoo.createSaleOrder({ partnerId: partner!.id, poNumber: 'PO-1042', lines: [{ productId: prod!.id, qty: 200, unitPrice: 0.12 }] })
    expect(a).toEqual({ id: 500, existing: false })
    expect(orders[0].order_line).toEqual([[0, 0, { product_id: 42, product_uom_qty: 200, price_unit: 0.12 }]])
    const b = await odoo.createSaleOrder({ partnerId: 7, poNumber: 'PO-1042', lines: [{ productId: 42, qty: 200 }] })
    expect(b).toEqual({ id: 500, existing: true })
    expect(orders).toHaveLength(1)
    await expect(odoo.create('res.partner', [{ name: 'x' }])).rejects.toThrow(/403/)
  })
})

describe('Business Central', () => {
  function bcFake() {
    const orders: any[] = []
    const f = fakeFetch((r) => {
      const u = new URL(r.url)
      if (u.host === 'login.microsoftonline.com') {
        expect(u.pathname).toBe('/tenant-1/oauth2/v2.0/token')
        const form = new URLSearchParams(r.body)
        expect(form.get('scope')).toBe('https://api.businesscentral.dynamics.com/.default')
        expect(form.get('grant_type')).toBe('client_credentials')
        return { json: { access_token: 'bctok', expires_in: 3599 } }
      }
      expect(r.headers.authorization).toBe('Bearer bctok')
      const p = decodeURIComponent(u.pathname)
      if (p === '/v2.0/production/api/v2.0/companies') return { json: { value: [{ id: 'co-1', name: 'CRONUS' }] } }
      if (p === '/v2.0/production/api/v2.0/companies(co-1)/customers') return { json: { value: [{ id: 'c1', number: '10000', displayName: 'Northwind' }] } }
      if (p === '/v2.0/production/api/v2.0/companies(co-1)/salesOrders' && r.method === 'GET') {
        const f2 = u.searchParams.get('$filter')!
        return { json: { value: orders.filter((o) => f2.includes(`'${o.externalDocumentNumber}'`)).map((o) => ({ id: o.id, number: o.number })) } }
      }
      if (p === '/v2.0/production/api/v2.0/companies(co-1)/salesOrders' && r.method === 'POST') {
        const b = JSON.parse(r.body!)
        const o = { id: 'so-1', number: '101005', ...b }
        orders.push(o)
        return { status: 201, json: o }
      }
      if (p.endsWith('/items')) {
        return u.searchParams.get('$skiptoken') ? { json: { value: [{ id: 'i2' }] } } : { json: { value: [{ id: 'i1' }], '@odata.nextLink': `${u.origin}${u.pathname}?$skiptoken=abc` } }
      }
      return undefined
    })
    return { f, orders }
  }
  const secret = JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' })

  it('uses client credentials, finds the company, deep-inserts a sales order once, and follows next links', async () => {
    const { f, orders } = bcFake()
    const http = await businessCentralDriver({ fetch: f.fetch, sleep: noSleep })({ settings: { tenantId: 'tenant-1', environment: 'production' }, secret })
    const bc = new BusinessCentralClient(http)
    expect((await bc.findCustomer('10000'))?.id).toBe('c1')
    const o = await bc.createSalesOrder({ customerNumber: '10000', poNumber: 'PO-1042', lines: [{ itemNumber: 'BOLT-M8', qty: 200, unitPrice: 0.12 }] })
    expect(o).toEqual({ id: 'so-1', number: '101005', existing: false })
    expect(orders[0]).toMatchObject({ customerNumber: '10000', externalDocumentNumber: 'PO-1042', salesOrderLines: [{ lineType: 'Item', lineObjectNumber: 'BOLT-M8', quantity: 200, unitPrice: 0.12 }] })
    const again = await bc.createSalesOrder({ customerNumber: '10000', poNumber: 'PO-1042', lines: [{ itemNumber: 'BOLT-M8', qty: 200 }] })
    expect(again.existing).toBe(true)
    expect(orders).toHaveLength(1)
    expect((await bc.list('items')).map((i: any) => i.id)).toEqual(['i1', 'i2'])
    // one token for all of it
    expect(f.seen.filter((s) => s.url.includes('login.microsoftonline.com'))).toHaveLength(1)
  })

  it('sends If-Match on PATCH', async () => {
    const { f } = bcFake()
    f.seen.length = 0
    const http = await businessCentralDriver({ fetch: f.fetch })({ settings: { tenantId: 'tenant-1', environment: 'production' }, secret })
    await new BusinessCentralClient(http, 'co-1').patch('customers', 'c1', { displayName: 'X' }).catch(() => {})
    const p = f.seen.find((s) => s.method === 'PATCH')!
    expect(p.headers['if-match']).toBe('*')
  })

  it('every connector kind is registered for the connection factory', () => {
    const d = connectorDrivers()
    expect(Object.keys(d.http).sort()).toEqual(['business-central', 'gmail', 'hubspot', 'odoo', 'rest', 'slack', 'smtp', 'whatsapp'])
    expect(Object.keys(d.database).sort()).toEqual(['mssql', 'mysql', 'sql-postgres'])
  })
})
