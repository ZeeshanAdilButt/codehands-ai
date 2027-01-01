import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { createRegistry } from '@ap/components'
import { blueprintComponents, blueprints } from '../../../blueprints/index.ts'
import { applyPatch, catalogOf, generateClientFiles, isChat, specFromBlueprint, type ProcessSpec } from '../src/index.ts'

/**
 * The checks on documents and chat, held against systems that started from a ready-made one. Such a spec has the boxes
 * of the ready-made system (a chat trigger, an assistant box, a search box) and no decision yet, because its documents
 * and its assistant come with the ready-made system. It has to take a patch as it is, and once the builder writes a
 * decision the boxes and the lists have to agree like in any other spec.
 */
const registry = createRegistry()
for (const d of blueprintComponents()) if (!registry.has(d.name)) registry.register(d)
const catalog = catalogOf(registry)
const started = (name: string) => specFromBlueprint(blueprints.find((b) => b.meta.name === name) as never, catalog)
const filesOf = (spec: ProcessSpec) => Object.fromEntries(generateClientFiles(spec, catalog).files.map((f) => [f.path, f.content]))

describe('a system that started from a ready-made one that searches documents', () => {
  const searching = ['claim-check', 'support-ticket-triage']
  const baseOf = (spec: ProcessSpec) => spec.steps.find((s) => s.use === 'code/search-knowledge')!.config!.base as string

  it('takes a patch while it has no decision: its collection comes with the ready-made system', () => {
    for (const name of searching) {
      const spec = started(name)
      expect(spec.knowledge, name).toBeUndefined()
      expect(applyPatch(spec, { title: 'Another title' }).title, name).toBe('Another title')
    }
  })

  it('cannot be decided to need no documents: the decision is held against the box that searches', () => {
    for (const name of searching) {
      const spec = started(name)
      expect(() => applyPatch(spec, { needs: { documents: false, assistant: false, api: false, why: 'It starts from an event and ends in an action.' } }), name)
        .toThrow(new RegExp(`searches the collection "${baseOf(spec)}", and the spec has no collection of that name`))
    }
  })

  it('takes the decision with the collection the box searches', () => {
    const spec = started('claim-check')
    const next = applyPatch(spec, { needs: { documents: true, assistant: false, api: false, why: 'A claim is checked against the rules, which are kept as documents.' }, knowledge: [{ name: baseOf(spec), title: 'Claim rules', why: 'A claim is checked against them.', audience: 'staff' }] })
    expect(next.knowledge?.map((k) => k.name)).toEqual([baseOf(spec)])
  })
})

describe('a system that started from a ready-made chat', () => {
  const ARTICLES = { name: 'help-articles', title: 'Help articles', why: 'Every answer comes from them.', audience: 'customers' }
  const HELP_DESK = { name: 'help-desk', title: 'Help desk', why: 'Customers ask it how the product works.', knowledge: ['help-articles'], show: { customer: 'quotes', admin: 'full' }, showWhy: 'The articles are written for customers.' }

  it('is a chat, and takes a patch while it has no decision: its assistant comes with the ready-made system', () => {
    for (const name of ['help-center-assistant', 'order-desk-assistant', 'staff-policy-assistant']) {
      const spec = started(name)
      expect(isChat(spec), name).toBe(true)
      expect(spec.needs, name).toBeUndefined()
      expect(applyPatch(spec, { title: 'Another title' }).title, name).toBe('Another title')
    }
  })

  it('needs its assistant in the list once the builder writes a decision', () => {
    expect(() => applyPatch(started('help-center-assistant'), { needs: { documents: false, assistant: false, api: false, why: 'Nothing is needed here, says the model.' } })).toThrow(/uses "triggers\/chat" and the spec has no assistant/)
  })

  it('an assistant the builder adds runs the chat of the folder, and the workflow is generated as it was', () => {
    const before = started('help-center-assistant')
    const spec = applyPatch(before, { needs: { documents: true, assistant: true, api: false, why: 'Customers ask in their own words and the answers are in the help articles.' }, knowledge: [ARTICLES], assistants: [HELP_DESK] })
    const files = filesOf(spec)
    expect((parseYaml(files['assistants.yaml']!) as { assistants: { workflow: string }[] }).assistants[0]!.workflow).toBe(before.name)
    expect(files['workflow.yaml']).toBe(filesOf(before)['workflow.yaml'])
    expect(files['README.md']).toContain('To get the assistant: deploy, make the workflow live, then deploy once more.')
  })
})
