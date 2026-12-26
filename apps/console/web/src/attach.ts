/** The files whose content is text already. They stand in the input as text, so a person can read them in a test case. */
const TEXT: Record<string, string> = { txt: 'text/plain', csv: 'text/csv', html: 'text/html', htm: 'text/html' }
/** The other files a workflow can read. Their bytes would be damaged as text, so they go as base64. */
const BYTES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}
export const ATTACH_ACCEPT = Object.keys({ ...TEXT, ...BYTES }).map((x) => `.${x}`).join(',')
/** A bigger file comes through the mailbox. */
export const ATTACH_MAX = 5_000_000

export interface Attachment { filename: string; contentType: string; encoding?: 'base64'; data: string }

/** An attachment the way a sample gives it. The type goes by the name: a browser calls a CSV whatever the computer opens it with. */
export function asAttachment(filename: string, content: Uint8Array): Attachment | undefined {
  const ending = /\.([a-z]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? ''
  if (TEXT[ending]) return { filename, contentType: TEXT[ending], data: new TextDecoder().decode(content) }
  if (!BYTES[ending]) return undefined
  let raw = ''
  for (let i = 0; i < content.length; i += 0x8000) raw += String.fromCharCode(...content.subarray(i, i + 0x8000))
  return { filename, contentType: BYTES[ending], encoding: 'base64', data: btoa(raw) }
}
