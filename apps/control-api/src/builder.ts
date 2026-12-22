import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { KIND_INFO, type ComponentRegistry, type WorkflowIR } from '@ap/core'
import { inferMissingContracts, toJson, type MissingContract } from '@ap/runtime'

/** Folder of a library id (`agents/read-order`) to the kind of box that lives there. */
const KIND_OF_FOLDER: Record<string, string> = Object.fromEntries(Object.entries(KIND_INFO).map(([kind, i]) => [i.folder, kind]))

export interface BuildJob {
  id: string
  workflow: string
  nodeId: string
  /** Library id the box points at, which does not exist yet. */
  use: string
  kind: string
  label?: string
  /** The contract, worked out from the wiring: what arrives, what later boxes read, and the box's config. */
  contract: {
    input: { field: string; from: string | null; schema: unknown }[]
    output: { path: string; neededBy: string; schema: unknown }[]
    config: Record<string, unknown>
  }
  /** Files the coding agent is expected to produce (nothing is written for it). */
  expectedFiles: string[]
  /** Existing components closest to this one, as style references. */
  closest: { name: string; kind: string; description?: string; why: string }[]
  /** Test case skeletons: one per downstream reader, to be filled from recorded examples later. */
  testCases: { name: string; note: string }[]
  status: 'prepared'
  note: string
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2))

/** The builder, stub version: lists boxes whose component does not exist and prepares one job for each. It never runs an AI coding agent. */
export function prepareBuildJobs(ir: WorkflowIR, registry: ComponentRegistry): BuildJob[] {
  const missing: MissingContract[] = inferMissingContracts(ir, registry)
  return missing.map((m) => {
    const folder = m.use.split('/')[0]
    const kind = KIND_OF_FOLDER[folder] ?? folder
    const mine = words(m.use + ' ' + (m.label ?? ''))
    const closest = registry
      .list()
      .map((c) => {
        const overlap = [...words(c.name + ' ' + (c.description ?? ''))].filter((w) => mine.has(w))
        const sameKind = c.kind === kind
        return { c, score: (sameKind ? 2 : 0) + overlap.length, why: [sameKind ? `same kind (${c.kind})` : '', overlap.length ? `shares: ${overlap.join(', ')}` : ''].filter(Boolean).join('; ') }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((x) => ({ name: x.c.name, kind: x.c.kind, description: x.c.description, why: x.why }))
    const name = m.use.split('/')[1]
    return {
      id: `${ir.workflow}.${m.nodeId}`,
      workflow: ir.workflow,
      nodeId: m.nodeId,
      use: m.use,
      kind,
      label: m.label,
      contract: { input: m.input, output: m.output, config: m.config },
      expectedFiles: [`components/${folder}/${name}/component.ts`, `components/${folder}/${name}/contract.ts`, `components/${folder}/${name}/tests/cases.yaml`, `components/${folder}/${name}/README.md`],
      closest,
      testCases: m.output.map((o) => ({ name: `provides ${o.path} for ${o.neededBy}`, note: 'fill with a recorded example once one exists' })),
      status: 'prepared' as const,
      note: 'Prepared only. Nothing was written to a repository and no coding agent was started.',
    }
  })
}

/** Writes each job as a JSON file under `dir/<workflow>/` for a person or a runner to pick up. */
export function writeBuildJobs(jobs: BuildJob[], dir: string): string[] {
  const out: string[] = []
  for (const j of jobs) {
    const d = join(dir, j.workflow)
    mkdirSync(d, { recursive: true })
    const f = join(d, `${j.nodeId}.job.json`)
    writeFileSync(f, JSON.stringify(j, null, 2) + '\n')
    out.push(f)
  }
  return out
}

export { toJson }
