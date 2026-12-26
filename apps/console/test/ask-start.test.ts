import { describe, expect, it } from 'vitest'
import { clientSlug, ProcessSpecSchema, type CatalogEntry } from '@ap/builder'
import { ownPrompts } from '../src/own-prompts.ts'
import { cannotChange, conversationOf, folderOf, nameProblem, suggestName } from '../web/src/ask-start.ts'
import type { SavedInterview } from '../web/src/resume.ts'

const iv = (id: string, client: string): SavedInterview => ({ id, client, title: client, phase: 'generated', updatedAt: '', steps: 1, known: 1, topics: 10, blueprint: null })

describe('starting with Ask AI', () => {
  it('names a folder the way the server does', () => {
    for (const name of ['Orders by email', '  Acme & Sons, 2026 ', 'ÜBER', '---', 'a_b']) expect(folderOf(name), name).toBe(clientSlug(name))
  })

  it('suggests the ready-made start, else the first words, and never a name in use', () => {
    expect(suggestName({ text: 'Orders arrive by email, often with a PDF.', taken: [] })).toBe('Orders arrive by email')
    expect(suggestName({ text: 'Orders arrive by email.', start: 'Order intake from email', taken: [] })).toBe('Order intake from email')
    expect(suggestName({ text: '', start: 'Order intake', taken: ['order-intake', 'order-intake-2'] })).toBe('Order intake 3')
    expect(suggestName({ text: '???', taken: [] })).toBe('New workflow')
  })

  it('refuses a name that would write over other files', () => {
    const o = { folders: ['orders'], conversations: ['invoices'] }
    expect(nameProblem('Orders', o)).toContain('You have a workflow with this name')
    expect(nameProblem('invoices!', o)).toContain('not finished')
    expect(nameProblem('?!', o)).toBe('Use letters or digits.')
    expect(nameProblem('Returns', o)).toBeUndefined()
    expect(nameProblem('', o)).toBeUndefined()
  })

  it('goes on with the newest conversation of a workflow', () => {
    expect(conversationOf([iv('new', 'orders'), iv('old', 'orders')], 'orders')?.id).toBe('new')
    expect(conversationOf([iv('a', 'orders')], 'returns')).toBeUndefined()
  })

  it('says when Ask AI would change nothing', () => {
    const ok = { specEdited: false, editedByHand: ['README.md'] }
    expect(cannotChange(ok, false)).toBeUndefined()
    expect(cannotChange({ ...ok, editedByHand: ['workflow.yaml'] }, true)).toContain('changed by hand')
    expect(cannotChange({ ...ok, reason: 'There is no spec.json' }, false)).toContain('no plan')
    expect(cannotChange({ ...ok, reason: 'There is no spec.json' }, true)).toBeUndefined()
  })

  it('gives a new workflow its own copy of a prompt another workflow uses', () => {
    const entry = { name: 'agents/sort', kind: 'agent', description: '', ports: null, portsFromConfig: false, configFields: ['prompt'], inputFields: [], outputFields: [], prompts: ['sort.main'] } as CatalogEntry
    const spec = ProcessSpecSchema.parse({ steps: [{ id: 'sort', label: 'Sort', kind: 'agent', use: 'agents/sort' }] })
    const use = { taken: new Set(['sort.main']), mine: new Set<string>(), catalog: [entry], texts: { 'sort.main': 'Sort this.' } }
    const own = ownPrompts(spec, 'returns', use)
    expect(own.steps[0]).toMatchObject({ prompt: 'Sort this.', config: { prompt: 'returns.sort.main' } })
    // written again it keeps the name, and with it the versions
    expect(ownPrompts(own, 'returns', { ...use, mine: new Set(['returns.sort.main']) })).toEqual(own)
    expect(ownPrompts(spec, 'returns', { ...use, taken: new Set() })).toEqual(spec)
    // a workflow that already shares a prompt is left as it is
    expect(ownPrompts(spec, 'returns', { ...use, mine: new Set(['sort.main']) })).toEqual(spec)
  })
})
