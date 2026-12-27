import type { ModelFile } from './index.ts'

/** The most that goes with one question. Claude takes 32 MB per request, and a file grows by a third on its way there. */
export const MAX_MODEL_FILE_BYTES = 20 * 1024 * 1024

const starts = (d: Uint8Array, text: string, at = 0) => [...text].every((c, i) => d[at + i] === c.charCodeAt(0))

/** What a file is by its first bytes. A mail program can name it wrongly, and Claude refuses a picture with the wrong type. */
function typeOf(d: Uint8Array): string | undefined {
  if (starts(d, '%PDF')) return 'application/pdf'
  if (starts(d, '\x89PNG')) return 'image/png'
  if (starts(d, '\xff\xd8\xff')) return 'image/jpeg'
  if (starts(d, 'GIF8')) return 'image/gif'
  if (starts(d, 'RIFF') && starts(d, 'WEBP', 8)) return 'image/webp'
  return undefined
}

/** The files as Claude takes them, over the API and in Claude Code alike. They stand before the question. */
export function claudeFileBlocks(files: ModelFile[]): Record<string, unknown>[] {
  return files.map((f) => {
    if (!f.data) throw new Error(`${f.filename} was not loaded, so the model cannot read it.`)
    const type = typeOf(f.data)
    if (!type) throw new Error(`${f.filename} is not a PDF, PNG, JPEG, GIF or WebP file, so the model cannot read it.`)
    return { type: type === 'application/pdf' ? 'document' : 'image', source: { type: 'base64', media_type: type, data: Buffer.from(f.data).toString('base64') } }
  })
}
