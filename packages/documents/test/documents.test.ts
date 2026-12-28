import { describe, it, expect, vi } from 'vitest'

// pdf.js and exceljs load slowly the first time, and slower still on a busy machine
vi.setConfig({ testTimeout: 240000 })
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createPgliteDatabase, MemoryDocuments, migrate } from '@ap/adapters'
import { DocumentStore, ReaderChain, PureJsReader, NoReaderError, applyDocumentMigrations, createDocumentTools, locateFields, flatten, DoclingReader } from '@ap/documents'

const fx = (n: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`../../../fixtures/documents/${n}`, import.meta.url))))
const reader = new PureJsReader()

describe('pure JavaScript reader', () => {
  it('reads a text PDF with its layout: columns stay apart, every item has a box', async () => {
    const r = await reader.read({ data: fx('po-3107.pdf'), filename: 'po-3107.pdf', contentType: 'application/pdf' })
    expect(r.reader).toBe('pdfjs')
    expect(r.ocr).toBe(false)
    expect(r.pages).toHaveLength(1)
    const p = r.pages[0]
    expect(p.width).toBeCloseTo(595.28, 0)
    expect(p.text).toContain('PURCHASE ORDER')
    expect(p.text).toMatch(/PO number:\s+PO-3107/)
    const row = p.text.split('\n').find((l) => l.startsWith('BOLT-M8'))!
    expect(row).toMatch(/^BOLT-M8\s{2,}Hex bolt M8\s{2,}500\s{2,}0\.12\s{2,}60\.00$/)
    const qty = p.blocks.filter((b) => b.text === '500')
    expect(qty).toHaveLength(2)
    expect(qty[0].bbox![1]).toBeLessThan(qty[1].bbox![1]) // reading order, top first
    expect(qty[0].bbox![2]).toBeGreaterThan(qty[0].bbox![0])
    expect(r.warnings).toEqual([])
  })

  it('reads Word: paragraphs and table text', async () => {
    const r = await reader.read({ data: fx('po-3107.docx'), filename: 'po-3107.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
    expect(r.reader).toBe('mammoth')
    expect(r.pages[0].text).toContain('PO number: PO-3107')
    expect(r.pages[0].text).toContain('BOLT-M8')
    expect(r.warnings[0]).toMatch(/no fixed pages/)
  })

  it('reads Excel: one page per sheet, cells with addresses', async () => {
    const r = await reader.read({ data: fx('po-3107.xlsx'), filename: 'po-3107.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    expect(r.reader).toBe('exceljs')
    expect(r.pages.map((p) => p.label)).toEqual(['Order', 'Notes'])
    expect(r.pages[0].text).toContain('BOLT-M8\tHex bolt M8\t500\t0.12')
    expect(r.pages[0].blocks.find((b) => b.text === 'PO-3107')!.cell).toBe('B1')
  })

  it('refuses a scan or an image with a clear message instead of returning empty text', async () => {
    await expect(reader.read({ data: new Uint8Array([1, 2, 3]), filename: 'scan.png', contentType: 'image/png' })).rejects.toBeInstanceOf(NoReaderError)
    await expect(new ReaderChain().read({ data: new Uint8Array([1]), filename: 'scan.jpg', contentType: 'image/jpeg' })).rejects.toThrow(/OCR/)
  })

  it('warns about a PDF page with no text layer', async () => {
    const { PDFDocument } = await import('pdf-lib')
    const d = await PDFDocument.create()
    d.addPage([200, 200])
    const r = await reader.read({ data: await d.save(), filename: 'blank.pdf', contentType: 'application/pdf' })
    expect(r.warnings[0]).toMatch(/no text layer/)
  })
})

describe('reader chain', () => {
  it('uses the fallback and says why when Docling is set up but not importable', async () => {
    const docling = new DoclingReader({ python: 'definitely-not-python' })
    const r = await new ReaderChain({ docling }).read({ data: fx('po-3107.pdf'), filename: 'po-3107.pdf', contentType: 'application/pdf' })
    expect(r.reader).toBe('pdfjs')
    expect(r.warnings[0]).toMatch(/docling did not run/)
  })
  it('uses Docling first when it is available, and records the reader', async () => {
    const fake = new DoclingReader({ python: 'unused' })
    fake.available = async () => true
    fake.read = async () => ({ reader: 'docling', ocr: true, pages: [{ number: 1, text: 'scanned', blocks: [] }], warnings: [] })
    const r = await new ReaderChain({ docling: fake }).read({ data: new Uint8Array([1]), filename: 'scan.jpg', contentType: 'image/jpeg' })
    expect(r).toMatchObject({ reader: 'docling', ocr: true })
  })
  it('has no Docling without DOCLING_PYTHON', async () => {
    const r = await ReaderChain.fromEnv({}).read({ data: fx('po-3107.pdf'), filename: 'po-3107.pdf', contentType: 'application/pdf' })
    expect(r.warnings).toEqual([])
  })
})

async function store() {
  const root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  const documents = new MemoryDocuments()
  await root.query("insert into tenants (id, name) values ('t1', 'T1') on conflict do nothing")
  return { root, documents, s: new DocumentStore({ root, documents, reader }) }
}

describe('document store', () => {
  it('keeps the original, the text per page and the reader used, and reads the same bytes once', async () => {
    const { root, documents, s } = await store()
    await documents.put('t1/mail/abc/po-3107.pdf', fx('po-3107.pdf'), { contentType: 'application/pdf' })
    const a = await s.read({ tenantId: 't1', key: 't1/mail/abc/po-3107.pdf', filename: 'po-3107.pdf', contentType: 'application/pdf' })
    expect(a).toMatchObject({ reader: 'pdfjs', cached: false })
    expect(a.pages).toHaveLength(1)
    expect((await documents.get('t1/mail/abc/po-3107.pdf'))!.data.byteLength).toBeGreaterThan(1000) // the original is still there
    const b = await s.read({ tenantId: 't1', key: 't1/mail/abc/po-3107.pdf' })
    expect(b).toMatchObject({ documentId: a.documentId, cached: true, reader: 'pdfjs' })
    const row = (await root.forTenant('t1').query('select reader, page_count, sha256 from document_reads'))[0]
    expect(row).toMatchObject({ reader: 'pdfjs', page_count: 1 })
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/)
    await root.close()
  })

  it('checks a PDF for hidden text once when it was read by a version that did not look for it', async () => {
    const { root, documents, s } = await store()
    const at = { tenantId: 't1', key: 't1/mail/abc/po.pdf' }
    await documents.put(at.key, fx('po-4104-hidden-line.pdf'), { contentType: 'application/pdf' })
    const first = await s.read(at)
    await root.forTenant('t1').query(`update document_reads set warnings = '[]', reader_version = '6.5.438'`)
    const again = await s.read(at)
    expect(again.warnings).toEqual([expect.stringContaining('hidden text')])
    expect(again).toMatchObject({ documentId: first.documentId, text: first.text })
    const read = vi.spyOn(reader, 'read')
    expect((await s.read(at)).warnings).toEqual(again.warnings)
    expect(read).not.toHaveBeenCalled()
    read.mockRestore()
    await root.close()
  })

  it('links extracted fields to page and position, each line to its own place, and flags what is not in the document', async () => {
    const { root, documents, s } = await store()
    await documents.put('t1/mail/abc/po.pdf', fx('po-3107.pdf'), { contentType: 'application/pdf' })
    const d = await s.read({ tenantId: 't1', key: 't1/mail/abc/po.pdf' })
    const order = {
      customerName: 'Northwind Traders',
      poNumber: 'PO-3107',
      currency: 'USD',
      lines: [
        { sku: 'BOLT-M8', description: 'Hex bolt M8', qty: 500, unitPrice: 0.12 },
        { sku: 'NUT-M8', description: 'Hex nut M8', qty: 500, unitPrice: 0.05 },
        { sku: 'PLATE-200', description: 'Steel plate 200mm', qty: 10, unitPrice: 45 },
      ],
      notes: 'rush delivery please',
    }
    const links = await s.linkFields({ tenantId: 't1', documentId: d.documentId, fields: order })
    const by = Object.fromEntries(links.map((l) => [l.field, l]))
    expect(by.poNumber).toMatchObject({ match: 'span', page: 1 })
    expect(by['lines.0.sku'].match).toBe('span')
    expect(by['lines.0.qty'].bbox![1]).toBeCloseTo(by['lines.0.sku'].bbox![1], -1) // same row as its SKU
    expect(by['lines.1.qty'].bbox![1]).toBeGreaterThan(by['lines.0.qty'].bbox![1]) // the second 500 is the second row
    expect(by['lines.2.unitPrice'].match).toBe('span') // 45 is printed as 45.00
    expect(by.notes.match).toBe('none')
    expect(by.currency.match).not.toBe('none')
    const saved = await s.fields('t1', d.documentId)
    expect(saved.find((f) => f.field === 'lines.1.qty')!.bbox).toEqual(by['lines.1.qty'].bbox)
    // running it again replaces the rows, it does not add
    await s.linkFields({ tenantId: 't1', documentId: d.documentId, fields: order })
    expect((await s.fields('t1', d.documentId)).length).toBe(links.length)
    await root.close()
  })

  it('links spreadsheet fields to cells', async () => {
    const { root, documents, s } = await store()
    await documents.put('t1/mail/x/po.xlsx', fx('po-3107.xlsx'), { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    const d = await s.read({ tenantId: 't1', key: 't1/mail/x/po.xlsx' })
    const links = await s.linkFields({ tenantId: 't1', documentId: d.documentId, fields: { poNumber: 'PO-3107', qty: 10 } })
    expect(links.find((l) => l.field === 'poNumber')!.cell).toBe('B1')
    expect(links.find((l) => l.field === 'qty')!.cell).toBe('C7')
    await root.close()
  })

  it('tools: convert-to-text keeps plain text inline and reads a PDF into pages; link-fields reports what is missing', async () => {
    const { root, documents, s } = await store()
    const [convert, link] = createDocumentTools(s)
    await documents.put('t1/mail/m/a.txt', 'hello', { contentType: 'text/plain' })
    await documents.put('t1/mail/m/a.pdf', fx('po-3107.pdf'), { contentType: 'application/pdf' })
    expect(await convert.call({ ref: 't1/mail/m/a.txt', contentType: 'text/plain' }, { documents, scope: { tenantId: 't1', workflow: 'w', nodeId: 'n' } })).toEqual({ text: 'hello' })
    const r: any = await convert.call({ ref: 't1/mail/m/a.pdf', contentType: 'application/pdf', filename: 'a.pdf' }, { documents, scope: { tenantId: 't1', workflow: 'w', nodeId: 'n' } })
    expect(r).toMatchObject({ reader: 'pdfjs', pages: 1, ocr: false })
    expect(r.text).toContain('PO-3107')
    const l: any = await link.call({ documentId: r.documentId, tenantId: 't1', fields: { poNumber: 'PO-3107', ghost: 'not here' } }, { documents, scope: { tenantId: 't1', workflow: 'w', nodeId: 'n' } })
    expect(l.missing).toEqual(['ghost'])
    expect(l.found).toBe(1)
    await root.close()
  })
})

describe('field matching helpers', () => {
  it('flattens nested fields into paths', () => {
    expect(flatten({ a: 1, b: { c: ['x', 'y'] }, d: null })).toEqual([{ path: 'a', value: '1' }, { path: 'b.c.0', value: 'x' }, { path: 'b.c.1', value: 'y' }])
  })
  it('prefers an unused place and does not reuse one', () => {
    const pages = [{ number: 1, text: '', blocks: [{ text: '5', line: 0 }, { text: '5', line: 1 }] }]
    const l = locateFields(pages, [{ path: 'lines.0.qty', value: '5' }, { path: 'lines.1.qty', value: '5' }, { path: 'lines.2.qty', value: '5' }])
    expect(l.map((x) => x.match)).toEqual(['span', 'span', 'span']) // the third reuses a block rather than claiming nothing
  })
})
