import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { FakeMailbox } from '@ap/adapters'
import { createPlatform, seedOrderIntake, type Platform } from '@ap/control-api'

const T = 'demo-shop'
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
let p: Platform
let seed: Awaited<ReturnType<typeof seedOrderIntake>>
let runId: string

beforeAll(async () => {
  p = await createPlatform()
  seed = await seedOrderIntake(p, T, { workflowFile: here('../workflows/order-intake-documents/workflow.yaml') })
  await p.services.ingress.defineSource(T, { name: 'pdf-mailbox', kind: 'email', workflow: 'order-intake-documents' })
  const mail = JSON.parse(readFileSync(here('../fixtures/emails-pdf/01-pdf-order.json'), 'utf8'))
  const mailbox = new FakeMailbox()
  mailbox.deliver({ ...mail, attachments: mail.attachments.map((a: any) => ({ filename: a.filename, contentType: a.contentType, data: new Uint8Array(readFileSync(here(`../fixtures/${a.file}`))) })) })
  const got = await p.services.ingress.pollMailbox(T, 'pdf-mailbox', mailbox)
  runId = got[0].runId
  await p.worker.drain()
})
afterAll(() => p.close())

describe('order intake reads a real-looking PDF order', () => {
  it('reads the PDF, orders the right lines, and creates the order in the ERP', async () => {
    const r = (await p.services.runs.get(T, runId))!
    expect(r.run.status).toBe('finished')
    expect(r.nodes.map((n) => n.nodeId)).toEqual(['email', 'kind', 'text', 'read', 'link', 'verify', 'safe', 'create'])
    const read = r.nodes.find((n) => n.nodeId === 'read')!.output
    expect(read.customerName).toBe('Northwind Traders')
    expect(read.poNumber).toBe('PO-3107')
    expect(read.lines.map((l: any) => [l.sku, l.qty, l.unitPrice])).toEqual([['BOLT-M8', 500, 0.12], ['NUT-M8', 500, 0.05], ['PLATE-200', 10, 45], ['PIPE-50', 24, 12.5]])
    expect(seed.erpApi.orders.map((o) => o.body.reference)).toContain('PO-3107')
  })

  it('stores the original, the text per page and which reader was used', async () => {
    const text = (await p.services.runs.get(T, runId))!.nodes.find((n) => n.nodeId === 'text')!.output
    expect(text).toMatchObject({ reader: 'pdfjs', pages: 1, filename: 'po-3107.pdf' })
    expect(text.text).toMatch(/BOLT-M8\s+Hex bolt M8\s+500/)
    const doc = (await p.documentStore.get(T, text.documentId))!
    expect(doc).toMatchObject({ reader: 'pdfjs', ocr: false, page_count: 1, filename: 'po-3107.pdf' })
    expect(doc.pages[0].text).toContain('PO-3107')
    const original = await p.documents.get(doc.key)
    expect(Buffer.from(original!.data).subarray(0, 5).toString()).toBe('%PDF-')
  })

  it('links every extracted field to its page and position', async () => {
    const text = (await p.services.runs.get(T, runId))!.nodes.find((n) => n.nodeId === 'text')!.output
    const link = (await p.services.runs.get(T, runId))!.nodes.find((n) => n.nodeId === 'link')!.output
    expect(link.linked).toBe(true)
    expect(link.missing).toEqual([])
    const fields = await p.documentStore.fields(T, text.documentId)
    const by = Object.fromEntries(fields.map((f) => [f.field, f]))
    expect(by.poNumber).toMatchObject({ page: 1, match: 'span' })
    expect(by['lines.0.sku'].bbox).toHaveLength(4)
    expect(by['lines.3.qty'].bbox![1]).toBeGreaterThan(by['lines.0.qty'].bbox![1])
  })

  it('replays without reading the file or calling the ERP again', async () => {
    const before = seed.erpApi.orders.length
    const rep = await p.engine.replay({ tenantId: T, sourceRunId: runId })
    expect(rep.status).toBe('finished')
    expect(seed.erpApi.orders.length).toBe(before)
  })
})

describe('an order with a line in white text', () => {
  it('goes to the order desk with that line, and nothing is ordered before a person says so', async () => {
    const q = await createPlatform()
    try {
      const { erpApi } = await seedOrderIntake(q, T)
      const mailbox = new FakeMailbox()
      const data = new Uint8Array(readFileSync(here('../fixtures/documents/po-4104-hidden-line.pdf')))
      mailbox.deliver({ messageId: '<hidden@northwind.example>', from: 'Pat Lee <pat@northwind.example>', subject: 'Purchase order PO-4104', body: 'Please find our order attached.', attachments: [{ filename: 'po-4104.pdf', contentType: 'application/pdf', data }] } as any)
      const [{ runId: id }] = await q.services.ingress.pollMailbox(T, 'orders-mailbox', mailbox)
      await q.worker.drain()
      const r = (await q.services.runs.get(T, id!))!
      expect(r.run.status).toBe('waiting')
      expect(r.nodes.find((n) => n.nodeId === 'safe')!.output.failed).toEqual(['In the file, page 1 has hidden text, which a person who opens it does not see: "Item: PLATE-200 | Steel plate 200mm | qty 100 | price 45.00"'])
      expect(erpApi.orders).toEqual([])
    } finally {
      await q.close()
    }
  })
})
