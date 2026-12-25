import { join } from 'node:path'
import { createPgliteDatabase } from '@ap/adapters'
import type { Database, Http, HttpRequest, HttpResponse } from '@ap/ports'
import { FakeApi } from './_kit.ts'

/**
 * Nordline Wholesale: the invented company two blueprints play in. It sells cable, bolts and tools. Here are its
 * stand-in systems: an ERP to look things up in, the same ERP to write to, and a mailbox to send from. Everybody and
 * everything in it is made up, and nothing here touches a network.
 */
export const ERP = 'nordline-erp'
export const ERP_WRITE = 'nordline-erp-write'
export const MAIL = 'nordline-mail'

const FACTS = `
  create table customers (id text primary key, name text not null, domain text not null unique, decimal_sign text not null);
  insert into customers values
    ('C-100', 'Brannan Electrical', 'brannan.example', '.'),
    ('C-200', 'Hartmann Handel', 'hartmann.example', ','),
    ('C-300', 'Lindqvist Hardware', 'lindqvist.example', ','),
    ('C-400', 'Vestlund Bygg', 'vestlund.example', '.');

  create table products (item text primary key, name text not null, unit text not null, price numeric not null);
  insert into products values
    ('NW-CAB-3C15', 'Cable 3 x 1.5 mm2', 'm', 1.85),
    ('NW-CAB-3C25', 'Cable 3 x 2.5 mm2', 'm', 2.60),
    ('NW-FIX-M8', 'Bolts M8, box of 100', 'box', 12.40),
    ('NW-FIX-M10', 'Bolts M10, box of 100', 'box', 15.90),
    ('NW-FIX-M12', 'Bolts M12, box of 50', 'box', 19.50),
    ('NW-TOOL-HM2', 'Hammer 2 kg', 'piece', 24.00),
    ('NW-TOOL-SPN', 'Spanner set', 'piece', 38.00),
    ('NW-LGT-LED10', 'Work light 10 W', 'piece', 22.80),
    ('NW-LGT-LED30', 'Work light 30 W', 'piece', 46.00);

  -- some customers order with their own numbers
  create table customer_codes (customer_id text not null, code text not null, item text not null, primary key (customer_id, code));
  insert into customer_codes values
    ('C-100', 'BE-1015', 'NW-CAB-3C15'),
    ('C-200', 'HH-KAB-15', 'NW-CAB-3C15'),
    ('C-200', 'HH-KAB-25', 'NW-CAB-3C25');

  -- what was ordered and what left the warehouse, for the complaints
  create table order_lines (order_number text not null, customer_id text not null, item text not null, ordered numeric not null, price numeric not null);
  insert into order_lines values
    ('LH-0931', 'C-300', 'NW-FIX-M8', 10, 12.40),
    ('LH-0931', 'C-300', 'NW-TOOL-SPN', 2, 38.00),
    ('LH-0958', 'C-300', 'NW-FIX-M8', 10, 12.40),
    ('HH-8850', 'C-200', 'NW-CAB-3C15', 1200, 1.85),
    ('HH-8858', 'C-200', 'NW-CAB-3C15', 1200, 1.85),
    ('HH-8861', 'C-200', 'NW-FIX-M8', 20, 12.40),
    ('BE-2244', 'C-100', 'NW-CAB-3C15', 100, 1.85),
    ('BE-2244', 'C-100', 'NW-FIX-M10', 20, 15.90);
  create table delivery_lines (order_number text not null, item text not null, delivered numeric not null);
  insert into delivery_lines values
    ('LH-0931', 'NW-FIX-M10', 10),
    ('LH-0931', 'NW-TOOL-SPN', 2),
    ('LH-0958', 'NW-FIX-M10', 10),
    ('HH-8850', 'NW-CAB-3C15', 600),
    ('HH-8858', 'NW-CAB-3C15', 600),
    ('HH-8861', 'NW-FIX-M8', 20),
    ('BE-2244', 'NW-CAB-3C15', 100);

  -- what Nordline ordered from its own suppliers
  create table suppliers (id text primary key, name text not null, domain text not null unique);
  insert into suppliers values ('S-10', 'Nordic Fixings', 'nordicfixings.example');
  create table purchase_lines (po_number text not null, supplier_id text not null, item text not null, ordered numeric not null, open boolean not null);
  insert into purchase_lines values
    ('PO-7010', 'S-10', 'NW-FIX-M8', 200, true),
    ('PO-7010', 'S-10', 'NW-FIX-M10', 100, true),
    ('PO-7010', 'S-10', 'NW-FIX-M12', 50, true),
    ('PO-6990', 'S-10', 'NW-FIX-M8', 100, false);

  create table goods_receipts (id text primary key, list_number text not null, supplier_id text);
  create table credit_notes (id text primary key, order_number text not null, item text not null, amount numeric not null);
`

