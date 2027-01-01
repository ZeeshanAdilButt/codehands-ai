import type { Blueprint } from '@ap/blueprints'

/**
 * The blueprint as it applies to a workflow that runs under another name than the blueprint's own, as a second workflow
 * made from one blueprint does: the assistants that answer with the blueprint's workflow answer with this one, and the
 * collections that only that workflow may search are for this one. Under its own name the blueprint is given back as it is.
 */
export function blueprintUnder(bp: Blueprint, workflow: string): Blueprint {
  const own = bp.meta.name
  if (workflow === own) return bp
  const renamed = (name: string) => (name === own ? workflow : name)
  return {
    ...bp,
    assistants: bp.assistants.map((a) => ({ ...a, workflow: renamed(a.workflow) })),
    knowledge: bp.knowledge.map((k) => (k.access?.workflows ? { ...k, access: { ...k.access, workflows: k.access.workflows.map(renamed) } } : k)),
  }
}
