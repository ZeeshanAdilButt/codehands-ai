import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { FakeMailbox } from '@ap/adapters'
import { createApp, createPlatform, seedOrderIntake, type Platform } from '@ap/control-api'
import { EmailChannel, mailHttp, ReviewDispatcher } from '@ap/connectors'

const T = 'demo-shop'
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
let p: Platform
let seed: Awaited<ReturnType<typeof seedOrderIntake>>
let runId: string

beforeAll(async () => {
  p = await createPlatform()
  seed = await seedOrderIntake(p, T, { workflowFile: here('../workflows/order-intake-documents/workflow.yaml') })
  await p.root.forTenant(T).query('insert into recording_policies (tenant_id, policy) values ($1, $2::jsonb)', [T, JSON.stringify({ disabled: ['email', 'gmail', 'phone'] })])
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

describe('answering a review from an email link through the control API', () => {
  it('serves the confirm page on GET and answers on POST', async () => {
    const q = await createPlatform({ worker: { retryInMs: 0 } })
    const s = await seedOrderIntake(q, 'acme')
    await q.root.forTenant('acme').query('insert into recording_policies (tenant_id, policy) values ($1, $2::jsonb)', ['acme', JSON.stringify({ disabled: ['email', 'gmail'] })])
    const mailbox = new FakeMailbox()
    mailbox.deliver(JSON.parse(readFileSync(here('../blueprints/order-intake/fixtures/02-unknown-product.json'), 'utf8')))
    const got = await q.services.ingress.pollMailbox('acme', 'orders-mailbox', mailbox)
    await q.worker.drain()
    expect((await q.services.runs.get('acme', got[0].runId))!.run.status).toBe('waiting')
    const sent: any[] = []
    const dispatcher = new ReviewDispatcher({
      root: q.root, answer: (t, r, a) => q.services.runs.answerReview(t, r, a), linkSecret: 'k', baseUrl: 'https://api.jiffy.test',
      channels: [new EmailChannel(mailHttp({ mailer: { sendMail: async (m: any) => (sent.push(m), {}) } as any }))],
    })
    await dispatcher.setRoute('acme', { name: 'desk', steps: [{ afterMinutes: 0, kind: 'ask', channel: 'email', to: 'desk@acme.test' }] })
    await dispatcher.tick('acme')
    const path = new URL(/(https:\/\/api\.jiffy\.test\/hr\/\S+)\/reject/.exec(sent[0].text)![1]).pathname
    const app = createApp(q, { humans: { dispatcher } })
    const page = await app.request(`${path}/reject`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<form method="post"')
    expect((await q.services.runs.get('acme', got[0].runId))!.reviews[0].status).toBe('asked')
    const post = await app.request(`${path}/reject`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ by: 'sam@acme.test', comment: 'wrong product' }).toString() })
    expect(post.status).toBe(200)
    await q.worker.drain()
    const after = (await q.services.runs.get('acme', got[0].runId))!
    expect(after.reviews[0]).toMatchObject({ status: 'answered', answeredBy: 'email:sam@acme.test' })
    expect(after.run.status).toBe('finished')
    expect(s.erpApi.orders).toHaveLength(0) // rejected: nothing was created
    // the console's own API key is not needed for the link, and does not open anything else
    expect((await app.request('/v1/runs', { headers: {} })).status).toBe(401)
    await q.close()
  })
})
