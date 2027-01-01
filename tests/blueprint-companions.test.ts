import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { combinedFakeModel, createPlatform, prepareWorkspaceForBlueprint, resolveFiles, type Platform } from '@ap/control-api'
import { createRegistry } from '@ap/components'
import { blueprintComponents, blueprints } from '../blueprints/index.ts'
import claims from '../blueprints/claim-first-notice/index.ts'
import letters from '../blueprints/referral-letters/index.ts'

/** Much like the console runs a sample: every blueprint is there, the workspace is prepared first, and the run is a draft. */
const T = 'shop'
let p: Platform
beforeAll(async () => {
  p = await createPlatform({ registry: createRegistry(blueprintComponents()), fakeModel: combinedFakeModel(blueprints.map((b) => b.fakeModel)), worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T)
  for (const bp of [letters, claims]) await prepareWorkspaceForBlueprint(p, bp, T)
  for (const [key, text] of Object.entries(claims.prompts)) if (!(await p.services.prompts.versions(T, key)).length) await p.services.prompts.addVersion(T, key, text, { label: 'draft' })
  for (const x of await p.services.connections.list(T)) await p.services.connections.upsert(T, { ...x, env: 'staging' } as never)
  const b = await p.services.deployments.createBundle(T, { workflow: claims.ir.workflow, ir: claims.ir, promptLabel: 'draft' })
  await p.services.deployments.setLabel(T, claims.ir.workflow, 'draft', b.id)
})
afterAll(() => p.close())

describe('the small workflows a blueprint brings along', () => {
  it('are on every label, so a draft run finds its specialist', async () => {
    for (const w of ['claim-motor', 'claim-home', 'referral-mail']) expect(Object.keys(await p.services.deployments.labels(T, w)).sort()).toEqual(['draft', 'live', 'staging'])
    const input = await resolveFiles(p, claims, T, claims.cases[0]!.input)
    const { runId } = await p.services.ingress.api(T, claims.ir.workflow, input, { requestId: 'one', label: 'draft' } as never)
    await p.worker.drain()
    const v = (await p.services.runs.get(T, runId))!
    expect([v.run.status, v.run.error]).toEqual(['finished', null])
    expect(v.nodes.map((n) => n.nodeId)).toEqual(claims.cases[0]!.expect.path)
    expect((v.nodes.find((n) => n.nodeId === 'page')!.output as any).page.stillNeeded).toEqual(['the police report or its number'])
    expect(await p.root.forTenant(T).query(`select status, meta->>'label' as label from runs where workflow = 'claim-motor'`)).toEqual([{ status: 'finished', label: 'draft' }])
  })
})
