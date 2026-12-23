import { DoclingReader } from './docling.ts'
import { PureJsReader } from './readers.ts'
import { NoReaderError, isImage, type DocumentReader, type ReadInput, type ReadResult } from './types.ts'

/**
 * The seam. Docling first when it is set up (layout, tables, OCR), the pure JavaScript reader as the fallback for text
 * PDFs, Word and Excel. If Docling is set up and fails on a file, the fallback is tried and the failure is kept as a
 * warning on the result, so the run still has text and the owner can see why the better reader did not run.
 * Scans and images have no fallback: they fail with a clear message instead of returning empty text.
 */
export class ReaderChain implements DocumentReader {
  name = 'chain'
  constructor(private o: { docling?: DoclingReader; fallback?: DocumentReader } = {}) {}

  private get fallback(): DocumentReader {
    return this.o.fallback ?? new PureJsReader()
  }

  canRead(ct: string, fn: string) {
    return !!this.o.docling?.canRead(ct, fn) || this.fallback.canRead(ct, fn)
  }

  async read(input: ReadInput): Promise<ReadResult> {
    const d = this.o.docling
    let why: string | undefined
    if (d && d.canRead(input.contentType, input.filename)) {
      if (await d.available()) {
        try {
          return await d.read(input)
        } catch (e: any) {
          input.signal?.throwIfAborted()
          why = String(e?.message ?? e)
        }
      } else why = 'docling is configured but not importable in that Python'
    }
    if (isImage(input.contentType, input.filename) && !this.fallback.canRead(input.contentType, input.filename)) {
      throw new NoReaderError(`${input.filename} is an image and needs OCR. ${why ?? 'Docling is not set up here (set DOCLING_PYTHON).'}`)
    }
    const r = await this.fallback.read(input)
    return why ? { ...r, warnings: [`docling did not run: ${why}`, ...r.warnings] } : r
  }

  /** From the environment: DOCLING_PYTHON (path to a Python with docling), DOCLING_TIMEOUT_MS, DOCLING_HF_HOME. */
  static fromEnv(env: Record<string, string | undefined> = process.env): ReaderChain {
    const python = env.DOCLING_PYTHON
    return new ReaderChain({
      docling: python ? new DoclingReader({ python, timeoutMs: env.DOCLING_TIMEOUT_MS ? Number(env.DOCLING_TIMEOUT_MS) : undefined, env: env.DOCLING_HF_HOME ? { HF_HOME: env.DOCLING_HF_HOME } : undefined }) : undefined,
    })
  }
}
