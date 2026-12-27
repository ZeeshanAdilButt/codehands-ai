import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createConsoleContext, type ConsoleContext } from '../src/index.ts'

/** Build it names examples to the AI. The nearest ones to a box that asks a model come from blueprints, not from the library folder. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const T = 'demo-shop'
const BOX = 'components/agents/summarize'
const CONTRACT = `import { z } from 'zod'
export const config = z.object({ model: z.string().default('fake-fast'), prompt: z.string().default('summarize.main') })
export const input = z.object({ subject: z.string(), body: z.string() })
export const output = z.object({ summary: z.string(), understood: z.boolean() })
`
/** Written the way the rules tell the AI to ask a model, so the type check covers that sentence too. */
const COMPONENT = `import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { config, input, output } from './contract.ts'
export default defineComponent({
  kind: 'agent', name: 'agents/summarize', description: 'Writes one sentence.', config, input, output, prompts: ['summarize.main'],
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { ...input })
    const res = await ctx.model.generate({ model: config.model, prompt: p.text, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(output, { io: 'input' }) })
    return output.parse(res.json)
  },
})
`
const WORKFLOW = `workflow: sorter
nodes:
  start: { use: triggers/email }
  summary:
    use: agents/summarize
    label: Write a one-sentence summary
    in: { subject: $.trigger.subject, body: $.trigger.body }
edges:
  - start -> summary
`
let c: ConsoleContext
let scratch: string

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'be-'))
  const put = (p: string, text: string) => {
    const at = join(scratch, 'clients', T, 'sorter', p)
    mkdirSync(dirname(at), { recursive: true })
    writeFileSync(at, text)
  }
  put('workflow.yaml', WORKFLOW)
  put('prompts/summarize.main.md', 'Summarize: {{subject}} {{body}}')
  put(`${BOX}/contract.ts`, CONTRACT)
  put(`${BOX}/tests/cases.yaml`, 'box: summary\ncases: []\n')
  c = await createConsoleContext({ repoRoot, clientsDir: join(scratch, 'clients'), dataDir: join(scratch, 'data'), memory: true, env: {} })
}, 120000)
afterAll(async () => {
  await c?.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('the examples of a build', () => {
  it('are all in the working copy, with the shapes they import, and the model call in the rules type-checks', async () => {
    const builds = c.buildsFor(T)
    const provider = new ScriptedProvider([{ files: [{ path: `${BOX}/component.ts`, content: COMPONENT }], notes: 'x' }])
    const { id } = builds.start('sorter', 'all', provider, { repairs: 0 })
    await builds.idle()
    const rec = builds.get(id)!
    const task = readFileSync(join(rec.sandbox!, 'BUILD_TASK.md'), 'utf8')
    const named = /Examples to read first: (.*)/.exec(task)![1].split(', ')
    expect(named).toHaveLength(3)
    expect(named.some((p) => p.endsWith('/component.ts')), named.join(', ')).toBe(true) // at least one from a blueprint
    for (const p of named) {
      const code = readFileSync(join(rec.sandbox!, p), 'utf8')
      expect(code).toContain('ctx.model.generate(')
      if (code.includes("'./schemas.ts'")) expect(existsSync(join(rec.sandbox!, dirname(p), 'schemas.ts'))).toBe(true)
    }
    expect(provider.calls[0].system).toContain('ctx.model.generate(')
    expect(rec.checks.find((x) => x.name === 'Type check')).toMatchObject({ status: 'pass' })
  }, 120000)
})
