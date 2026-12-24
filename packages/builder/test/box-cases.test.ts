import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addRecordedCase, caseContext, diffSandbox, readRecordedCases, runComponentCases, withoutPaths, type RecordedCase } from '../src/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')
let dir: string
let comp: string

// a box that adds a fee from its settings, asks the model for a note and stamps the time
const CODE = `import { z } from 'zod'
import { defineComponent } from '@ap/components'
export default defineComponent({
  kind: 'code',
  name: 'code/price-it',
  config: z.object({ fee: z.number().default(0) }),
  input: z.object({ total: z.number() }),
  output: z.object({ total: z.number(), note: z.string(), at: z.string() }),
  async run({ input, config, ctx }) {
    const note = (await ctx.model.generate({ model: 'm', messages: [] })) as { text: string }
    return { total: input.total + config.fee, note: note.text + ' #' + ctx.attempt, at: new Date().toISOString() }
  },
})
`
const real = (o: Partial<RecordedCase> = {}): RecordedCase => ({
  name: 'run 1', from: { run: 'run_1', visit: 1 }, config: { fee: 5 }, input: { total: 10 },
  expect: { total: 15, note: 'ok #1', at: '2026-01-01T00:00:00.000Z' }, ignore: ['at'], calls: [{ kind: 'model', name: 'm', output: { text: 'ok' } }], ...o,
})

beforeAll(() => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  dir = join(mkdtempSync(join(repoRoot, '.data', 'bx-')), 'components', 'code', 'price-it')
  mkdirSync(join(dir, 'tests'), { recursive: true })
  comp = join(dir, 'component.ts')
  writeFileSync(comp, CODE)
})
afterAll(() => rmSync(join(dir, '..', '..', '..'), { recursive: true, force: true }))

describe('real test cases of a box', () => {
  it('saves a case once, with a unique name, and never twice for the same input and settings', () => {
    expect(addRecordedCase(dir, 'price', real())).toEqual({ added: true, name: 'run 1' })
    expect(addRecordedCase(dir, 'price', real({ name: 'again' }))).toEqual({ added: false, name: 'run 1', existing: 'run 1' })
    expect(addRecordedCase(dir, 'price', real({ input: { total: 20 }, expect: { total: 25, note: 'ok #1' } }))).toEqual({ added: true, name: 'run 1 (2)' })
    expect(readRecordedCases(dir).map((c) => c.name)).toEqual(['run 1', 'run 1 (2)'])
    expect(readFileSync(join(dir, 'tests', 'recorded.yaml'), 'utf8')).toMatch(/^# Real cases of this box/)
  })

  it('runs them with the settings and the model answers from the run, leaving out what changes every run', async () => {
    const lines = await runComponentCases(comp, join(dir, 'tests', 'cases.yaml'), 'price')
    expect(lines.map((l) => [l.name, l.status])).toEqual([
      ['price: loads', 'pass'],
      ['price: real case "run 1"', 'pass'],
      ['price: real case "run 1 (2)"', 'pass'],
    ])
  })

  it('says what changed when the code no longer gives the same answer', async () => {
    writeFileSync(comp, CODE.replace('input.total + config.fee', 'input.total + config.fee * 2'))
    const lines = await runComponentCases(comp, join(dir, 'tests', 'cases.yaml'), 'price')
    const bad = lines.find((l) => l.name === 'price: real case "run 1"')!
    expect(bad.status).toBe('fail')
    expect(bad.detail).toMatch(/^In the run it gave \{"total":15,"note":"ok #1"\}, now it gives \{"total":20,/)
    writeFileSync(comp, CODE)
  })

  it('reports a case "not run" when the box used something a case cannot give back', async () => {
    const other = join(dir, '..', 'other')
    mkdirSync(join(other, 'tests'), { recursive: true })
    writeFileSync(join(other, 'component.ts'), CODE)
    addRecordedCase(other, 'o', real({ name: 'with a database', needs: ['the database connection erp'] }))
    addRecordedCase(other, 'o', real({ name: 'no model answer', input: { total: 1 }, calls: [] }))
    const lines = await runComponentCases(join(other, 'component.ts'), join(other, 'tests', 'cases.yaml'), 'o')
    expect(lines.slice(1).map((l) => [l.status, l.detail])).toEqual([
      ['not run', 'In the run this box also used the database connection erp, which a test case cannot give back.'],
      ['not run', 'needs a model answer that this case did not record'],
    ])
  })

  it('a plain case fails when the box crashes, and is "not run" only when it needs something a case cannot give', async () => {
    const other = join(dir, '..', 'plain')
    mkdirSync(join(other, 'tests'), { recursive: true })
    writeFileSync(join(other, 'tests', 'cases.yaml'), 'cases:\n  - name: ten\n    input: { total: 10 }\n    expect: { total: 10 }\n')
    const run = async (file: string, code: string) => {
      writeFileSync(join(other, file), code)
      const lines = await runComponentCases(join(other, file), join(other, 'tests', 'cases.yaml'), 'p')
      return lines.slice(1).map((l) => [l.status, l.detail])
    }
    expect(await run('asks.ts', CODE)).toEqual([['not run', 'needs a model answer that this case did not record']])
    expect(await run('crashes.ts', CODE.replace('const note = ', "throw new Error('no such field')\n    const note = "))).toEqual([['fail', 'It threw: no such field']])
  })

  it('a box that reads ctx.signal runs its test cases', async () => {
    const ctx: any = caseContext()
    expect(ctx.signal).toBeInstanceOf(AbortSignal)
    expect(() => ctx.signal.throwIfAborted()).not.toThrow()
  })

  it('a case context gives plain values and recorded answers in order, and refuses the rest', async () => {
    const ctx: any = caseContext({ calls: [{ kind: 'tool', name: 'a', output: 1 }, { kind: 'tool', name: 'b', output: 2 }, { kind: 'tool', name: 'a', output: 3 }] })
    expect([ctx.attempt, ctx.dryRun]).toEqual([1, true])
    expect([await ctx.tools.call('b'), await ctx.tools.call('a'), await ctx.tools.call('a')]).toEqual([2, 1, 3])
    await expect(ctx.tools.call('a')).rejects.toThrow('needs a tool answer from a that this case did not record')
    expect(() => ctx.connections).toThrow('needs ctx.connections, which a test case cannot give back')
    expect(withoutPaths({ a: 1, b: { c: 2, d: 3 } }, ['b.c', 'x.y'])).toEqual({ a: 1, b: { d: 3 } })
  })

  it('a Build may not change the real cases', async () => {
    const root = join(dir, '..', '..', '..')
    const sandbox = mkdtempSync(join(repoRoot, '.data', 'bx-sb-'))
    try {
      mkdirSync(join(sandbox, 'components', 'code', 'price-it', 'tests'), { recursive: true })
      writeFileSync(join(sandbox, 'components', 'code', 'price-it', 'tests', 'recorded.yaml'), 'cases: []\n')
      writeFileSync(join(sandbox, 'components', 'code', 'price-it', 'component.ts'), CODE + '// rebuilt\n')
      const changes = await diffSandbox(root, sandbox, ['components/code/price-it/'])
      expect(changes.map((c) => [c.path, c.allowed]).sort()).toEqual([
        ['components/code/price-it/component.ts', true],
        ['components/code/price-it/tests/recorded.yaml', false],
      ])
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
