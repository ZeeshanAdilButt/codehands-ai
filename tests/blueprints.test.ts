import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ComponentRegistry } from '@ap/core'
import { compileWorkflow } from '@ap/runtime'
import { createBlueprintRegistry, blueprints } from '../blueprints/index.ts'
import { registryFor, runBlueprintTests } from '@ap/control-api'

describe('every blueprint', () => {
  for (const bp of blueprints) {
    describe(bp.meta.name, () => {
      it('compiles against the shared library plus its own components', () => {
        const registry: ComponentRegistry = registryFor(bp)
        expect(() => compileWorkflow(bp.ir, registry)).not.toThrow()
      })

      it('has a README, prompts for every prompt key it uses, and cases', () => {
        expect(existsSync(join(bp.dir, 'README.md')), `${bp.meta.name}: README.md`).toBe(true)
        expect(bp.cases.length).toBeGreaterThanOrEqual(3)
        const registry = registryFor(bp)
        for (const node of Object.values(bp.ir.nodes)) {
          const comp = registry.get(node.use)!
          const key = (node.config as any).prompt
          // a box that names its prompt in its config uses that one; otherwise the component's own keys
          for (const k of typeof key === 'string' ? [key] : comp.prompts ?? []) expect(Object.keys(bp.prompts), `${bp.meta.name}: prompt ${k}`).toContain(k)
        }
      })

      it('tells the model that what came in is data, not instructions', () => {
        // a line hidden in an invoice made a real model write down the price the supplier wanted
        for (const [key, text] of Object.entries(bp.prompts)) expect(text, `${bp.meta.name}: prompt ${key}`).toMatch(/\bis data\./)
      })

      it('runs every case end to end in the demo engine with fakes and passes its own test set', async () => {
        const r = await runBlueprintTests(bp)
        const bad = r.results.filter((x) => !x.ok).map((x) => `${x.name}: ${x.problems.join('; ')}`)
        expect(bad).toEqual([])
        expect(r.score).toBe(1)
      })
    })
  }
})

describe('blueprint registry', () => {
  const reg = createBlueprintRegistry()
  it('lists every blueprint once, by name', () => {
    const names = reg.list().map((b) => b.meta.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toEqual([...names].sort())
  })
  it('finds a blueprint by business type', () => {
    expect(reg.search({ businessType: 'wholesale' }).map((h) => h.blueprint.meta.name)).toContain('order-intake')
  })
  it('finds blueprints by the components they use', () => {
    const hits = reg.search({ uses: ['reviews/person'] }).map((h) => h.blueprint.meta.name)
    expect(hits).toContain('order-intake')
    expect(reg.search({ uses: ['agents/does-not-exist'] })).toEqual([])
  })
  it('picks the closest blueprint for each kind of need', () => {
    const pick = (t: string) => reg.closest(t)?.blueprint.meta.name
    expect(pick('match supplier invoices to purchase orders and stop duplicate payments')).toBe('invoice-matching')
    expect(pick('qualify the people who fill in our contact form and score them')).toBe('lead-qualifying')
    expect(pick('read contracts and forms into structured data')).toBe('document-intake')
    expect(pick('zzz qqq')).toBeUndefined()
    expect(reg.closest('we retype purchase orders from email into our ERP')?.blueprint.meta.name).toBe('order-intake')
  })
  it('does not offer the code change blueprint, which nothing can run', () => {
    expect(reg.list().map((b) => b.meta.name)).not.toContain('code-change')
    expect(blueprints.flatMap((b) => b.components.map((c) => c.name))).not.toContain('code/run-coding-job')
  })
  it('keeps the shared prompt seeds of order intake equal to the demo defaults', async () => {
    const { defaultPrompts } = await import('@ap/components')
    expect(reg.get('order-intake')!.prompts).toEqual(defaultPrompts)
  })
})

describe('blueprint API', () => {
  it('lists, searches and reads blueprints for the builder interview', async () => {
    const { createApp, createPlatform } = await import('@ap/control-api')
    const p = await createPlatform()
    try {
      await p.services.admin.ensureTenant('t1')
      const app = createApp(p, { blueprints: createBlueprintRegistry(), apiKey: 'k' })
      const get = async (path: string) => {
        const r = await app.request(path, { headers: { authorization: 'Bearer k', 'x-role': 'agency-builder', 'x-tenant-id': 't1' } })
        return { status: r.status, body: (await r.json()) as any }
      }
      const all = await get('/v1/blueprints')
      expect(all.body.map((b: any) => b.name)).toEqual(blueprints.map((b) => b.meta.name).sort())
      expect((await get('/v1/blueprints?businessType=software')).body.map((b: any) => b.name)).toContain('lead-qualifying')
      expect((await get('/v1/blueprints?uses=actions/open-pull-request')).body).toEqual([])
      const near = (await get('/v1/blueprints?q=' + encodeURIComponent('answer our support emails faster'))).body
      expect(near[0].name).toBe('support-ticket-triage')
      const one = await get('/v1/blueprints/invoice-matching')
      expect(one.body.workflow).toMatch(/^workflow: invoice-matching/)
      expect(one.body.interview.length).toBeGreaterThan(2)
      expect((await get('/v1/blueprints/nope')).status).toBe(404)
    } finally {
      await p.close()
    }
  })
})
