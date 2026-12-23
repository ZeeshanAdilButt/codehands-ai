import { FatalError } from '@ap/core'
import type { Tool } from '@ap/ports'
import type { DocumentStore } from './store.ts'

const dec = new TextDecoder()

/**
 * The document tools. `convert-to-text` keeps its name and its `{ text }` answer, so existing workflows and recorded
 * runs keep working; it now also reads PDF, Word, Excel and (with Docling) scans, stores the pages and returns
 * `documentId`, `reader`, `pages` and `warnings`. Plain text, CSV and HTML are read inline as before.
 *
 * The tenant is the one the box runs for (`scope`), never a value the model or the input supplies.
 */
export function createDocumentTools(store: DocumentStore): Tool[] {
  const convert: Tool = {
    name: 'convert-to-text',
    description: 'Turns a stored file into text. Reads PDF, Word, Excel and plain text; scans and images when OCR (Docling) is set up. Keeps the pages and the reader used.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string', description: 'storage key of the file' }, contentType: { type: 'string' }, filename: { type: 'string' } }, required: ['ref'] },
    async call(input, { documents, scope, signal }) {
      const { ref, contentType, filename } = input as { ref: string; contentType?: string; filename?: string }
      const doc = await documents.get(ref)
      if (!doc) throw new Error(`file ${ref} not found`)
      const type = contentType ?? doc.contentType ?? ''
      if (type.startsWith('text/html')) {
        return { text: dec.decode(doc.data).replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim() }
      }
      if (type.startsWith('text/') || type === 'application/json' || type === 'application/csv') return { text: dec.decode(doc.data) }
      const r = await store.read({ tenantId: scope.tenantId, key: ref, filename, contentType: type, signal })
      return { text: r.text, documentId: r.documentId, reader: r.reader, ocr: r.ocr, pages: r.pages.length, warnings: r.warnings }
    },
  }
  const link: Tool = {
    name: 'link-fields',
    description: 'Finds where each extracted field sits in the pages of a read document and saves the links (page and position).',
    inputSchema: { type: 'object', properties: { documentId: { type: 'string' }, tenantId: { type: 'string' }, fields: { type: 'object' } }, required: ['documentId', 'fields'] },
    async call(input, { scope }) {
      const { documentId, tenantId, fields } = input as { documentId: string; tenantId?: string; fields: unknown }
      // the tenant is the one the box runs for; an input naming another tenant is refused, never followed
      if (tenantId !== undefined && tenantId !== scope.tenantId) throw new FatalError(`link-fields: tenant "${tenantId}" is not the tenant of this run`, 'storage_forbidden')
      const links = await store.linkFields({ tenantId: scope.tenantId, documentId, fields })
      return { links, found: links.filter((l) => l.match !== 'none').length, missing: links.filter((l) => l.match === 'none').map((l) => l.field) }
    },
  }
  return [convert, link]
}
