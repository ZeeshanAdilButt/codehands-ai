import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { createRegistry } from '@ap/components'
import { blueprintComponents, blueprints } from '../../../blueprints/index.ts'
import { applyPatch, catalogOf, fitExampleCases, generateClientFiles, NOT_CHECKED, readBlueprintSamples, specFromBlueprint, type ProcessSpec } from '../src/index.ts'

const registry = createRegistry()
for (const d of blueprintComponents()) if (!registry.has(d.name)) registry.register(d)
const catalog = catalogOf(registry)
const samplesOf = (name: string) => readBlueprintSamples(join(fileURLToPath(new URL('../../../blueprints/', import.meta.url)), name))
const specOf = (name: string) => specFromBlueprint(blueprints.find((b) => b.meta.name === name)! as any, catalog)
const cases = (yaml: string) => parse(yaml).cases as { name: string; input?: unknown; answers?: unknown; expect: any }[]

describe('the test cases of an example, in the workflow made from it', () => {
  it.each(blueprints.map((b) => b.meta.name))('%s: a workflow nobody changed keeps them word for word', (name) => {
    const text = samplesOf(name).casesYaml
    if (!text) return
    expect(fitExampleCases(specOf(name), text)).toEqual({ content: text, loose: [] })
    const files = generateClientFiles(specOf(name), catalog, [], { blueprintSamples: samplesOf(name) }).files
    expect(files.find((f) => f.path === 'tests/cases.yaml')!.content).toBe(text)
  })

  const text = samplesOf('support-ticket-triage').casesYaml!
  const changed = (patch: unknown): ProcessSpec => applyPatch(specOf('support-ticket-triage'), patch)

  it('a case keeps its input and loses an expectation with a step that was removed', () => {
    const spec = changed({ steps: [{ id: 'escalate', remove: true }] })
    const { content, loose } = fitExampleCases(spec, text)
    expect(loose).toEqual(['senior support fixes the reply and the ticket is escalated with it'])
    const before = cases(text)
    const after = cases(content)
    expect(after.map((c) => c.name)).toEqual(before.map((c) => c.name))
    expect(after.map((c) => c.input)).toEqual(before.map((c) => c.input))
    const c = after.find((x) => x.name === loose[0])!
    expect(c.expect).toBe(NOT_CHECKED)
    expect(c.answers).toBeUndefined()
    expect(after.filter((x) => !loose.includes(x.name))).toEqual(before.filter((x) => !loose.includes(x.name)))
  })

  it('a step put between two others, and one put at the end, are noticed too', () => {
    const spec = specOf('support-ticket-triage')
    const between = { ...spec, steps: [...spec.steps, { ...spec.steps[0], id: 'extra' }], edges: [...spec.edges.filter((e) => e.from !== 'triage'), { from: 'triage', to: 'extra' }, { from: 'extra', to: 'find' }] }
    expect(fitExampleCases(between as ProcessSpec, text).loose).toHaveLength(cases(text).length)
    const end = { ...spec, steps: [...spec.steps, { ...spec.steps[0], id: 'extra' }], edges: [...spec.edges, { from: 'suggest', to: 'extra' }] }
    expect(fitExampleCases(end as ProcessSpec, text).loose).toEqual(cases(text).filter((c) => c.expect.path?.at(-1) === 'suggest').map((c) => c.name))
  })

  it('"start" is the trigger of the example, in the arrows and in the tests Ask AI writes', () => {
    const input = { messageId: 'm-1', from: 'a@example.com', subject: 'Site down', body: 'Nothing works.' }
    const spec = changed({
      edges: ['start -> triage', 'triage -> find', 'find -> draft', 'draft -> safe', 'safe.yes -> suggest', 'safe.no -> senior', 'senior.approved -> escalate'],
      tests: [
        { name: 'waits', input, expect: { status: 'waiting', path: ['start', 'triage', 'find', 'draft', 'safe', 'senior'] } },
        { name: 'approved', input, expect: { status: 'finished', path: ['start', 'triage', 'find', 'draft', 'safe', 'senior.approved', 'escalate'] } },
      ],
    })
    expect(spec.edges[0]).toMatchObject({ from: 'ticket', to: 'triage' })
    const files = generateClientFiles(spec, catalog, [], { blueprintSamples: samplesOf('support-ticket-triage') }).files
    const written = cases(files.find((f) => f.path === 'tests/cases.yaml')!.content)
    const path = ['ticket', 'triage', 'find', 'draft', 'safe', 'senior']
    expect(written.find((c) => c.name === 'waits')!.expect).toEqual({ status: 'waiting', path })
    expect(written.find((c) => c.name === 'approved')).toMatchObject({ answers: [{ decision: 'approved' }], expect: { status: 'finished', path: [...path, 'escalate'] } })
    expect(files.find((f) => f.path === 'README.md')!.content).not.toMatch(/No arrow left the trigger|names a box the workflow does not have/)
  })

  it('the README names the cases that lost their expectation', () => {
    const spec = changed({ steps: [{ id: 'escalate', remove: true }] })
    const files = generateClientFiles(spec, catalog, [], { blueprintSamples: samplesOf('support-ticket-triage') }).files
    expect(files.find((f) => f.path === 'README.md')!.content).toMatch(/One test case of the example expects something this workflow does not do any more.*senior support fixes the reply/)
  })
})