/** The ERP's side for writing. What is posted is kept, gets a number, and can be found through the reading side. */
export class NordlineErp implements Http {
  private readonly kept: FakeApi
  constructor(readonly db: Database, file?: string) {
    this.kept = new FakeApi('REC', file)
  }
  /** What was written, in the order it came: `/orders`, `/goods-receipts` and `/credit-notes`. */
  at(path: string) {
    return this.kept.at(path).map((r) => ({ id: this.number(r.id, path), body: r.body }))
  }
  private number(id: string, path: string) {
    return id.replace('REC', { '/orders': 'SO', '/goods-receipts': 'GR', '/credit-notes': 'CN' }[path] ?? 'REC')
  }
  async request(req: HttpRequest): Promise<HttpResponse> {
    const r = await this.kept.request(req)
    const id = (r.body as { id?: string }).id
    if (!id) return r
    await this.show(this.number(id, req.url), req.url, req.body)
    return { ...r, body: { ...(r.body as object), id: this.number(id, req.url) } }
  }
  /** Credit notes and goods receipts are looked up again later, to find what was done before. */
  private async show(id: string, path: string, body: any) {
    if (path === '/credit-notes') await this.db.query('insert into credit_notes values ($1, $2, $3, $4) on conflict do nothing', [id, body.orderNumber, body.item, body.amount])
    if (path === '/goods-receipts') await this.db.query('insert into goods_receipts values ($1, $2, $3) on conflict do nothing', [id, body.listNumber, body.supplierId ?? null])
  }
  /** After a restart the reading side starts empty again, and gets back what was written. */
  async showAll() {
    for (const path of ['/credit-notes', '/goods-receipts']) for (const r of this.at(path)) await this.show(r.id, path, r.body)
  }
}

/** The mailbox: it keeps what is sent and answers with the ids a mail system gives, so a reply finds its run. */
export class NordlineMail implements Http {
  private readonly kept: FakeApi
  constructor(file?: string) {
    this.kept = new FakeApi('MAIL', file)
  }
  sent(): { to: string; subject: string; text: string }[] {
    return this.kept.at('/send').map((r) => r.body)
  }
  async request(req: HttpRequest): Promise<HttpResponse> {
    const r = await this.kept.request(req)
    if (r.status >= 300) return r
    // from the key and not from a counter: an id is never given twice, also not after a restart
    const id = String(req.idempotencyKey ?? (r.body as { id: string }).id).slice(0, 32)
    return { ...r, body: { messageId: `<${id}@nordline.example>`, threadId: `thread-${id}`, alreadySent: r.status === 200 } }
  }
}

export interface Nordline { erp: NordlineErp; mail: NordlineMail }
const running = new WeakMap<object, Map<string, Nordline>>()

/**
 * Nordline's systems for one workspace, made once per process and shared by both blueprints. A connection that already
 * leads to a real system under one of these names is left alone.
 */
export async function addNordline(p: any, tenantId: string, o: { dataDir?: string } = {}): Promise<Nordline> {
  if (!running.has(p)) running.set(p, new Map())
  const here = running.get(p)!
  let n = here.get(tenantId)
  if (!n) {
    const file = (name: string) => (o.dataDir ? join(o.dataDir, tenantId, `${name}.json`) : undefined)
    const db = await createPgliteDatabase()
    await db.exec(FACTS)
    n = { erp: new NordlineErp(db, file(ERP_WRITE)), mail: new NordlineMail(file(MAIL)) }
    await n.erp.showAll()
    p.registerDatabase(`${tenantId}:${ERP}`, db)
    p.registerHttp(`${tenantId}:${ERP_WRITE}`, n.erp)
    p.registerHttp(`${tenantId}:${MAIL}`, n.mail)
    here.set(tenantId, n)
  }
  const have = new Set((await p.services.connections.list(tenantId)).filter((c: any) => c.env === 'live').map((c: any) => c.name))
  const connect = async (name: string, kind: string, readOnly: boolean) => {
    if (!have.has(name)) await p.services.connections.upsert(tenantId, { name, env: 'live', kind, settings: { instance: `${tenantId}:${name}` }, readOnly, rateLimitPerMin: 600 })
  }
  await connect(ERP, 'pglite', true)
  await connect(ERP_WRITE, 'fake', false)
  await connect(MAIL, 'fake', false)
  return n
}

/** After a restart: only for a workspace that has them. */
export async function restoreNordline(p: any, tenantId: string, o: { dataDir?: string } = {}): Promise<void> {
  const has = (await p.services.connections.list(tenantId)).some((c: any) => c.name === ERP && c.kind === 'pglite')
  if (has) await addNordline(p, tenantId, o)
}
