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

export function catalogText(entries: CatalogEntry[]): string {
  return entries
    .map((c) => {
      const ex = c.portsFromConfig ? (c.configFields.includes('classes') ? 'exits: one per entry of config.classes' : 'exits: as the description says') : c.ports && c.ports.length > 1 ? `exits: ${c.ports.join(', ')}` : ''
      return [
        `- ${c.name} (${c.kind}): ${c.description}`,
        `    config: ${c.configFields.join(', ') || 'none'}`,
        `    input: ${c.inputFields.map((f) => `${f.name}: ${f.type}${f.required ? '' : '?'}`).join('; ') || 'none'}`,
        `    output: ${c.outputFields.map((f) => `${f.name}: ${f.type}`).join('; ') || 'none'}`,
        ...(ex ? [`    ${ex}`] : []),
      ].join('\n')
    })
    .join('\n')
}
