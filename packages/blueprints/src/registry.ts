import { ComponentRegistry, type ComponentDef } from '@ap/core'
import type { Blueprint } from './types.ts'

export interface SearchQuery {
  /** Free words: what the owner says they need ("match supplier invoices to purchase orders"). */
  text?: string
  /** A kind of business ("wholesale"). */
  businessType?: string
  /** Library ids; a blueprint must use all of them ("agents/read-invoice"). A folder name such as "reviews" matches every component in that folder. */
  uses?: string[]
}

export interface SearchHit {
  blueprint: Blueprint
  score: number
  why: string[]
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'our', 'are', 'was', 'have', 'into', 'out', 'new', 'all', 'any', 'can', 'get', 'how', 'who', 'what', 'when', 'them', 'they', 'their', 'your', 'you', 'its'])
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, (m) => (w.length - m.length >= 4 ? '' : m))
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem)

/** All blueprints, searchable by business type, by free text, and by the components they use. */
export class BlueprintRegistry {
  private map = new Map<string, Blueprint>()

  add(b: Blueprint): this {
    if (this.map.has(b.meta.name)) throw new Error(`blueprint already registered: ${b.meta.name}`)
    this.map.set(b.meta.name, b)
    return this
  }
  get(name: string): Blueprint | undefined {
    return this.map.get(name)
  }
  list(): Blueprint[] {
    return [...this.map.values()].sort((a, b) => a.meta.name.localeCompare(b.meta.name))
  }
  businessTypes(): string[] {
    return [...new Set(this.list().flatMap((b) => b.meta.business_types))].sort()
  }

  /**
   * Ranked blueprints. `businessType` and `uses` are filters; `text` ranks. With no query everything is returned in name order.
   * Used by the builder's interview to start from the closest blueprint.
   */
  search(q: SearchQuery = {}): SearchHit[] {
    const qw = q.text ? [...new Set(words(q.text))] : []
    const hits: SearchHit[] = []
    for (const b of this.list()) {
      const why: string[] = []
      let score = 0
      if (q.businessType) {
        const t = q.businessType.toLowerCase()
        if (!b.meta.business_types.some((x) => x.toLowerCase().includes(t) || t.includes(x.toLowerCase()))) continue
        score += 3
        why.push(`fits ${q.businessType}`)
      }
      if (q.uses?.length) {
        const ok = q.uses.every((u) => b.componentsUsed.some((c) => c === u || c.startsWith(u.endsWith('/') ? u : u + '/')))
        if (!ok) continue
        score += 2 * q.uses.length
        why.push(`uses ${q.uses.join(', ')}`)
      }
      if (qw.length) {
        const fields: [string, string, number][] = [
          ['title', b.meta.title, 4], ['summary', b.meta.summary, 2], ['problem', b.meta.problem, 2],
          ['tags', b.meta.tags.join(' '), 3], ['business types', b.meta.business_types.join(' '), 2], ['components', b.componentsUsed.join(' '), 1],
        ]
        const hitFields = new Set<string>()
        for (const w of qw) {
          for (const [label, text, weight] of fields) {
            if (words(text).includes(w)) {
              score += weight
              hitFields.add(label)
            }
          }
        }
        if (!hitFields.size) continue
        why.push(`matches ${[...hitFields].join(', ')}`)
      }
      hits.push({ blueprint: b, score, why })
    }
    return hits.sort((a, b) => b.score - a.score || a.blueprint.meta.name.localeCompare(b.blueprint.meta.name))
  }

  /** The single closest blueprint to what the owner described, or undefined when nothing matches. */
  closest(text: string, businessType?: string): SearchHit | undefined {
    return this.search({ text, businessType })[0] ?? (businessType ? this.search({ text })[0] : undefined)
  }

  /** The shared library plus every component the blueprints add, once each. */
  componentRegistry(shared: ComponentDef[]): ComponentRegistry {
    const r = new ComponentRegistry()
    for (const c of shared) r.register(c)
    for (const b of this.list()) for (const c of b.components) if (!r.has(c.name)) r.register(c)
    return r
  }
}
