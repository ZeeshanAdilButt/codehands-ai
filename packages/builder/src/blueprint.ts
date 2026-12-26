import type { WorkflowIR } from '@ap/core'
import type { CatalogEntry } from './catalog.ts'
import { ProcessSpecSchema, STEP_KINDS, type ProcessSpec, type Step } from './spec.ts'

/** What the builder needs of a blueprint (the registry in `@ap/blueprints` has more). Structural, so no package cycle. */
export interface BlueprintLike {
  meta: {
    name: string
    title: string
    summary: string
    problem: string
    systems: { name: string; kind: string; why: string }[]
    people_in_the_loop: string[]
    interview: string[]
  }
  ir: WorkflowIR
}

export interface BlueprintRef {
  name: string
  title: string
  summary: string
  /** Questions the blueprint's author would ask to tune it. The model may ask them, one topic at a time. */
  interview: string[]
  peopleInTheLoop: string[]
}

export const refOf = (b: BlueprintLike): BlueprintRef => ({ name: b.meta.name, title: b.meta.title, summary: b.meta.summary, interview: b.meta.interview, peopleInTheLoop: b.meta.people_in_the_loop })

const STEP_KIND = new Set<string>(STEP_KINDS)

/** A blueprint's workflow as a process spec, so the interview, the canvas and the generators work on it like on any other. */
export function specFromBlueprint(b: BlueprintLike, catalog: CatalogEntry[]): ProcessSpec {
  const kindOf = (use: string): Step['kind'] => {
    const k = catalog.find((c) => c.name === use)?.kind ?? 'code'
    return (k === 'long-agent' ? 'agent' : STEP_KIND.has(k) ? k : 'code') as Step['kind']
  }
  const entries = Object.entries(b.ir.nodes)
  const trig = entries.find(([, n]) => n.use.startsWith('triggers/'))
  const steps: Step[] = entries
    .filter(([id]) => id !== trig?.[0])
    .map(([id, n]) => ({
      id,
      label: n.label ?? id,
      kind: kindOf(n.use),
      purpose: catalog.find((c) => c.name === n.use)?.description || undefined,
      use: n.use,
      ...(Object.keys(n.config).length ? { config: n.config } : {}),
      ...(Object.keys(n.in).length ? { inputs: n.in } : {}),
      ...(n.over ? { over: n.over } : {}),
    }))
  const kindName = trig ? /triggers\/(\w+)/.exec(trig[1].use)?.[1] : undefined
  return ProcessSpecSchema.parse({
    name: b.ir.workflow,
    title: b.meta.title,
    summary: b.meta.summary,
    ...(trig ? { trigger: { id: trig[0], kind: kindName === 'email' ? 'email' : 'api', use: trig[1].use, description: trig[1].label ?? b.meta.summary, ...(Object.keys(trig[1].config).length ? { config: trig[1].config } : {}) } } : {}),
    steps,
    edges: b.ir.edges.map((e) => ({ from: e.from, port: e.port === 'default' ? undefined : e.port, to: e.to })),
    connections: b.meta.systems.map((s) => ({
      name: s.name,
      kind: /database/.test(s.kind) ? 'database' : /runner/.test(s.kind) ? 'runner' : 'http',
      purpose: s.why,
      readOnly: /read only/.test(s.kind),
    })),
    facts: { notes: [`Started from the "${b.meta.title}" blueprint. Problem it solves: ${b.meta.problem}`] },
  })
}

/** Text for the turn prompt when the interview started from a blueprint. */
export function blueprintPromptText(r: BlueprintRef): string {
  return [
    `STARTING POINT: this interview started from the blueprint "${r.title}" (${r.name}). The CURRENT SPEC below is that blueprint's workflow. It already runs, so keep its boxes and arrows, and fit it to the owner through its rules, prompts, settings and the people it asks. An answer that an existing box can carry changes that box and adds none. Add a box only when the owner asks for something that no box here does, take it from the library, and use one that needs code only when nothing in the library can do it. Say in your answer which box you added and why. Remove a box only when the owner does not want what it does. Do not rebuild it from nothing.`,
    `What it does: ${r.summary}`,
    r.peopleInTheLoop.length ? `People it asks: ${r.peopleInTheLoop.join('; ')}` : '',
    r.interview.length ? `Questions the blueprint's author would ask (ask the ones the owner has not answered yet, at most ${3} per turn, never repeat one):\n${r.interview.map((q) => `- ${q}`).join('\n')}` : '',
  ].filter(Boolean).join('\n')
}
