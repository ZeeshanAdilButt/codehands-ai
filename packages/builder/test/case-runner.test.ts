import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runComponentCases } from '../src/index.ts'

/** What a box's own cases report: bad input that must be refused, who wrote a case, and every case counted. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
let root: string

const CODE = `import { z } from 'zod'
import { defineComponent } from '@ap/components'
export default defineComponent({
  kind: 'code',
  name: 'code/add-up',
  config: z.object({}),
  input: z.object({ lines: z.array(z.number()) }),
  output: z.object({ total: z.number() }),
  async run({ input }) {
    if (input.lines.some((n) => n < 0)) throw new Error('a line cannot be negative')
    if (input.lines.length === 3) return { total: (input.lines as any).missing.total }
    return { total: input.lines.reduce((a, b) => a + b, 0) }
  },
})
`

let n = 0
const run = async (cases: string, code: string | undefined = CODE) => {
  const dir = join(root, `c${++n}`)
  mkdirSync(join(dir, 'tests'), { recursive: true })
  writeFileSync(join(dir, 'component.ts'), code)
  writeFileSync(join(dir, 'tests', 'cases.yaml'), cases)
  return (await runComponentCases(join(dir, 'component.ts'), join(dir, 'tests', 'cases.yaml'), 'add')).slice(1)
}

beforeAll(() => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  root = mkdtempSync(join(repoRoot, '.data', 'cr-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('a case for bad input that must be refused', () => {
  it('passes when the contract or the box refuses it, and fails when an answer comes back', async () => {
    const lines = await run(`cases:
  - name: not a list
    input: { lines: nothing }
    refused: true
  - name: negative line
    input: { lines: [-1] }
    refused: true
  - name: accepted after all
    input: { lines: [1] }
    refused: true
`)
    expect(lines.map((l) => l.status)).toEqual(['pass', 'pass', 'fail'])
    expect(lines[0].detail).toContain('The contract refuses this input')
    expect(lines[1].detail).toBe('It refused the input: a line cannot be negative')
    expect(lines[2].detail).toBe('It should have refused this input, but it returned {"total":1}')
  })

  it('does not count a crash as refusing', async () => {
    const lines = await run('cases:\n  - name: crash\n    input: { lines: [1, 2, 3] }\n    refused: true\n')
    expect(lines.map((l) => l.status)).toEqual(['fail'])
    expect(lines[0].detail).toMatch(/^It crashed instead of refusing the input: /)
  })
})

describe('an error of the box that begins with "needs"', () => {
  const code = (body: string) => CODE.replace(/  async run[\s\S]*?\n  },\n/, `  async run({ input, ctx }) {\n    ${body}\n  },\n`)

  it('is a failure like any other error, and a refusal when the case wants one', async () => {
    const lines = await run(
      'cases:\n  - name: a total\n    input: { lines: [1] }\n    expect: { total: 1 }\n  - name: turned down\n    input: { lines: [] }\n    refused: true\n',
      code("throw new Error('needs a PO number')"),
    )
    expect(lines.map((l) => [l.status, l.detail])).toEqual([
      ['fail', 'It threw: needs a PO number'],
      ['pass', 'It refused the input: needs a PO number'],
    ])
  })

  it('is still not run when it is the case context that cannot give something', async () => {
    const cases = 'cases:\n  - name: a total\n    input: { lines: [1] }\n    expect: { total: 1 }\n  - name: turned down\n    input: { lines: [] }\n    refused: true\n'
    for (const body of ['await ctx.connections.erp.query()', 'await ctx.model.generate({} as any)']) {
      const lines = await run(cases, code(`${body}\n    return { total: 1 }`))
      expect(lines.map((l) => l.status)).toEqual(['not run', 'not run'])
    }
  })
})

describe('who wrote a case, and cases that did not run', () => {
  it('marks every case line with who wrote it, so the screen can count them', async () => {
    const lines = await run('cases:\n  - name: mine\n    input: { lines: [1] }\n    expect: { total: 1 }\n  - name: theirs\n    writtenBy: AI\n    kind: edge\n    input: { lines: [] }\n    expect: { total: 0 }\n')
    expect(lines.map((l) => [l.testCase, l.status])).toEqual([['own', 'pass'], ['ai', 'pass']])
  })

  it('lists a case without an input as not run', async () => {
    const lines = await run('cases:\n  - name: no input\n    expect: { total: 1 }\n')
    expect(lines).toEqual([{ name: 'add: no input', status: 'not run', detail: 'The case has no input, so it was not run.', testCase: 'own' }])
  })

  it('lists every case as not run when the component does not load', async () => {
    const lines = await run('cases:\n  - name: one\n    input: { lines: [1] }\n    expect: { total: 1 }\n', 'export const x = 1\n')
    expect(lines.map((l) => [l.name, l.status, l.testCase])).toEqual([['add: one', 'not run', 'own']])
  })
})
