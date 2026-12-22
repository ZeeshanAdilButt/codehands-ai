import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { KIND_INFO } from '@ap/core'
import type { Tool } from '@ap/ports'
import { FakeHttp } from '@ap/adapters'
import { defineComponent, library } from '@ap/components'
import { createPlatform, prepareBuildJobs, type Platform } from '@ap/control-api'
import { parseWorkflowYaml } from '@ap/core'
import { manual, T } from './helpers.ts'

const CLAIM_CHECK = readFileSync(new URL('../workflows/claim-check/workflow.yaml', import.meta.url), 'utf8')
const mail = (id: string, body: string) => ({ messageId: id, from: 'Sam <sam@shop.example>', subject: 'Reply to customer', body, attachments: [] })

async function claimPlatform(): Promise<Platform> {
  const p = await createPlatform()
  await p.services.admin.ensureTenant(T)
  await p.deployWorkflow(T, CLAIM_CHECK, { by: 'test' })
  const m = p.services.memory
  const id = await m.propose(T, { scope: 'global', text: 'Refunds are issued within 14 days after the returned goods arrive.' })
  await m.approve(T, id, 'owner')
  const forCustomer = await m.propose(T, { scope: 'customer', scopeRef: 'acme', text: 'Acme gets free shipping on every order.' })
  await m.approve(T, forCustomer, 'owner')
  await m.propose(T, { scope: 'global', text: 'We ship to Mars on Tuesdays (not approved, so it counts for nothing).' })
  return p
}

async function runClaim(p: Platform, id: string, body: string, customer?: string) {
  const { runId } = await p.services.ingress.api(T, 'claim-check', mail(id, body), { requestId: id, customer })
  await p.worker.drain()
  return (await p.services.runs.get(T, runId))!
}

describe('the claim-check workflow (a new component, a new tool and a new workflow)', () => {
  it('supported text goes straight through; unsupported text waits for a person', async () => {
    const p = await claimPlatform()
    const ok = await runClaim(p, 'ok', 'Refunds are issued within 14 days after the returned goods arrive.')
    expect(ok.run.status).toBe('finished')
    const check = ok.nodes.find((n) => n.nodeId === 'check')!
    expect(check.port).toBe('supported')
    expect(check.output.results[0].evidence.text).toMatch(/14 days/)
    expect(ok.nodes.some((n) => n.nodeId === 'desk')).toBe(false)

    const bad = await runClaim(p, 'bad', 'Refunds are issued within 14 days after the returned goods arrive. We ship to Mars on Tuesdays.')
    expect(bad.run.status).toBe('waiting')
    const results = bad.nodes.find((n) => n.nodeId === 'check')!.output.results
    expect(results.map((r: any) => r.supported)).toEqual([true, false])
    await p.close()
  })

  it('a customer memory only counts for that customer', async () => {
    const p = await claimPlatform()
    const text = 'Acme gets free shipping on every order.'
    expect((await runClaim(p, 'a', text, 'acme')).run.status).toBe('finished')
    expect((await runClaim(p, 'b', text, 'other-co')).run.status).toBe('waiting')
    await p.close()
  })

  it('replay answers the memory lookup from the record, even after the memory is gone', async () => {
    const p = await claimPlatform()
    const ok = await runClaim(p, 'ok', 'Refunds are issued within 14 days after the returned goods arrive.')
    const [mem] = (await p.services.memory.list(T, 'approved')).filter((m) => m.scope === 'global')
    await p.services.memory.setStatus(T, mem.id, 'retired', 'owner')
    const rep = await p.engine.replay({ tenantId: T, sourceRunId: ok.run.id })
    expect(rep.status).toBe('finished')
    const r = (await p.services.runs.get(T, rep.runId))!
    expect(r.events.filter((e) => e.type === 'call.tool').every((e) => e.data.replayed === true)).toBe(true)
    expect(r.nodes.find((n) => n.nodeId === 'check')!.output).toEqual(ok.nodes.find((n) => n.nodeId === 'check')!.output)
    // and a fresh run now sees the retired memory as gone
    expect((await runClaim(p, 'again', 'Refunds are issued within 14 days after the returned goods arrive.')).run.status).toBe('waiting')
    await p.close()
  })

  it('the workflow compiles with no box missing a component', async () => {
    const p = await claimPlatform()
    expect(prepareBuildJobs(parseWorkflowYaml(CLAIM_CHECK), p.registry)).toEqual([])
    await p.close()
  })
})

describe('the component table', () => {
  it('every library component lives in the folder of its kind', () => {
    for (const c of library) expect(c.name.split('/')[0], c.name).toBe(KIND_INFO[c.kind].folder)
  })
})

describe('a client repo adds its own pieces without touching the platform', () => {
  it('a component, a tool and a connection kind plug in through createPlatform options', async () => {
    const shout: Tool = { name: 'shout', async call(input) { return { text: String((input as any).text).toUpperCase() } } }
    const loud = defineComponent({
      kind: 'code', name: 'code/loud', config: z.object({}), tools: ['shout'], connections: ['crm'],
      input: z.object({ n: z.number() }), output: z.object({ text: z.string(), crm: z.number() }),
      async run({ ctx }) {
        const text = (await ctx.tools.call<{ text: string }>('shout', { text: 'hello' })).text
        const crm = (await (await ctx.connections.http('crm')).request({ method: 'GET', url: '/ping' })).status
        return { text, crm }
      },
    })
    const crm = new FakeHttp().on('GET', '/ping', () => ({ status: 200, headers: {}, body: {} }))
    const p = await createPlatform({
      components: [manual, loud], tools: [shout],
      drivers: { http: { 'crm-kind': async () => crm } },
    })
    await p.services.admin.ensureTenant(T)
    await p.services.connections.upsert(T, { name: 'crm', env: 'live', kind: 'crm-kind', settings: {}, readOnly: true })
    await p.deployWorkflow(T, 'workflow: own\nnodes:\n  start: { use: triggers/manual }\n  l: { use: code/loud, in: { n: $.trigger.n } }\nedges:\n  - start -> l\n')
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'own', input: { n: 1 }, triggerKind: 'api' })
    expect((await p.engine.process(T, runId)).status).toBe('finished')
    expect((await p.services.runs.get(T, runId))!.nodes.find((n) => n.nodeId === 'l')!.output).toEqual({ text: 'HELLO', crm: 200 })
    await p.close()
  })
})
