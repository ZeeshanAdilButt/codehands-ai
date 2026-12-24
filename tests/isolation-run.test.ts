/** A client's box run in its own process behaves as it does inside the server. */
import { afterAll, describe, expect, it } from 'vitest'
import type { ComponentDef } from '@ap/core'
import * as coreNs from '@ap/core'
import * as portsNs from '@ap/ports'
import * as componentsNs from '@ap/components'
import * as zodNs from 'zod'
import { closeBoxes, esbuildImporter, registerHostModules } from '@ap/builder'
import { analyzeWorkflow } from '@ap/runtime'
import { parseWorkflowYaml, ComponentRegistry } from '@ap/core'
import { clientFolder } from '../packages/builder/test/box-fixture.ts'
import { deploy, manual, miniPlatform, runOnce } from './helpers.ts'

registerHostModules({ zod: zodNs, '@ap/core': coreNs, '@ap/ports': portsNs, '@ap/components': componentsNs })
const f = clientFolder()
const here = esbuildImporter({ cacheDir: `${f.base}/in-process` })
const apart = f.importer()
afterAll(closeBoxes)

/** The same file, once imported into this process and once as a stand-in. */
async function both(name: string, source: string): Promise<[ComponentDef, ComponentDef]> {
  const file = f.write(`components/${name}/component.ts`, source)
  return [(await here(file)).default as ComponentDef, (await apart(file)).default as ComponentDef]
}

const sizes = `
import { defineComponent, exit } from '@ap/core'
import { z } from 'zod'
export default defineComponent({
  kind: 'route', name: 'routes/size', ports: ['big', 'small'],
  config: z.object({ limit: z.number().default(10) }),
  input: z.object({ n: z.number(), note: z.string().optional(), lines: z.array(z.object({ qty: z.number().default(1) })).default([]) }),
  output: z.object({ n: z.number(), count: z.number(), note: z.string().optional() }),
  async run({ input, config }: any) { return exit(input.n > config.limit ? 'big' : 'small', { n: input.n, count: input.lines.length, note: input.note }) },
})
`
const twice = `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({
  kind: 'code', name: 'code/twice', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }),
  async run({ input }: any) { return { n: input.n * 2 } },
})
`
const yaml = `workflow: sizes
version: 1
nodes:
  start: { use: triggers/manual }
  size: { use: routes/size, in: { n: $.trigger.n, note: $.trigger.missing } }
  big: { use: code/twice, in: { n: $.nodes.size.n } }
  small: { use: code/twice, in: { n: $.nodes.size.count, typo: $.trigger.n } }
edges:
  - start -> size
  - size.big -> big
  - size.small -> small
`
const outputs = (events: any[]) => events.map((e) => [e.type, e.nodeId ?? null, e.data?.port ?? null, e.data?.output ?? null])

describe('a box run apart from the server', () => {
  it('gives the compiler the same errors and warnings, and a run the same events', async () => {
    const [sizeHere, sizeApart] = await both('routes/size', sizes)
    const [twiceHere, twiceApart] = await both('code/twice', twice)
    const registry = (defs: ComponentDef[]) => defs.reduce((r, d) => r.register(d), new ComponentRegistry().register(manual))
    const inProcess = analyzeWorkflow(parseWorkflowYaml(yaml), registry([sizeHere, twiceHere]))
    const isolated = analyzeWorkflow(parseWorkflowYaml(yaml), registry([sizeApart, twiceApart]))
    expect([isolated.errors, isolated.warnings]).toEqual([inProcess.errors, inProcess.warnings])

    const good = yaml.replace(', note: $.trigger.missing', '').replace(', typo: $.trigger.n', '')
    const runs = []
    for (const comps of [[sizeHere, twiceHere], [sizeApart, twiceApart]]) {
      const p = await miniPlatform([manual, ...comps])
      await deploy(p, good)
      runs.push([await runOnce(p, 'sizes', { n: 50 }), await runOnce(p, 'sizes', { n: 3 })])
      await p.close()
    }
    for (const [a, b] of [[runs[0][0], runs[1][0]], [runs[0][1], runs[1][1]]]) {
      expect([b.run.status, b.run.error]).toEqual(['finished', null])
      expect(outputs(b.events)).toEqual(outputs(a.events))
    }
  })

  it('refuses a bad input once, with the same words, whatever on_fail says', async () => {
    const [a, b] = await both('code/twice', twice)
    const bad = `workflow: bad\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  t: { use: code/twice, in: { n: $.trigger.word }, config: { tries: 3, on_fail: skip } }\nedges:\n  - start -> t\n`
    const ran = []
    for (const comp of [a, b]) {
      const loose = { ...manual, output: zodNs.any(), input: zodNs.any() } as ComponentDef
      const p = await miniPlatform([loose, comp])
      await deploy(p, bad)
      ran.push(await runOnce(p, 'bad', { word: 'x' }))
      await p.close()
    }
    expect([ran[1].run.status, ran[1].run.error]).toEqual([ran[0].run.status, ran[0].run.error])
    expect(ran[1].run.error).toContain('input is not valid')
    expect(outputs(ran[1].events)).toEqual(outputs(ran[0].events))
  })
})
