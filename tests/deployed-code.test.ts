/** The code stored in a deployment is what runs, also on a server that has another version of it in a client folder. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BundleCode } from '@ap/core'
import { createPlatform, type Platform } from '@ap/control-api'
import { loadServerBoxes } from '../apps/cli/src/boxes.ts'
import { removeDir, tempDir } from './tmp.ts'
import { manual } from './helpers.ts'

const T = 'acme'
const FILE = 'main/components/code/who/component.ts'
const YAML = 'workflow: flow\nnodes:\n  start: { use: triggers/manual }\n  who: { use: code/who, in: { n: $.trigger.n } }\nedges:\n  - start -> who\n'
/** The box says which code it is, in which process it runs, and what it can see of the server. */
const source = (says: string) => `import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({ kind: 'code', name: 'code/who', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ says: z.string(), pid: z.number(), sees: z.string() }),
  async run() { return { says: '${says}', pid: process.pid, sees: process.env.AP_TEST_SECRET ?? 'nothing' } } })
`
const stored = (says: string): BundleCode => ({ version: 1, components: { 'code/who': FILE }, files: { [FILE]: source(says) } })

const dir = tempDir('ap-deployed-code-')
let p: Platform
let boxes: { close(): void }
const answer = async (runId: string) => {
  const d = (await p.services.runs.get(T, runId))!
  expect([d.run.status, d.run.error]).toEqual(['finished', null])
  const out = d.nodes.find((n) => n.nodeId === 'who')!.output as { says: string; pid: number; sees: string }
  expect(out.pid).not.toBe(process.pid)
  expect(out.sees).toBe('nothing')
  return out.says
}
const run = async (bundleId: string) => {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'flow', input: { n: 1 }, triggerKind: 'api', bundleId })
  await p.engine.process(T, runId)
  return runId
}

beforeAll(async () => {
  process.env.AP_TEST_SECRET = 'planted-secret'
  const at = join(dir, 'clients', T, FILE)
  mkdirSync(join(at, '..'), { recursive: true })
  writeFileSync(at, source('folder'))
  p = await createPlatform({ components: [manual], env: { AP_BOX_ISOLATION: 'off' } })
  await p.services.admin.ensureTenant(T)
  boxes = await loadServerBoxes(p, { AP_CLIENTS_DIR: join(dir, 'clients'), AP_BOX_ISOLATION: 'off' })
}, 60_000)
afterAll(async () => {
  delete process.env.AP_TEST_SECRET
  boxes?.close()
  await p?.close()
  await removeDir(dir)
})

describe('two deployments of one workflow with different code', () => {
  it('each run their own in a run, a replay, a run again and a test, never the folder on the server', async () => {
    const one = await p.deployWorkflow(T, YAML, { code: stored('one'), codeRef: `clients/${T}/main` })
    const two = await p.deployWorkflow(T, YAML, { code: stored('two'), codeRef: `clients/${T}/main` })
    const first = await run(one.id)
    expect(await answer(first)).toBe('one')
    expect(await answer(await run(two.id))).toBe('two')
    // two is live by now: a replay stays on the code of the run, unless another deployment is asked for
    expect(await answer((await p.engine.replay({ tenantId: T, sourceRunId: first })).runId)).toBe('one')
    expect(await answer((await p.engine.replay({ tenantId: T, sourceRunId: first, bundleId: two.id })).runId)).toBe('two')
    expect(await answer((await p.engine.replayInput({ tenantId: T, workflow: 'flow', input: { n: 1 }, bundleId: one.id })).runId)).toBe('one')

    await p.services.tests.createCaseFromRun(T, first, { name: 'says one', expected: { who: { says: 'one' } }, pick: (o) => o })
    for (const [bundle, says] of [[one.id, 'one'], [two.id, 'two']] as const) {
      const { results } = await p.services.tests.scoreBundle(T, 'flow', bundle)
      expect(await answer(results[0]!.runId!)).toBe(says)
    }
  }, 180_000)

  it('one without code runs from its own mounted folder, and only from that', async () => {
    const old = await p.deployWorkflow(T, YAML, { codeRef: `clients/${T}/main` })
    expect(await answer(await run(old.id))).toBe('folder')
    // made in a console project, which puts its own name in front
    const project = await p.deployWorkflow(T, YAML, { codeRef: `projects/p1/clients/${T}/main` })
    expect(await answer(await run(project.id))).toBe('folder')
    for (const codeRef of [`clients/${T}/other`, 'clients/globex/main']) await expect(p.deployWorkflow(T, YAML, { codeRef }), codeRef).rejects.toThrow(/Deploy this workflow again/)
  }, 120_000)

  it('stored code cannot take the name of a library box', async () => {
    const at = 'main/components/triggers/manual/component.ts'
    const code: BundleCode = { version: 1, components: { 'triggers/manual': at }, files: { [at]: source('x').replace('code/who', 'triggers/manual') } }
    await expect(p.deployWorkflow(T, YAML, { code })).rejects.toThrow(/platform's own library/)
  })
})
