import type { Database, Http, HttpRequest, HttpResponse } from '@ap/ports'

/** A tiny stand-in ERP for demos and tests: customers and products to read, and an order API to write. */
export async function seedErp(db: Database): Promise<void> {
  await db.exec(`
    create table if not exists customers (id text primary key, name text not null);
    create table if not exists products (id text primary key, sku text not null, name text not null, unit_price numeric not null);
    insert into customers values ('C-1','Northwind Traders'),('C-2','Contoso Hardware'),('C-3','Fabrikam Supply') on conflict do nothing;
    insert into products values
      ('P-1','BOLT-M8','Hex bolt M8',0.12),('P-2','NUT-M8','Hex nut M8',0.05),('P-3','WASHER-M8','Washer M8',0.02),
      ('P-4','PLATE-200','Steel plate 200mm',45.00),('P-5','PIPE-50','Steel pipe 50mm',12.50)
    on conflict do nothing;
  `)
}

/** The ERP's order endpoint. Honours the idempotency key: the same key never creates a second order. */
export class FakeErpApi implements Http {
  readonly orders: { id: string; key?: string; body: any }[] = []
  readonly requests: HttpRequest[] = []
  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    if (req.method === 'POST' && req.url.endsWith('/orders')) {
      const dup = req.idempotencyKey ? this.orders.find((o) => o.key === req.idempotencyKey) : undefined
      if (dup) return { status: 200, headers: {}, body: { id: dup.id, status: 'already created' } }
      const id = `SO-${1000 + this.orders.length + 1}`
      this.orders.push({ id, key: req.idempotencyKey, body: req.body })
      return { status: 201, headers: {}, body: { id, status: 'created' } }
    }
    return { status: 404, headers: {}, body: { error: 'not found' } }
  }
}
