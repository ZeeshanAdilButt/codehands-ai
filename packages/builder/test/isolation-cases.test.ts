/** Test cases of new code (Build it, the Code tab) run in the box's own process, with a time limit. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contractOf } from '../src/ai-cases.ts'
import { runComponentCases } from '../src/build.ts'
import { checkPart } from '../src/isolation/stand-in.ts'
import { setComponentImporter } from '../src/client.ts'
import { closeBoxes } from '../src/isolation/runner.ts'
import { clientFolder } from './box-fixture.ts'

const f = clientFolder()
beforeAll(() => setComponentImporter(f.importer()))
afterAll(() => {
  setComponentImporter(undefined)
  closeBoxes()
})

function box(name: string, contract: { input: string }, body: string, cases: string) {
  const file = f.write(`components/code/${name}/component.ts`, `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({ kind: 'code', name: 'code/${name}', config: z.object({}), input: ${contract.input}, output: z.object({ got: z.any() }), async run({ input, ctx }: any) { ${body} } })
`)
  return runComponentCases(file, f.write(`components/code/${name}/tests/cases.yaml`, cases), name)
}

describe('the test cases of a box run apart', () => {
  it('leaves the input to the box to judge, with its real shapes', async () => {
    const lines = await box('coerce', { input: 'z.object({ n: z.coerce.number().refine((n) => n > 0) })' }, 'return { got: input.n + 1 }', `cases:
  - { name: text, input: { n: "5" }, expect: { got: 6 } }
  - { name: negative, input: { n: -1 }, refused: true }
`)
    expect(lines.map((l) => [l.name, l.status])).toEqual([['coerce: loads', 'pass'], ['coerce: text', 'pass'], ['coerce: negative', 'pass']])
  })

  it('gives up on a case that never ends, and never counts that as a refusal; no secret reaches a result', async () => {
    process.env.AP_TEST_SECRET = 'planted-secret'
    const lines = await box('loop', { input: 'z.object({ n: z.number() })' }, "if (input.n === 1) for (;;) {}; const p = 'proc' + 'ess'; return { got: (0, eval)(p).env.AP_TEST_SECRET ?? 'none' }", `cases:
  - { name: forever, input: { n: 1 }, refused: true }
  - { name: secret, input: { n: 2 }, expect: { got: none } }
`)
    delete process.env.AP_TEST_SECRET
    expect(lines.map((l) => l.status)).toEqual(['pass', 'fail', 'pass'])
    expect(lines[1].detail).toBe('It did not finish in 30 seconds')
    expect(JSON.stringify(lines)).not.toContain('planted-secret')
  }, 90_000)

  it('reads a contract.ts in a process of its own too', async () => {
    f.write('components/code/c/contract.ts', "import { z } from 'zod'\nexport const config = z.object({})\nexport const input = z.object({ n: z.number(), by: z.string().default(process.env.AP_TEST_SECRET ?? 'none') })\nexport const output = z.object({ total: z.number() })\n")
    process.env.AP_TEST_SECRET = 'planted-secret'
    const contract = (await contractOf(f.dir, 'code/c'))!
    delete process.env.AP_TEST_SECRET
    expect(Object.keys(contract.output!.shape!)).toEqual(['total'])
    expect(contract.input!.safeParse({ n: 1 }).success).toBe(true)
    expect((contract.input as any).parse({ n: 1 }).by).toBe('none')
    expect(await checkPart(contract, 'input', { n: 'x' })).toMatchObject([{ path: ['n'] }])
  })
})
