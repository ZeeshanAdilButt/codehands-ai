/** One client's box is that client's alone, whatever another client called theirs. */
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ComponentRegistry, parseWorkflowYaml } from '@ap/core'
import { analyzeWorkflow } from '@ap/runtime'
import { closeBoxes, loadClientComponents, setComponentImporter } from '@ap/builder'
import { createPlatform } from '@ap/control-api'
import { clientFolder } from '../packages/builder/test/box-fixture.ts'
import { deploy, manual, runOnce } from './helpers.ts'

const f = clientFolder()
setComponentImporter(f.importer())
afterAll(() => {
  setComponentImporter(undefined)
  closeBoxes()
})

/** Writes `clients/<workspace>/acme/components/<name>/component.ts` and says where that workspace's folder is. */
function box(workspace: string, name: string, value: number) {
  f.write(`../${workspace}/acme/components/${name}/component.ts`, `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({ kind: '${name.startsWith('actions') ? 'action' : 'code'}', name: '${name}', config: z.object({}), input: z.object({}), output: z.object({ fee: z.number() }), async run() { return { fee: ${value} } } })
`)
  // joined, because Linux does not go through a folder that is not there
  return join(f.dir, '..', workspace)
}

describe('boxes of two workspaces', () => {
  it('each run their own, and none replaces a box of the library', async () => {
    const library = { ...manual, name: 'actions/send-email' }
    const registry = new ComponentRegistry().register(manual).register(library)
    const p = await createPlatform({ registry })
    const fee = []
    for (const [workspace, value] of [['north', 5], ['south', 9]] as const) {
      await p.services.admin.ensureTenant(workspace)
      const loaded = await loadClientComponents(box(workspace, 'code/fee', value), registry.scoped(workspace))
      expect(loaded).toEqual({ loaded: ['code/fee'], failed: [] })
    }
    for (const workspace of ['north', 'south']) {
      await deploy(p, 'workflow: fee\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  a: { use: code/fee }\nedges:\n  - start -> a\n', workspace)
      const r = await runOnce(p, 'fee', {}, workspace)
      fee.push(r.events.find((e) => e.type === 'node.finished' && e.nodeId === 'a')!.data.output.fee)
    }
    expect(fee).toEqual([5, 9])
    expect(registry.has('code/fee')).toBe(false)

    const refused = await loadClientComponents(box('north', 'actions/send-email', 1), registry.scoped('north'))
    expect(refused.failed.map((x) => x.error)).toEqual([expect.stringContaining('platform\'s own library')])
    // the workflow that names it does not quietly get the library's box instead: it says why it cannot run
    const north = registry.scoped('north')
    expect(north.get('actions/send-email')).toBeUndefined()
    const flow = parseWorkflowYaml('workflow: send\nversion: 1\nnodes:\n  start: { use: triggers/manual }\n  a: { use: actions/send-email }\nedges:\n  - start -> a\n')
    expect(analyzeWorkflow(flow, north).errors.join(' ')).toMatch(/platform's own library/)
    expect(registry.scoped('south').get('actions/send-email')).toBe(library)
    await p.close()
  })
})
