/** The files whose content is text already. A run started here carries a file as text, so a PDF or a Word file would be damaged. */
const TYPES: Record<string, string> = { txt: 'text/plain', csv: 'text/csv', html: 'text/html', htm: 'text/html' }
export const ATTACH_ACCEPT = Object.keys(TYPES).map((x) => `.${x}`).join(',')

/** An attachment the way a sample gives it, with the text in `data`. The type goes by the name: a browser calls a CSV whatever the computer opens it with. */
export function asAttachment(filename: string, text: string): { filename: string; contentType: string; data: string } | undefined {
  const contentType = TYPES[/\.([a-z]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? '']
  return contentType ? { filename, contentType, data: text } : undefined
}
