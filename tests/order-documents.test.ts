import { describe, expect, it } from 'vitest'
import { library, parseCheck } from '@ap/components'
import type { ComponentDef } from '@ap/core'

/** What goes wrong with the documents people really send: scans, hidden rows, empty cells, an order typed into the email. */
const box = (name: string) => (library as ComponentDef[]).find((c) => c.name === name)!
const run = (name: string, input: unknown, ctx: unknown = {}) => {
  const c = box(name)
  return c.run({ input: c.input.parse(input), config: c.config.parse({}), ctx }) as Promise<any>
}

describe('code/attachment-text', () => {
  const reads = (text: string) => ({ tools: { call: async () => ({ text }) } })
  const file = { ref: 't/a.pdf', filename: 'a.pdf', contentType: 'application/pdf' }
  it('says when there is nothing to read', async () => {
    expect(await run('code/attachment-text', file, reads(' \n '))).toMatchObject({ readable: false })
    expect(await run('code/attachment-text', file, reads('PO 1'))).toMatchObject({ readable: true, text: 'PO 1' })
  })
  it('takes a text that is there already, and opens no file', async () => {
    expect(await run('code/attachment-text', { filename: 'the email itself', contentType: 'text/plain', text: '4 boxes' })).toMatchObject({ readable: true, text: '4 boxes' })
  })
})

describe('code/pick-documents', () => {
  const pdf = { filename: 'po.pdf', contentType: 'application/pdf', ref: 't/po.pdf' }
  it('takes the attachments, without what mail programs add', async () => {
    const r = await run('code/pick-documents', { attachments: [pdf, { filename: 'smime.p7s', contentType: 'application/pkcs7-signature', ref: 't/s' }], body: '4 boxes of NW-FIX-M10' })
    expect(r).toEqual({ $port: 'default', output: { documents: [pdf] } })
  })
  it('takes the email itself when the order is typed into it', async () => {
    const r = await run('code/pick-documents', { attachments: [], body: '4 boxes of NW-FIX-M10, please' })
    expect(r.output.documents).toEqual([{ filename: 'the email itself', contentType: 'text/plain', text: '4 boxes of NW-FIX-M10, please' }])
  })
  it('leaves through "none" when there is no order', async () => {
    expect((await run('code/pick-documents', { attachments: [], body: 'See our order BE-2260 from last week.' })).$port).toBe('none')
  })
  it('finds the order lines that people write', async () => {
    for (const body of ['please send 4 boxes of NW-FIX-M10', '12 x AB-100', '3pcs XY-9', '2,5 m of ROPE-AB-1', 'Qty:10 AB-1-2', 'Qty.10 AB-1-2', 'Pos.4 x NW-FIX-M10', '1.000 pcs AB-CD-EF', 'Hello,\n\n4 boxes of NW-FIX-M10 and 12 x AB-100.\nThanks']) {
      expect([body, (await run('code/pick-documents', { attachments: [], body })).$port]).toEqual([body, 'default'])
    }
    for (const body of ['x1 AB-1', 'order BE-2260', '4 boxes', 'nothing here at all']) {
      expect([body, (await run('code/pick-documents', { attachments: [], body })).$port]).toEqual([body, 'none'])
    }
  })
  it('takes time in proportion to the length of an email, whatever the email holds', async () => {
    // each of these took seconds at 64 000 characters and minutes at a million, and blocked the whole worker while it ran
    const n = 200_000
    const bodies = { spaces: '1' + ' '.repeat(n) + 'x', 'tabs and lines': '1' + '\t\n '.repeat(n / 3) + 'x', commas: '1,'.repeat(n / 2) + 'x', 'double commas': '1,,'.repeat(n / 3) + 'x', dots: '1.,'.repeat(n / 3) + 'x' }
    for (const [what, body] of Object.entries(bodies)) {
      const t0 = Date.now()
      const r = await run('code/pick-documents', { attachments: [], body })
      expect([what, r.$port, Date.now() - t0 < 1000]).toEqual([what, 'none', true])
    }
  })
})

describe('decisions/checks', () => {
  it('says what failed in sentences', () => {
    const line = { sku: 'BOLT', description: 'Bolt', qty: 5, unitPrice: 2, productId: 'P', found: true, erpPrice: 1, priceOk: false }
    const order = { currency: 'USD', customerId: null, customerFound: false, customerName: 'Nobody', lines: [line, { ...line, sku: 'X', found: false, priceOk: false }], allFound: false, total: 12000 }
    expect(['all products found', 'customer found', 'no price mismatch', 'total under 10000'].flatMap((c) => parseCheck(c)!(order))).toEqual([
      'The product X is not known', 'The customer Nobody is not known', 'The price of BOLT is 2.00 in the order and 1.00 with us', 'The total is 12,000.00, and from 10,000.00 on a person decides',
    ])
  })
  it('asks about what only the reader of the file saw, and about nothing else it noticed', () => {
    const order = { currency: 'USD', customerId: 'C', customerFound: true, lines: [], allFound: true, total: 1 }
    const check = parseCheck('nothing hidden in the file')!
    expect(check(order)).toEqual([])
    expect(check(order, ['Word files have no fixed pages', 'sheet "Order": row 4 is hidden'])).toEqual(['In the file, sheet "Order": row 4 is hidden'])
  })
})
