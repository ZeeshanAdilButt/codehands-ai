import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DoclingReader, ReaderChain, PdfJsReader } from '@ap/documents'

// Runs only where Docling is installed: set DOCLING_PYTHON to a Python that can `import docling`
// (and DOCLING_HF_HOME for the model folder). Without it these tests are skipped, not faked.
const python = process.env.DOCLING_PYTHON
const fx = (n: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`../../../fixtures/documents/${n}`, import.meta.url))))

describe.skipIf(!python)('Docling reader (real install)', () => {
  const docling = new DoclingReader({ python: python!, env: process.env.DOCLING_HF_HOME ? { HF_HOME: process.env.DOCLING_HF_HOME } : undefined, timeoutMs: 900_000 })

  it('reads the PDF order with layout, and its boxes agree with the pdf.js reader', async () => {
    const input = { data: fx('po-3107.pdf'), filename: 'po-3107.pdf', contentType: 'application/pdf' }
    expect(await docling.available()).toBe(true)
    const d = await docling.read(input)
    expect(d.reader).toBe('docling')
    expect(d.pages).toHaveLength(1)
    expect(d.pages[0].text).toContain('PO-3107')
    expect(d.pages[0].text).toMatch(/BOLT-M8/)
    const j = await new PdfJsReader().read(input)
    const dq = d.pages[0].blocks.find((b) => b.text.includes('PLATE-200'))!
    const jq = j.pages[0].blocks.find((b) => b.text === 'PLATE-200')!
    expect(Math.abs(dq.bbox![1] - jq.bbox![1])).toBeLessThan(12) // same row, within a few points
  }, 900_000)

  it('OCRs a scanned image of the order', async () => {
    const d = await docling.read({ data: fx('po-3107-scan.jpg'), filename: 'po-3107-scan.jpg', contentType: 'image/jpeg' })
    expect(d.ocr).toBe(true)
    const text = d.pages.map((p) => p.text).join('\n')
    expect(text).toMatch(/PO-?3107/)
    expect(text).toMatch(/BOLT-?M8/)
    expect(text).toMatch(/Northwind/i)
  }, 900_000)
})
