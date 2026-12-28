import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { FakeMailbox } from '@ap/adapters'
import { createPlatform, seedOrderIntake, loadEmails, type Platform } from '@ap/control-api'

let p: Platform
let seed: Awaited<ReturnType<typeof seedOrderIntake>>
const T = 'demo-shop'
const byMsg: Record<string, string> = {}

beforeAll(async () => {
  p = await createPlatform()
  seed = await seedOrderIntake(p, T)
  const mailbox = new FakeMailbox()
  mailbox.deliver(...loadEmails())
  const got = await p.services.ingress.pollMailbox(T, 'orders-mailbox', mailbox)
  for (const g of got) byMsg[g.messageId] = g.runId
  await p.worker.drain()
})
afterAll(() => p.close())

const status = async (id: string) => (await p.services.runs.get(T, byMsg[id]))!.run.status

describe('order intake end to end (fake model, fake ERP)', () => {
  it('starts one run per email', () => {
    expect(Object.keys(byMsg)).toHaveLength(6)
  })

  it('creates the clean order without a person', async () => {
    expect(await status('<m1001@northwind.example>')).toBe('finished')
    const r = (await p.services.runs.get(T, byMsg['<m1001@northwind.example>']))!
    expect(r.nodes.map((n) => n.nodeId)).toEqual(['email', 'kind', 'text', 'read', 'verify', 'safe', 'numbered', 'seen', 'create'])
    expect(seed.erpApi.orders.some((o) => o.body.reference === 'PO-1042')).toBe(true)
  })

  it('pauses on the unknown product and the big order, waiting for a person', async () => {
    expect(await status('<m1002@contoso.example>')).toBe('waiting')
    expect(await status('<m1003@fabrikam.example>')).toBe('waiting')
    const open = await p.services.runs.openReviews(T)
    expect(open.map((r) => r.nodeId)).toEqual(['desk', 'desk'])
    const lines = open.flatMap((r) => (r.data as { lines: { sku?: string; found: boolean; priceOk: boolean }[] }).lines)
    expect(lines.find((l) => l.sku === 'WIDGET-9')).toMatchObject({ found: false, priceOk: false })
  })

  it('answers an inquiry without creating anything', async () => {
    expect(await status('<m1004@northwind.example>')).toBe('finished')
    const r = (await p.services.runs.get(T, byMsg['<m1004@northwind.example>']))!
    expect(r.nodes.map((n) => n.nodeId)).toEqual(['email', 'kind'])
  })

  it('retries a messy sheet with feedback', async () => {
    expect(await status('<m1005@northwind.example>')).toBe('finished')
    const r = (await p.services.runs.get(T, byMsg['<m1005@northwind.example>']))!
    expect(r.events.some((e) => e.type === 'node.retried' && e.nodeId === 'read')).toBe(true)
    expect(r.nodes.find((n) => n.nodeId === 'read')!.output.lines[0].qty).toBe(20)
  })

  it('runs the loop once per attachment', async () => {
    expect(await status('<m1006@contoso.example>')).toBe('finished')
    const r = (await p.services.runs.get(T, byMsg['<m1006@contoso.example>']))!
    expect(r.nodes.filter((n) => n.nodeId === 'create')).toHaveLength(2)
    expect(seed.erpApi.orders.filter((o) => ['PO-2301', 'PO-2302'].includes(o.body.reference))).toHaveLength(2)
  })
})
