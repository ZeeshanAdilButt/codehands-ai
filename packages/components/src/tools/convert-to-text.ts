import type { Tool } from '@ap/ports'

const dec = new TextDecoder()

export const convertToText: Tool = {
  name: 'convert-to-text',
  description: 'Turns a stored file into text. Plain text, CSV and HTML are read; PDF and images are not supported yet.',
  async call(input, { documents }) {
    const { ref, contentType } = input as { ref: string; contentType?: string }
    const doc = await documents.get(ref)
    if (!doc) throw new Error(`file ${ref} not found`)
    const type = contentType ?? doc.contentType ?? ''
    if (type.startsWith('text/html')) {
      return { text: dec.decode(doc.data).replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim() }
    }
    if (type.startsWith('text/') || type === 'application/json' || type === 'application/csv') return { text: dec.decode(doc.data) }
    throw new Error(`no reader for ${type || 'unknown type'} yet (needs a PDF or OCR reader component)`)
  },
}

