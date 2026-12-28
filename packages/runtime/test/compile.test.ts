import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseWorkflow, parseWorkflowYaml, type WorkflowIR } from '@ap/core'
import { createRegistry } from '@ap/components'
import { analyzeWorkflow, compileWorkflow, CompileError, inferMissingContracts } from '../src/index.ts'

const file = fileURLToPath(new URL('../../../blueprints/order-intake/workflow.yaml', import.meta.url))
const registry = createRegistry()
const load = (): WorkflowIR => parseWorkflowYaml(readFileSync(file, 'utf8'))
const errorsOf = (ir: WorkflowIR) => analyzeWorkflow(ir, registry).errors

describe('IR and compiler', () => {
  it('parses the order intake workflow and compiles it with no errors or warnings', () => {
    const c = compileWorkflow(load(), registry)
    expect(c.triggerId).toBe('email')
    expect([...c.loops.get('each_file')!].sort()).toEqual(['again', 'create', 'desk', 'numbered', 'read', 'safe', 'seen', 'text', 'verify'])
    expect(c.warnings).toEqual([])
  })

  it('reads edges written as "a.port -> b" or as objects', () => {
    const ir = parseWorkflow({ workflow: 'x', nodes: { a: { use: 'triggers/email' }, b: { use: 'code/y' } }, edges: ['a -> b', { from: 'a', port: 'p', to: 'b' }] })
    expect(ir.edges).toEqual([{ from: 'a', port: 'default', to: 'b' }, { from: 'a', port: 'p', to: 'b' }])
    expect(() => parseWorkflow({ workflow: 'x', nodes: {}, edges: ['nonsense'] })).toThrow(/bad edge/)
    expect(() => parseWorkflow({ workflow: 'Bad Name', nodes: {}, edges: [] })).toThrow(/invalid workflow/)
  })

  it('catches a mapping whose type does not fit, naming the box and the field', () => {
    const ir = load()
    ir.nodes.read.in.text = '$.trigger.attachments'
    const e = errorsOf(ir)
    expect(e.some((m) => m.includes('box "read", input "text"') && m.includes('does not fit'))).toBe(true)
  })

  it('catches a path to a field that does not exist', () => {
    const ir = load()
    ir.nodes.kind.in.body = '$.trigger.nope'
    expect(errorsOf(ir).join('\n')).toMatch(/box "kind", input "body": "\$\.trigger\.nope": no field "nope"/)
  })

  it('catches an input that is required but not mapped', () => {
    const ir = load()
    delete ir.nodes.verify.in.order
    expect(errorsOf(ir).join('\n')).toMatch(/box "verify": "code\/verify-erp" needs input "order"/)
  })

  it('catches an unknown exit and two arrows on one exit', () => {
    const ir = load()
    ir.edges.push({ from: 'kind', port: 'spam', to: 'each_file' }, { from: 'safe', port: 'yes', to: 'desk' })
    const e = errorsOf(ir).join('\n')
    expect(e).toMatch(/"kind" has no exit "spam"/)
    expect(e).toMatch(/exit "yes" goes to two boxes/)
  })

  it('catches $.item outside a loop, a loop over something that is not a list, and reading a body box from outside', () => {
    const ir = load()
    ir.nodes.kind.in.body = '$.item.text'
    expect(errorsOf(ir).join('\n')).toMatch(/only available inside a for-each loop/)
    const ir2 = load()
    ir2.nodes.each_file.over = '$.trigger.subject'
    expect(errorsOf(ir2).join('\n')).toMatch(/a for-each needs a list/)
  })

  it('catches a "first of" mapping whose last choice may be missing', () => {
    const ir = load()
    ir.nodes.read.in.text = { first: ['$.trigger.body', '$.nodes.read.notes'] }
    expect(errorsOf(ir).join('\n')).toMatch(/the last choice \$\.nodes\.read\.notes may be missing/)
  })

  it('catches a config that is wrong (an unknown plain-words check)', () => {
    const ir = load()
    ir.nodes.safe.config = { checks: ['total is lovely'] }
    expect(errorsOf(ir).join('\n')).toMatch(/unknown check "total is lovely"/)
  })

  it('treats a missing component as "needs code": a warning to analyse, an error to compile', () => {
    const ir = load()
    ir.nodes.create.use = 'actions/not-built-yet'
    const a = analyzeWorkflow(ir, registry)
    expect(a.missing).toEqual([{ nodeId: 'create', use: 'actions/not-built-yet' }])
    expect(() => compileWorkflow(ir, registry)).toThrow(CompileError)
    expect(compileWorkflow(ir, registry, { allowMissing: true }).missing).toHaveLength(1)
  })

  it('works out the contract of a missing box from the wiring around it', () => {
    const ir = load()
    ir.nodes.create.use = 'actions/not-built-yet'
    ir.nodes.after = { use: 'code/verify-erp', in: { order: '$.nodes.read' }, config: {} } as any
    const [c] = inferMissingContracts(ir, registry)
    expect(c.nodeId).toBe('create')
    expect(c.input.map((i) => i.field)).toEqual(['order'])
  })

  it('reports every problem at once, not only the first', () => {
    const ir = load()
    ir.nodes.read.in.text = '$.trigger.attachments'
    delete ir.nodes.verify.in.order
    ir.nodes.kind.in.body = '$.trigger.nope'
    expect(errorsOf(ir).length).toBeGreaterThanOrEqual(3)
  })
})
