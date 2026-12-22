import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseWorkflowYaml } from '@ap/core'
import { createRegistry } from '@ap/components'
import { analyzeWorkflow } from '@ap/runtime'
import { catalogOf, checkWorkflow, generateClientFiles, missingStartEdge, type ProcessSpec } from '../src/index.ts'

/**
 * Mistakes a model makes in the spec that have one right reading, repaired the same way every time. Fixture: the spec
 * a real Ask AI interview wrote from the invoice matching blueprint, with both mistakes in it.
 */
const here = dirname(fileURLToPath(import.meta.url))
const spec = JSON.parse(readFileSync(join(here, 'fixtures', 'invoice-foreach.spec.json'), 'utf8')) as ProcessSpec
const registry = createRegistry()
const catalog = catalogOf(registry)

describe('repairs the generator makes', () => {
  it('moves the list of a for-each from inputs to "over"', () => {
    expect(spec.steps.find((s) => s.id === 'invoices')).toMatchObject({ inputs: { items: '$.trigger.attachments' } })
    const ir = parseWorkflowYaml(generateClientFiles(spec, catalog).yaml)
    expect(ir.nodes.invoices.over).toBe('$.trigger.attachments')
    expect(ir.nodes.invoices.in).toEqual({})
    expect(analyzeWorkflow(ir, registry).errors.filter((e) => /needs "over"/.test(e))).toEqual([])
  })

  it('leaves a for-each alone when it already has "over", or when its inputs do not say which list', () => {
    const s = structuredClone(spec)
    const loop = s.steps.find((x) => x.id === 'invoices')!
    loop.inputs = { a: '$.trigger.attachments', b: '$.trigger.other' }
    expect(parseWorkflowYaml(generateClientFiles(s, catalog).yaml).nodes.invoices.over).toBeUndefined()
    loop.over = '$.trigger.attachments'
    loop.inputs = {}
    expect(parseWorkflowYaml(generateClientFiles(s, catalog).yaml).nodes.invoices.over).toBe('$.trigger.attachments')
  })

  it('joins the trigger to the only box nothing leads into, and says so in the README', () => {
    expect(spec.edges.some((e) => e.from === 'upload')).toBe(false)
    expect(missingStartEdge(spec)).toEqual([{ from: 'upload', to: 'invoices' }])
    const g = generateClientFiles(spec, catalog)
    expect(g.ir.edges[0]).toBe('upload -> invoices')
    const check = checkWorkflow(parseWorkflowYaml(g.yaml), registry)
    expect(check.warnings.filter((w) => /cannot be reached/.test(w.text))).toEqual([])
    expect(g.files.find((f) => f.path === 'README.md')!.content).toMatch(/No arrow left the trigger, so Code Hands AI joined it to "Each attached invoice"/)
  })

  it('does not guess when more than one box could be the start', () => {
    const s = structuredClone(spec)
    s.edges = s.edges.filter((e) => e.from !== 'invoices')
    expect(missingStartEdge(s)).toEqual([])
  })
})
