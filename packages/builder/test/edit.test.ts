import { describe, expect, it } from 'vitest'
import { createRegistry } from '@ap/components'
import { parseWorkflowYaml } from '@ap/core'
import { EditError, editWorkflowYaml, freeBoxId, upsertCaseYaml } from '../src/index.ts'

const registry = createRegistry()

const STRINGS = `workflow: demo
# the first box starts everything
nodes:
  start:
    use: triggers/email
    label: Email arrives
  check:
    use: decisions/rules
    label: Check it
  done:
    use: code/link-fields
    label: Finish
edges:
  - start -> check
  - check.yes -> done
`

const OBJECTS = `workflow: demo
nodes:
  start:
    use: triggers/email
  done:
    use: code/link-fields
edges:
  - from: start
    port: default
    to: done
`

const edges = (t: string) => parseWorkflowYaml(t).edges.map((e) => `${e.from}.${e.port}->${e.to}`)

describe('canvas edits of workflow.yaml', () => {
  it('adds a box from the library with a free, readable id and keeps comments', () => {
    const r = editWorkflowYaml(STRINGS, { op: 'add-box', use: 'code/attachment-text', label: 'Read the attachment' }, registry)
    expect(r.id).toBe('read_the_attachment')
    const ir = parseWorkflowYaml(r.text)
    expect(ir.nodes.read_the_attachment).toMatchObject({ use: 'code/attachment-text', label: 'Read the attachment' })
    expect(r.text).toContain('# the first box starts everything')
    expect(editWorkflowYaml(r.text, { op: 'add-box', use: 'code/attachment-text', label: 'Read the attachment' }, registry).id).toBe('read_the_attachment_2')
  })

  it('refuses a component the library does not have', () => {
    expect(() => editWorkflowYaml(STRINGS, { op: 'add-box', use: 'code/nothing-here' }, registry)).toThrow('There is no library component called code/nothing-here.')
  })

  it('connects two boxes, in the style the file already uses', () => {
    const a = editWorkflowYaml(STRINGS, { op: 'add-box', use: 'code/attachment-text', label: 'Read' }, registry)
    const r = editWorkflowYaml(a.text, { op: 'connect', from: 'done', to: 'read' }, registry)
    expect(r.text).toContain('- done -> read')
    expect(edges(r.text)).toEqual(['start.default->check', 'check.yes->done', 'done.default->read'])
    const o = editWorkflowYaml(OBJECTS, { op: 'add-box', use: 'code/attachment-text', label: 'Read' }, registry)
    expect(o.text).not.toContain('->')
    expect(edges(editWorkflowYaml(o.text, { op: 'connect', from: 'done', to: 'read' }, registry).text)).toEqual(['start.default->done', 'done.default->read'])
  })

  it('an exit leads to one box: a new arrow replaces the old and says so', () => {
    const a = editWorkflowYaml(STRINGS, { op: 'add-box', use: 'code/attachment-text', label: 'Read' }, registry)
    const r = editWorkflowYaml(a.text, { op: 'connect', from: 'check', port: 'yes', to: 'read' }, registry)
    expect(edges(r.text)).toEqual(['start.default->check', 'check.yes->read'])
    expect(r.notes[0]).toBe('The exit yes of check led to done. It now leads to read.')
    expect(() => editWorkflowYaml(r.text, { op: 'connect', from: 'check', port: 'yes', to: 'read' }, registry)).toThrow('That arrow is already there.')
  })

  it('refuses arrows to boxes that are not there, and a box that leads to itself', () => {
    expect(() => editWorkflowYaml(STRINGS, { op: 'connect', from: 'start', to: 'ghost' }, registry)).toThrow('There is no box ghost.')
    expect(() => editWorkflowYaml(STRINGS, { op: 'connect', from: 'start', to: 'start' }, registry)).toThrow(/cannot lead to itself/)
  })

  it('removes an arrow', () => {
    expect(edges(editWorkflowYaml(STRINGS, { op: 'disconnect', from: 'check', port: 'yes', to: 'done' }, registry).text)).toEqual(['start.default->check'])
    expect(() => editWorkflowYaml(STRINGS, { op: 'disconnect', from: 'start', to: 'done' }, registry)).toThrow('That arrow is not in the workflow.')
  })

  it('deletes a box with the arrows that touch it, and warns when others still read from it', () => {
    const withRead = STRINGS.replace('label: Finish', 'label: Finish\n    in: { x: $.nodes.check.verdict }')
    const r = editWorkflowYaml(withRead, { op: 'delete-box', id: 'check' }, registry)
    const ir = parseWorkflowYaml(r.text)
    expect(Object.keys(ir.nodes)).toEqual(['start', 'done'])
    expect(ir.edges).toEqual([])
    expect(r.notes).toEqual(['Removed 2 arrows that touched it.', 'Some boxes still read from check. The check below lists them: map something else into them.'])
    expect(() => editWorkflowYaml(STRINGS, { op: 'delete-box', id: 'ghost' }, registry)).toThrow(EditError)
  })

  it('makes ids that are free and never a name the run state uses', () => {
    expect(freeBoxId(['read'], 'Read', 'agents/read-order')).toBe('read_2')
    expect(freeBoxId([], 'Trigger', 'triggers/email')).toBe('trigger_box')
    expect(freeBoxId([], undefined, 'agents/read-order')).toBe('read_order')
    expect(freeBoxId([], '2nd pass', 'code/x')).toBe('box_2nd_pass')
  })

  it('updates box inputs and over while keeping comments, and refuses missing boxes', () => {
    const r = editWorkflowYaml(STRINGS, { op: 'set-input', id: 'done', in: { documentId: '$.nodes.read.docId', fields: '$.nodes.read.fields' } }, registry)
    expect(r.text).toContain('# the first box starts everything')
    expect(parseWorkflowYaml(r.text).nodes.done.in).toEqual({ documentId: '$.nodes.read.docId', fields: '$.nodes.read.fields' })
    const cleared = editWorkflowYaml(r.text, { op: 'set-input', id: 'done', in: {}, over: '$.trigger.attachments' }, registry)
    expect(parseWorkflowYaml(cleared.text).nodes.done.in).toEqual({})
    expect(parseWorkflowYaml(cleared.text).nodes.done.over).toBe('$.trigger.attachments')
    expect(() => editWorkflowYaml(STRINGS, { op: 'set-input', id: 'ghost', in: {} }, registry)).toThrow('There is no box ghost.')
  })

  it('updates box label and config settings cleanly', () => {
    const r = editWorkflowYaml(STRINGS, { op: 'set-config', id: 'check', label: 'Validate rules', config: { rules: ['data.ok == true'], tries: 2, timeout: 60 } }, registry)
    const ir = parseWorkflowYaml(r.text)
    expect(ir.nodes.check.label).toBe('Validate rules')
    expect(ir.nodes.check.config).toEqual({ rules: ['data.ok == true'], tries: 2, timeout: 60 })
    const cleared = editWorkflowYaml(r.text, { op: 'set-config', id: 'check', config: {} }, registry)
    expect(parseWorkflowYaml(cleared.text).nodes.check.config).toEqual({})
    expect(() => editWorkflowYaml(STRINGS, { op: 'set-config', id: 'ghost', config: {} }, registry)).toThrow(EditError)
  })

  it('adds and updates cases in tests/cases.yaml without losing existing entries', () => {
    const first = upsertCaseYaml(undefined, { name: 'clean order', input: { subject: 'PO-1' }, expect: 'finished' })
    expect(first.replaced).toBe(false)
    const second = upsertCaseYaml(first.content, { name: 'bad order', input: { subject: 'junk' }, expect: 'waiting' })
    expect(second.replaced).toBe(false)
    const updated = upsertCaseYaml(second.content, { name: 'clean order', input: { subject: 'PO-2' }, expect: 'finished' })
    expect(updated.replaced).toBe(true)
    expect(updated.content).toContain('PO-2')
    expect(updated.content).toContain('bad order')
  })
})
