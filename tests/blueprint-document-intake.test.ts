import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import docs from '../blueprints/document-intake/index.ts'

let p: Platform
let fakes: Record<string, any>
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, docs, T, docs.cases.find((c) => c.name.startsWith(name))!)

beforeAll(async () => {
  p = await platformFor(docs)
  fakes = (await seedBlueprint(p, docs, T)).fakes
})
afterAll(() => p.close())

describe('document intake blueprint', () => {
  it('stores typed fields, not text, with a pointer to the original file', async () => {
    await run('a clean contract')
    const rec = fakes.records.at('/records').find((r: any) => r.body.sourceFile === 'contract-services.txt')
    expect(rec.body.fields).toEqual({ parties: 'Northwind Traders and Brightwave Studio', effectiveDate: '2026-03-01', termMonths: 12, autoRenewal: true, fee: 24000, governingLaw: 'England and Wales' })
    expect(rec.body.sourceRef).toMatch(/contract-services\.txt$/)
    // the original is still in storage
    expect(await p.documents.exists(rec.body.sourceRef)).toBe(true)
  })

  it('stores nothing for a document with a missing required field until a person answers', async () => {
    const before = fakes.records.records.length
    const r = await run('a contract with no fee')
    expect(r.status).toBe('waiting')
    expect(fakes.records.records.length).toBe(before)
  })

  it('stores what the back office filled in', async () => {
    await run('the back office fills the missing fee')
    const rec = fakes.records.at('/records').find((r: any) => r.body.sourceFile === 'contract-missing-fee.txt')
    expect(rec.body.fields.fee).toBe(18000)
  })

  it('looks again, naming the missing field, and finds the footer date', async () => {
    const r = await run('a date in the footer')
    const view = (await p.services.runs.get(T, r.runId))!
    expect(String(view.events.find((e) => e.type === 'node.retried' && e.nodeId === 'extract_contract')?.data.error)).toMatch(/effectiveDate/)
  })

  it('leaves a memo alone', async () => {
    const before = fakes.records.records.length
    await run('a document that is neither')
    expect(fakes.records.records.length).toBe(before)
  })
})
