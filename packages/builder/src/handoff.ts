import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { clientSlug } from './client.ts'
import { evidenceFor, newInterview, TOPIC_IDS, type InterviewState } from './interview.ts'
import { REBUILD_FILE, type RebuildRecord } from './rebuild.ts'
import { ProcessSpecSchema } from './spec.ts'
import type { BlueprintRef } from './blueprint.ts'

/** Only structured decisions travel with the generated spec. Built boxes are detected from disk. */
export function handoffOf(s: InterviewState): NonNullable<RebuildRecord['handoff']> {
  return {
    topics: Object.fromEntries(TOPIC_IDS.map(id => [id, s.topics[id].status])),
    locked: s.spec.steps.filter(step => s.locked?.includes(step.id)).map(step => step.id),
  }
}

const recordSchema = z.object({
  version: z.literal(1),
  inputs: z.object({ blueprint: z.string().optional() }),
  files: z.record(z.string(), z.string()),
  handoff: z.object({
    topics: z.record(z.string(), z.enum(['known', 'partial', 'missing', 'skipped'])),
    locked: z.array(z.string()),
  }).optional(),
})
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

/** Read fixed paths only. A teammate's checkout can contain links or malformed files. */
function readSource(dir: string) {
  for (const path of [dirname(dir), dir, join(dir, '.jiffy')]) {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info && !info.isDirectory()) throw new Error('Expected a workflow directory.')
  }
  const read = (name: string, optional = false) => {
    const path = join(dir, name)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (optional && !info) return ''
    if (!info?.isFile() || info.size > 8 * 1024 * 1024) throw new Error('Missing or unsupported workflow file.')
    return readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
  }
  return { spec: read('spec.json'), workflow: read('workflow.yaml'), record: read(REBUILD_FILE, true), blueprint: read('blueprint.json', true) }
}

export function handoffRevision(dir: string) {
  return hash(JSON.stringify(readSource(dir)))
}

/** The files are fine, but the workflow was changed after Generate, so the saved plan describes another version. */
export class EditedWorkflowError extends Error {
  constructor() {
    super('This workflow was edited after it was generated, so the saved plan no longer matches it. You can keep editing it on the canvas or the Code tab.')
    this.name = 'EditedWorkflowError'
  }
}

/** Start a new, local interview from a clone. No provider calls, copied messages or CLI sessions. */
export function interviewFromFolder(clientsDir: string, options: {
  id: string; tenant: string; client: string; blueprint: (name: string) => BlueprintRef | undefined
}): InterviewState {
  const { id, tenant, client } = options
  if (!client || client !== clientSlug(client)) throw new Error('Invalid workflow name.')
  const source = readSource(join(clientsDir, client))
  const spec = ProcessSpecSchema.parse(JSON.parse(source.spec))
  if (!spec.trigger || !spec.steps.length) throw new Error('Incomplete workflow specification.')
  for (const step of spec.steps) {
    const key = step.config?.prompt
    // words in the place of the name get a name of their own when the files are written
    if (typeof key === 'string' && !/\s/.test(key.trim()) && /[\\/:]/.test(key)) throw new Error('Expected a prompt name.')
  }
  const record = source.record ? recordSchema.parse(JSON.parse(source.record)) : undefined
  if (record && (record.files['spec.json'] !== hash(source.spec) || record.files['workflow.yaml'] !== hash(source.workflow))) {
    throw new EditedWorkflowError()
  }
  const bpName = record ? record.inputs.blueprint : source.blueprint ? z.object({ name: z.string() }).parse(JSON.parse(source.blueprint)).name : undefined
  const blueprint = bpName ? options.blueprint(bpName) : undefined
  if (bpName && !blueprint) throw new Error('Missing blueprint.')
  const s = newInterview({ id, tenant, client, title: spec.title ?? client, spec, blueprint })
  s.phase = 'generated'
  s.handoffRevision = hash(JSON.stringify(source))
  s.locked = spec.steps.filter(step => record?.handoff?.locked.includes(step.id)).map(step => step.id)
  for (const topic of TOPIC_IDS) {
    const saved = record?.handoff?.topics[topic]
    s.topics[topic] = { status: saved ?? (evidenceFor(topic, spec) ? 'partial' : 'missing') }
  }
  return s
}
