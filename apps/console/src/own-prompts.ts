import type { CatalogEntry, ProcessSpec } from '@ap/builder'
import { promptOf } from '@ap/builder'
import { defaultPrompts } from '@ap/components'

/** First texts of the prompts the library brings, for a step that gets a copy of its own. They name no trade. */
const LIBRARY: Record<string, string> = {
  ...defaultPrompts,
  'route.kind': ['You sort incoming messages. Classes: {{classes}}.', 'Subject: {{subject}}', 'Body:', '{{body}}', 'Reply with the class that fits.'].join('\n'),
}

export interface PromptUse {
  /** Prompts other workflows of the workspace use. */
  taken: Set<string>
  /** Prompts this workflow already uses: they keep their name, and with it their versions. */
  mine: Set<string>
  catalog: CatalogEntry[]
  /** First texts from the blueprint, by prompt. */
  texts?: Record<string, string>
}

/**
 * Prompts are kept by name for the whole workspace, so two workflows with a step "sort", or from one blueprint, would
 * change each other's. A step whose prompt another workflow uses gets a copy under the name of its own workflow.
 */
export function ownPrompts(spec: ProcessSpec, folder: string, use: PromptUse): ProcessSpec {
  return {
    ...spec,
    steps: spec.steps.map((s) => {
      const entry = use.catalog.find((e) => e.name === s.use)
      if (entry && !entry.configFields.includes('prompt')) return s
      const asked = promptOf(s, entry)
      const key = asked?.key ?? (entry?.prompts?.length === 1 ? entry.prompts[0] : undefined)
      if (!key || use.mine.has(key) || !use.taken.has(key)) return s
      const text = asked?.text || use.texts?.[key] || LIBRARY[key]
      return text ? { ...s, prompt: text, config: { ...s.config, prompt: `${folder}.${key}` } } : s
    }),
  }
}
