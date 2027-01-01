// pdf.js reads files in a worker of its own, which it starts from an address. This code runs in a worker already, so it gets the reader itself.
// @ts-expect-error the file has no types
import * as reader from 'pdfjs-dist/legacy/build/pdf.worker.mjs'

;(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = reader
export * from 'pdfjs-dist/legacy/build/pdf.mjs'
