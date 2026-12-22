import type { ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addFakeApi, addFakeDatabase, readNumber } from '../_kit.ts'
import readInvoice from './components/read-invoice.ts'
import matchPurchaseOrder from './components/match-purchase-order.ts'
import postBill from './components/post-bill.ts'

const purchasing = `
  create table purchase_orders (po_number text primary key, vendor text not null, status text not null);
  create table po_lines (po_number text not null, sku text not null, description text not null, qty numeric not null, unit_price numeric not null, received_qty numeric not null);
  create table posted_invoices (vendor text not null, invoice_number text not null);
  insert into purchase_orders values ('PO-5001','Acme Fasteners','open'),('PO-5002','Steelworks Ltd','open');
  insert into po_lines values
    ('PO-5001','BOLT-M8','Hex bolt M8',1000,0.11,1000),
    ('PO-5001','NUT-M8','Hex nut M8',500,0.04,500),
    ('PO-5002','PLATE-200','Steel plate 200mm',20,44.00,10);
  insert into posted_invoices values ('Acme Fasteners','INV-7000');
`

/**
 * Plays a model that reads invoices in the demo format ("Line: SKU | text | qty N | unit P", "Total: T").
 * On a total written with a decimal comma it first misreads it, and reads it right once told the lines do not add up.
 */
export function invoiceModel(req: ModelRequest): unknown {
  if (req.meta?.promptKey !== 'read-invoice.main') return { error: 'the demo model does not know this prompt' }
  const text = req.prompt
  const told = /add up/.test(text)
  const vendorName = /Vendor:\s*(.+)/.exec(text)?.[1]?.trim() ?? 'Unknown'
  const invoiceNumber = /INVOICE\s+(\S+)/.exec(text)?.[1] ?? 'UNKNOWN'
  const poNumber = /^PO:\s*(\S+)/m.exec(text)?.[1]
  const lines = [...text.matchAll(/^Line:\s*(\S+)\s*\|\s*([^|]*?)\s*\|\s*qty\s*([\d.,]+)\s*\|\s*unit\s*([\d.,]+)/gim)].map((m) => ({
    sku: m[1], description: m[2], qty: readNumber(m[3]), unitPrice: readNumber(m[4]),
  }))
  const rawTotal = /^Total:\s*([\d.,]+)/im.exec(text)?.[1] ?? '0'
  // the careless first read drops the decimal comma: "110,00" becomes 11000
  const total = !told && /^\d+,\d{2}$/.test(rawTotal) ? Number(rawTotal.replace(',', '')) : readNumber(rawTotal)
  return { vendorName, invoiceNumber, ...(poNumber ? { poNumber } : {}), currency: 'USD', total, lines }
}

export default defineBlueprint(import.meta.url, {
  components: [readInvoice, matchPurchaseOrder, postBill],
  fakeModel: invoiceModel,
  async setup(p, tenantId) {
    const db = await addFakeDatabase(p, tenantId, 'purchasing', purchasing)
    const accounting = await addFakeApi(p, tenantId, 'accounting', 'BILL')
    return { purchasing: db, accounting }
  },
})
