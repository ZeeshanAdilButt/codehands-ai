import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { createRegistry } from '@ap/components'
import {
  catalogOf, generateClientFiles, madeUpInput, ProcessSpecSchema, readBlueprintSamples, sampleCases, writeClientFiles, hasUsableCases, mergeCases, MADE_UP_NAME, TOPICS, evidenceFor,
  type ProcessSpec,
} from '../src/index.ts'

const catalog = catalogOf(createRegistry())
const bpDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'blueprints', 'order-intake')

const base = (extra: Partial<ProcessSpec> = {}): ProcessSpec =>
  ProcessSpecSchema.parse({
    name: 'scratch',
    trigger: { kind: 'api', description: 'A request arrives', outputFields: [{ name: 'customer', type: 'string' }, { name: 'quantity', type: 'number' }, { name: 'rush', type: 'boolean', optional: true }, { name: 'due', type: 'date' }, { name: 'items', type: 'list', fields: [{ name: 'sku', type: 'string' }] }] },
    steps: [{ id: 'do', label: 'Do it', kind: 'code', use: 'code/attachment-text' }],
    edges: ['start -> do'],
    ...extra,
  })
const casesOf = (files: { path: string; content: string }[]) => (parseYaml(files.find((f) => f.path === 'tests/cases.yaml')!.content) as any).cases as any[]

