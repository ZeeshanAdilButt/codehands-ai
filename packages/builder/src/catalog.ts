import type { ComponentRegistry } from '@ap/core'
import { toJson } from '@ap/runtime'

export interface CatalogEntry {
  name: string
  kind: string
  description: string
  ports: string[] | null
  portsFromConfig: boolean
  configFields: string[]
  inputFields: { name: string; type: string; required: boolean }[]
  outputFields: { name: string; type: string }[]
  prompts: string[]
  /** A box of the workspace's own client folders, not of the shared library. */
  own?: boolean
}

const typeOf = (s: any): string => {
  if (!s || typeof s !== 'object') return 'any'
  if (s.enum) return s.enum.map((x: unknown) => JSON.stringify(x)).join(' | ')
  if (s.type === 'array') return `list of ${typeOf(s.items)}`
  if (s.type === 'object' && s.properties) return `{ ${Object.keys(s.properties).join(', ')} }`
  if (Array.isArray(s.anyOf)) return s.anyOf.map(typeOf).join(' | ')
  return s.type ? String(s.type) : 'any'
}

/** A compact, readable list of the library, used in prompts and in the console's component picker. */
export function catalogOf(registry: ComponentRegistry): CatalogEntry[] {
  return registry.list().map((d) => {
    const inp: any = toJson(d.input, 'input')
    const out: any = toJson(d.output, 'output')
    const cfg: any = toJson(d.config, 'input')
    const ports = typeof d.ports === 'function' ? null : (d.ports ?? ['default'])
    return {
      name: d.name,
      ...(registry.owns(d.name) ? { own: true } : {}),
      kind: d.kind,
      description: d.description ?? '',
      ports,
      portsFromConfig: typeof d.ports === 'function',
      configFields: Object.keys(cfg.properties ?? {}),
      inputFields: Object.entries<any>(inp.properties ?? {}).map(([name, s]) => ({ name, type: typeOf(s), required: (inp.required ?? []).includes(name) })),
      outputFields: Object.entries<any>(out.properties ?? {}).map(([name, s]) => ({ name, type: typeOf(s) })),
      prompts: d.prompts ?? [],
    }
  })
}

/** When to reach for the pieces that have to do with documents and chat, one plain line each. */
export const WHEN_TO_USE: Record<string, string> = {
  'triggers/chat': 'only as the trigger of a workflow that is one turn of a conversation with an assistant (trigger kind "chat"). A process that starts from an email, a form or a schedule never uses it.',
  'agents/assistant': 'when a person asks in their own words and expects the answer in the same conversation. It goes right after the chat trigger and answers from the collections, tables and tools of its assistant.',
  'code/search-knowledge': 'when a process that is not a chat has to read what the owner\'s documents say, for example the rules a claim is checked against. Its passages go to the next box.',
}

/** The two tools a box that needs code may call for documents. They are tools, not boxes: they never stand in "use". */
export const KNOWLEDGE_TOOLS: Record<string, string> = {
  'search-knowledge': 'finds the passages of one collection that answer a question. Use it from a box that needs code when the library box code/search-knowledge does not fit, for example to search with several questions in one step.',
  'list-knowledge': 'lists the collections the step may read. Use it only when a box has to choose among collections while it runs, such as the ones of the customer of the run.',
}

export const knowledgeToolsText = (): string =>
  ['TOOLS FOR DOCUMENTS (a box that needs code calls them through ctx.tools.call; they are not boxes):', ...Object.entries(KNOWLEDGE_TOOLS).map(([name, when]) => `- ${name}: ${when}`)].join('\n')

export function catalogText(entries: CatalogEntry[]): string {
  return entries
    .map((c) => {
      const ex = c.portsFromConfig ? (c.configFields.includes('classes') ? 'exits: one per entry of config.classes' : 'exits: as the description says') : c.ports && c.ports.length > 1 ? `exits: ${c.ports.join(', ')}` : ''
      return [
        `- ${c.name} (${c.kind}): ${c.description}`,
        ...(WHEN_TO_USE[c.name] ? [`    use it: ${WHEN_TO_USE[c.name]}`] : []),
        `    config: ${c.configFields.join(', ') || 'none'}`,
        `    input: ${c.inputFields.map((f) => `${f.name}: ${f.type}${f.required ? '' : '?'}`).join('; ') || 'none'}`,
        `    output: ${c.outputFields.map((f) => `${f.name}: ${f.type}`).join('; ') || 'none'}`,
        ...(ex ? [`    ${ex}`] : []),
      ].join('\n')
    })
    .join('\n')
}
