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
})

describe('decisions/checks', () => {
  it('says what failed in sentences', () => {
    const line = { sku: 'BOLT', description: 'Bolt', qty: 5, unitPrice: 2, productId: 'P', found: true, erpPrice: 1, priceOk: false }
    const order = { currency: 'USD', customerId: null, customerFound: false, customerName: 'Nobody', lines: [line, { ...line, sku: 'X', found: false, priceOk: true }], allFound: false, total: 12000 }
    expect(['all products found', 'customer found', 'no price mismatch', 'total under 10000'].flatMap((c) => parseCheck(c)!(order))).toEqual([
      'The product X is not known', 'The customer Nobody is not known', 'The price of BOLT is 2.00 in the order and 1.00 with us', 'The total is 12,000.00, and from 10,000.00 on a person decides',
    ])
  })
})