describe('samples for a folder made from a blueprint', () => {
  it('the generator writes the blueprint cases verbatim and every fixture beside them', () => {
    const bp = readBlueprintSamples(bpDir)
    const g = generateClientFiles(base(), catalog, [], { blueprintSamples: bp })
    const cases = g.files.find((f) => f.path === 'tests/cases.yaml')!
    expect(cases.content).toBe(bp.casesYaml)
    expect(g.files.filter((f) => f.path.startsWith('fixtures/')).map((f) => f.path)).toEqual(bp.fixtures.map((f) => f.path))
    expect(bp.fixtures).toHaveLength(6)
    // each case points at a fixture that comes along
    for (const k of casesOf(g.files)) expect(g.files.some((f) => f.path === Object.values(k.start)[0])).toBe(true)
    expect(g.files.filter((f) => f.path === 'tests/cases.yaml')).toHaveLength(1)
  })

  it('adds the owner own complete test cases after the blueprint ones, by name', () => {
    const own = { name: 'my real order', input: { customer: 'Acme' }, expect: 'it finishes' }
    const g = generateClientFiles(base({ tests: [own] }), catalog, [], { blueprintSamples: readBlueprintSamples(bpDir) })
    const cases = casesOf(g.files)
    expect(cases).toHaveLength(8)
    expect(cases.at(-1)).toMatchObject(own)
  })

  it('reads the cases back as samples, with the fixture file as the input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jf-'))
    try {
      const g = generateClientFiles(base(), catalog, [], { blueprintSamples: readBlueprintSamples(bpDir) })
      writeClientFiles(dir, 'x', g.files)
      const s = sampleCases(join(dir, 'x'))
      expect(s).toHaveLength(7)
      expect(s[0]).toMatchObject({ name: 'clean order is created without a person', fixture: 'fixtures/01-clean-order.json', madeUp: false })
      expect((s[0].input as any).subject).toMatch(/PO-1042/)
      expect(hasUsableCases(join(dir, 'x'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a regenerate leaves a cases file the owner edited alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jf-'))
    try {
      const g = generateClientFiles(base(), catalog, [], { blueprintSamples: readBlueprintSamples(bpDir) })
      writeClientFiles(dir, 'x', g.files)
      const f = join(dir, 'x', 'tests', 'cases.yaml')
      writeFileSync(f, '# mine\ncases: []\n')
      const again = writeClientFiles(dir, 'x', g.files)
      expect(again.kept).toContain('tests/cases.yaml')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('merging never changes or repeats a case that is already there', () => {
    const one = mergeCases('cases:\n  - name: a\n    input: { x: 1 }\n', [{ name: 'a', input: { x: 2 } }, { name: 'b', input: { x: 3 } }])
    expect(one.added).toEqual(['b'])
    const cases = (parseYaml(one.content) as any).cases
    expect(cases).toEqual([{ name: 'a', input: { x: 1 } }, { name: 'b', input: { x: 3 } }])
    expect(mergeCases(one.content, [{ name: 'b' }]).added).toEqual([])
  })
})

describe('samples for a process built from scratch', () => {
  it('a real example the owner gave becomes the case, with its input and expect, and nothing is made up', () => {
    const real = { name: 'Real example', input: { customer: 'Acme', quantity: 3 }, expect: 'a ticket is created' }
    const cases = casesOf(generateClientFiles(base({ tests: [real] }), catalog).files)
    expect(cases).toEqual([real])
    expect(cases.some((c) => c.madeUp)).toBe(false)
  })

  it('without an example a clearly labelled made up sample is built from the trigger fields', () => {
    const cases = casesOf(generateClientFiles(base(), catalog).files)
    expect(cases).toHaveLength(1)
    expect(cases[0]).toMatchObject({ name: MADE_UP_NAME, madeUp: true })
    expect(cases[0].description).toMatch(/made this input up/)
    expect(cases[0].input).toEqual({ customer: 'sample customer', quantity: 1, rush: true, due: '2026-01-15', items: [{ sku: 'sample sku' }] })
    expect(cases[0].expect).toMatch(/made up/)
  })

  it('a test with no real input (a placeholder, or nothing) does not count as an example', () => {
    const cases = casesOf(generateClientFiles(base({ tests: [{ name: 'vague', input: { customer: '<string>' }, expect: 'x' }, { name: 'empty', expect: 'y' }] }), catalog).files)
    expect(cases.map((c) => c.name)).toEqual(['vague', 'empty', MADE_UP_NAME])
  })

  it('without trigger fields the sample is built from what the boxes read from the trigger', () => {
    const spec = base({ steps: [{ id: 'do', label: 'Do it', kind: 'code', inputs: { who: '$.trigger.customer.name', n: '$.trigger.count' } } as any] })
    spec.trigger!.outputFields = undefined
    expect(madeUpInput(spec)).toEqual({ customer: { name: 'sample name' }, count: 'sample count' })
  })

  it('an email trigger gets a made up message the trigger accepts', () => {
    const spec = base()
    spec.trigger = { kind: 'email', description: 'mail' }
    expect(madeUpInput(spec)).toMatchObject({ messageId: expect.any(String), from: expect.any(String), subject: expect.any(String), body: expect.any(String) })
  })

  it('the made up sample can be read back and is flagged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jf-'))
    try {
      writeClientFiles(dir, 'x', generateClientFiles(base(), catalog).files)
      const s = sampleCases(join(dir, 'x'))
      expect(s).toHaveLength(1)
      expect(s[0].madeUp).toBe(true)
      mkdirSync(join(dir, 'y', 'tests'), { recursive: true })
      writeFileSync(join(dir, 'y', 'tests', 'cases.yaml'), 'cases:\n  - name: t\n    input: { a: "<string>" }\n  - name: u\n    input: {}\n')
      expect(sampleCases(join(dir, 'y'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the interview asks for one real example', () => {
  it('has an optional example topic, known only when a workflow test has a real input', () => {
    const t = TOPICS.find((x) => x.id === 'example')!
    expect(t).toMatchObject({ required: false })
    expect(evidenceFor('example', base())).toBe(false)
    expect(evidenceFor('example', base({ tests: [{ name: 'r', input: { a: 1 }, expect: 'x' }] }))).toBe(true)
    expect(evidenceFor('example', base({ tests: [{ name: 'r', step: 'do', input: { a: 1 } }] }))).toBe(false)
  })
})
