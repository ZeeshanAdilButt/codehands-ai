import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { parseWorkflowYaml, type ComponentDef } from '@ap/core'
import { blueprintMetaSchema, caseSchema, type Blueprint, type ModelSeed } from './types.ts'

export const defaultModels: ModelSeed[] = [
  { name: 'fake-fast', provider: 'fake', inputPerMTok: 0.25, outputPerMTok: 1.25 },
  { name: 'fake-reader', provider: 'fake', inputPerMTok: 3, outputPerMTok: 15, fallback: 'fake-fast' },
]

export interface BlueprintParts {
  components?: ComponentDef[]
  fakeModel: Blueprint['fakeModel']
  models?: ModelSeed[]
  setup?: Blueprint['setup']
  setupAgain?: boolean
  oldSystems?: string[]
  restore?: Blueprint['restore']
  start?: Blueprint['start']
}

/**
 * Reads one blueprint folder: `blueprint.yaml`, `workflow.yaml`, `prompts/*.md` and `tests/cases.yaml`.
 * The code parts (extra components, the fake model, the fake outside systems) come from the folder's `index.ts`.
 * Pass `import.meta.url` of that file as `from`.
 */
export function defineBlueprint(from: string, parts: BlueprintParts): Blueprint {
  const dir = from.startsWith('file:') ? dirname(fileURLToPath(from)) : from
  const meta = blueprintMetaSchema.parse(parseYaml(readFileSync(join(dir, 'blueprint.yaml'), 'utf8')))
  const workflowYaml = readFileSync(join(dir, 'workflow.yaml'), 'utf8')
  const ir = parseWorkflowYaml(workflowYaml)
  if (ir.workflow !== meta.name) throw new Error(`blueprint ${meta.name}: workflow.yaml is called "${ir.workflow}", it must have the same name`)
  const prompts: Record<string, string> = {}
  const pdir = join(dir, 'prompts')
  if (existsSync(pdir)) {
    for (const f of readdirSync(pdir).filter((x) => x.endsWith('.md')).sort()) prompts[f.slice(0, -3)] = readFileSync(join(pdir, f), 'utf8').replace(/\r\n/g, '\n').trimEnd()
  }
  const casesFile = join(dir, 'tests', 'cases.yaml')
  const cases = existsSync(casesFile) ? z.object({ cases: z.array(caseSchema) }).parse(parseYaml(readFileSync(casesFile, 'utf8'))).cases : []
  const componentsUsed = [...new Set(Object.values(ir.nodes).map((n) => n.use))].sort()
  const knowledge = meta.knowledge.map(({ name, title, settings, questions, access, customer, api, document_details }) => {
    const documents = readdirSync(join(dir, 'knowledge', name)).filter((f) => /\.(md|txt|csv|html)$/.test(f)).sort()
      .map((f) => {
        const id = f.replace(/\.\w+$/, '')
        return { id, filename: f, data: readFileSync(join(dir, 'knowledge', name, f), 'utf8').replace(/\r\n/g, '\n'), ...(document_details[id] ? { details: document_details[id] } : {}) }
      })
    // a name that is typed wrong is told here, not found out when a link is missing
    const ids = new Set(documents.map((d) => d.id))
    const unknown = [...Object.keys(document_details), ...questions.flatMap((q) => [...(q.document ? [q.document] : []), ...(q.documents ?? [])])].filter((id) => !ids.has(id))
    if (unknown.length) throw new Error(`blueprint ${meta.name}: knowledge/${name}/ has no document ${[...new Set(unknown)].join(', ')} (named under document_details or questions)`)
    return {
      name, title, documents,
      questions: questions.map((q) => ({ question: q.question, documents: [...new Set([...(q.document ? [q.document] : []), ...(q.documents ?? [])])] })),
      ...(settings ? { settings } : {}),
      ...(access ? { access } : {}),
      ...(customer ? { customer } : {}),
      ...(api === undefined ? {} : { api }),
    }
  })
  const assistants = meta.assistants.map((a) => ({ name: a.name, title: a.title, workflow: a.workflow ?? meta.name, settings: a.settings }))
  return {
    knowledge,
    assistants,
    meta, dir, workflowYaml, ir, prompts, cases, componentsUsed,
    components: parts.components ?? [],
    models: parts.models ?? defaultModels,
    fakeModel: parts.fakeModel,
    setup: parts.setup,
    setupAgain: parts.setupAgain,
    oldSystems: parts.oldSystems,
    restore: parts.restore,
    start: parts.start,
  }
}
