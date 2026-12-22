import type { Http } from '@ap/ports'
import { createRestHttp, ok } from '../rest.ts'
import { parseSecret, type Deps, type DriverContext } from '../fetch.ts'

/**
 * Odoo through its External JSON-2 API (Odoo 19, https://www.odoo.com/documentation/19.0/developer/reference/external_api.html).
 * `POST {base}/json/2/<model>/<method>` with a JSON object of the method's named arguments (`ids`, `context`, then the
 * method's own). Auth: `Authorization: bearer <API key>`; `X-Odoo-Database` is needed when one server hosts several
 * databases. The key belongs to a user, so the user's access rights apply: use a dedicated integration user.
 * Errors come as 4xx/5xx with a JSON error object. No fixed request limit is documented (it depends on the
 * deployment); set `rateLimitPerMin` on the connection. The older /xmlrpc and /jsonrpc endpoints are deprecated
 * and scheduled for removal in Odoo 22 (Odoo Online 21.1), so this connector does not use them.
 */
export type OdooDomain = (string | number | boolean | null | OdooDomain)[]

export class OdooClient {
  constructor(private http: Http) {}

  async call<T = any>(model: string, method: string, args: Record<string, unknown> = {}, o: { idempotencyKey?: string } = {}): Promise<T> {
    return ok(await this.http.request({ method: 'POST', url: `/${model}/${method}`, body: args, idempotencyKey: o.idempotencyKey }), `odoo ${model}.${method}`)
  }

  searchRead<T = Record<string, any>>(model: string, domain: OdooDomain = [], fields: string[] = [], o: { limit?: number; offset?: number; order?: string } = {}): Promise<T[]> {
    return this.call(model, 'search_read', { domain, fields, ...(o.limit !== undefined ? { limit: o.limit } : {}), ...(o.offset ? { offset: o.offset } : {}), ...(o.order ? { order: o.order } : {}) })
  }

  /** Returns the new ids. */
  create(model: string, vals: Record<string, unknown>[]): Promise<number[]> {
    return this.call(model, 'create', { vals_list: vals })
  }

  write(model: string, ids: number[], vals: Record<string, unknown>): Promise<boolean> {
    return this.call(model, 'write', { ids, vals })
  }

  /** The customer by exact (case-insensitive) name. */
  async findPartner(name: string): Promise<{ id: number; name: string } | undefined> {
    return (await this.searchRead<{ id: number; name: string }>('res.partner', [['name', '=ilike', name]], ['name'], { limit: 1 }))[0]
  }
  async findProduct(code: string): Promise<{ id: number; default_code: string; list_price: number } | undefined> {
    return (await this.searchRead<any>('product.product', [['default_code', '=', code]], ['default_code', 'list_price'], { limit: 1 }))[0]
  }

  /**
   * A draft sales order. `client_order_ref` holds the customer's PO number, and the search before the create makes a
   * repeated call safe (same PO number for the same customer returns the existing order).
   */
  async createSaleOrder(o: { partnerId: number; poNumber?: string; lines: { productId: number; qty: number; unitPrice?: number }[] }): Promise<{ id: number; existing: boolean }> {
    if (o.poNumber) {
      const found = await this.searchRead<{ id: number }>('sale.order', [['partner_id', '=', o.partnerId], ['client_order_ref', '=', o.poNumber]], ['id'], { limit: 1 })
      if (found[0]) return { id: found[0].id, existing: true }
    }
    const ids = await this.create('sale.order', [
      {
        partner_id: o.partnerId,
        ...(o.poNumber ? { client_order_ref: o.poNumber } : {}),
        order_line: o.lines.map((l) => [0, 0, { product_id: l.productId, product_uom_qty: l.qty, ...(l.unitPrice !== undefined ? { price_unit: l.unitPrice } : {}) }]),
      },
    ])
    return { id: ids[0], existing: false }
  }
}

/** Driver for kind `odoo`. settings: { baseUrl, database? }. Secret: the API key. */
export function odooDriver(deps: Deps = {}) {
  return async ({ settings, secret }: DriverContext): Promise<Http> => {
    const s = parseSecret(secret)
    const key = typeof s === 'string' ? s : s?.apiKey
    if (!settings.baseUrl) throw new Error('odoo connection needs settings.baseUrl (for example https://mycompany.odoo.com)')
    if (!key) throw new Error('odoo connection needs the API key as its secret')
    return createRestHttp({
      ...deps,
      baseUrl: `${String(settings.baseUrl).replace(/\/+$/, '')}/json/2`,
      headers: { ...(settings.database ? { 'X-Odoo-Database': settings.database } : {}) },
      userAgent: 'CodeHandsAI/0.1',
      auth: { type: 'bearer', token: key },
    })
  }
}
