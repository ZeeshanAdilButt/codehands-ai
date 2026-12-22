import type { ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addFakeApi } from '../_kit.ts'
import extractFields from './components/extract-fields.ts'
import storeRecord from './components/store-record.ts'

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Plays a model that sorts documents and reads "Label: value" lines. A date missing from the labelled lines is only
 * found, in a "Dated:" footer, once the box says to look again.
 */
export function documentModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  const text = req.prompt
  if (key === 'doc.kind') {
    const body = text.split('Text:\n')[1] ?? ''
    if (/agreement|contract/i.test(body) && /parties/i.test(body)) return { label: 'contract', reason: 'names parties and an agreement' }
    if (/application form|applicant/i.test(body)) return { label: 'form', reason: 'an application form' }
    return { label: 'other', reason: 'not a contract or a form' }
  }
  if (key === 'extract-fields.main') {
    const told = /Look again/.test(text)
    const specs = JSON.parse(/Fields:\n(\[[\s\S]*?\n\])\n\nDocument/.exec(text)?.[1] ?? '[]') as { name: string; label?: string; type: string }[]
    const doc = /<document>\n([\s\S]*?)\n<\/document>/.exec(text)?.[1] ?? ''
    const fields: Record<string, string | null> = {}
    let found = 0
    for (const s of specs) {
      const label = s.label ?? s.name
      let v = new RegExp(`^\\s*${escapeRe(label)}\\s*:\\s*(.+)$`, 'im').exec(doc)?.[1]?.trim() ?? null
      if (v === null && told && s.type === 'date') v = /^\s*(?:Dated|Signed on)\s*:\s*(\S+)/im.exec(doc)?.[1] ?? null
      fields[s.name] = v
      if (v !== null) found++
    }
    return { fields, confidence: Math.max(0, 0.95 - 0.1 * (specs.length - found)) }
  }
  return { error: 'the demo model does not know this prompt' }
}

export default defineBlueprint(import.meta.url, {
  components: [extractFields, storeRecord],
  fakeModel: documentModel,
  async setup(p, tenantId) {
    const records = await addFakeApi(p, tenantId, 'records', 'REC')
    return { records }
  },
})
