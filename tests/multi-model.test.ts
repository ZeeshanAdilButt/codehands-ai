import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { modelSpecSchema, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { createPlatform } from '@ap/control-api'

const TENANT = 'multi-model-test'

const WORKFLOW_YAML = `
workflow: multi-model-demo
nodes:
  email:
    use: triggers/email
    config: { mailbox: orders }
  kind:
    use: routes/classify
    config:
      prompt: route.kind
      classes: [order, other]
      tries: 2
      model:
        strategy: cascade
        tiers:
          - { model: fake-fast, maxTries: 1 }
          - { model: fake-strong, maxTries: 1 }
    in: { subject: $.trigger.subject, body: $.trigger.body }
  read:
    use: agents/read-order
    config:
      prompt: read-order.main
      tries: 2
      model:
        strategy: fallback
        models: [fake-down, fake-backup]
    in: { text: $.trigger.body, customer: $.trigger.fromDomain }
edges:
  - email -> kind
  - kind.order -> read
`

describe('multi-model workflow execution (Phase 3)', () => {
  it('escalates cascade tiers across Harness retry attempts and falls back on 429', async () => {
    const p = await createPlatform({
      fakeModel: (req) => {
        if (req.model === 'fake-fast') return { label: 'not-a-valid-class' }
        if (req.model === 'fake-strong') return { label: 'order', reason: 'strong model fixed it' }
        if (req.model === 'fake-down') throw new Error('429 rate limit')
        if (req.model === 'fake-backup') {
          return {
            customerName: 'acme',
            poNumber: 'PO-100',
            lines: [{ sku: 'SKU-1', description: 'Widget', qty: 2, unitPrice: 10 }],
          }
        }
        throw new Error(`unexpected model ${req.model}`)
      },
    })

    try {
      await p.services.admin.ensureTenant(TENANT)
      await p.services.prompts.addVersion(TENANT, 'route.kind', 'Classify: {{subject}} {{body}} {{classes}}', { label: 'live' })
      await p.services.prompts.addVersion(TENANT, 'read-order.main', 'Read: {{text}} ({{customer}})', { label: 'live' })

      const ir = parseWorkflowYaml(WORKFLOW_YAML)
      const bundle = await p.services.deployments.createBundle(TENANT, { workflow: 'multi-model-demo', ir })
      await p.services.deployments.setLabel(TENANT, 'multi-model-demo', 'live', bundle.id)

      const { runId } = await p.services.ingress.api(TENANT, 'multi-model-demo', {
        messageId: 'msg-1',
        from: 'buyer@acme.test',
        subject: 'New PO',
        body: '2x SKU-1',
      })
      await p.worker.drain()

      const run = await p.services.runs.get(TENANT, runId)
      expect(run?.run.status).toBe('finished')

      const kindNode = run!.nodes.find((n) => n.nodeId === 'kind')
      const readNode = run!.nodes.find((n) => n.nodeId === 'read')
      expect(kindNode?.model).toBe('fake-strong')
      expect(readNode?.model).toBe('fake-backup')

      // Verify fake-fast was tried on attempt 1, then fake-strong on attempt 2
      expect(p.fake.calls.map((c) => c.model)).toEqual(['fake-fast', 'fake-strong', 'fake-down', 'fake-backup'])

      // Retune `kind` to a single fast model via bundle nodeConfig and replay
      const retuned = await p.services.deployments.retune(TENANT, bundle.id, {
        nodeConfig: {
          kind: {
            model: {
              strategy: 'fallback',
              models: ['fake-strong'],
            },
          },
        },
      })
      const replayRes = await p.engine.replay({
        tenantId: TENANT,
        sourceRunId: runId,
        bundleId: retuned.id,
        allowLiveModel: true,
      })
      const replayed = await p.services.runs.get(TENANT, replayRes.runId)
      expect(replayed?.run.status).toBe('finished')
      expect(replayed!.nodes.find((n) => n.nodeId === 'kind')?.model).toBe('fake-strong')

      // Capabilities in AdminService + per-box comparison in TestService
      await p.services.admin.upsertModel(TENANT, {
        name: 'fake-strong',
        provider: 'fake',
        inputPerMTok: 10,
        outputPerMTok: 20,
        capabilities: ['json', 'tools'],
        contextWindow: 128000,
      })
      const info = await p.services.admin.modelInfo(TENANT, 'fake-strong')
      expect(info?.capabilities).toEqual(['json', 'tools'])
      expect(info?.contextWindow).toBe(128000)

      await p.services.tests.createCaseFromRun(TENANT, runId, { name: 'case-1' })
      await p.services.tests.scoreBundle(TENANT, 'multi-model-demo', bundle.id)
      await p.services.tests.scoreBundle(TENANT, 'multi-model-demo', retuned.id)
      const comparison = await p.services.tests.compareBundles(TENANT, 'multi-model-demo', [bundle.id, retuned.id])
      expect(comparison).toHaveLength(2)
      expect(comparison.every((c) => c.score === 1)).toBe(true)
      expect(comparison[0].boxes.find((b) => b.nodeId === 'kind')?.models).toContain('fake-strong')
    } finally {
      await p.close()
    }
  })

  it('lets a vote on an order pass when only the notes differ, and not when a quantity does', async () => {
    const order = (qty: number, notes?: string) => ({ customerName: 'acme', poNumber: 'PO-100', currency: 'USD', lines: [{ sku: 'SKU-1', description: 'Widget', qty, unitPrice: 10 }], ...(notes ? { notes } : {}) })
    const p = await createPlatform({
      fakeModel: (req) => (req.model === 'fake-a' ? order(2, 'No currency on the order, so USD was used.') : order(/three/.test(req.prompt) ? 3 : 2)),
    })
    try {
      await p.services.admin.ensureTenant(TENANT)
      await p.services.prompts.addVersion(TENANT, 'read-order.main', 'Read: {{text}} ({{customer}})', { label: 'live' })
      const ir = parseWorkflowYaml(`
workflow: vote-on-order
nodes:
  email:
    use: triggers/email
    config: { mailbox: orders }
  read:
    use: agents/read-order
    config:
      prompt: read-order.main
      tries: 1
      model: { strategy: consensus, mode: unanimous, models: [fake-a, fake-b] }
    in: { text: $.trigger.body, customer: $.trigger.fromDomain }
edges:
  - email -> read
`)
      const bundle = await p.services.deployments.createBundle(TENANT, { workflow: 'vote-on-order', ir })
      await p.services.deployments.setLabel(TENANT, 'vote-on-order', 'live', bundle.id)
      const run = async (messageId: string, body: string) => {
        const { runId } = await p.services.ingress.api(TENANT, 'vote-on-order', { messageId, from: 'buyer@acme.test', subject: 'New PO', body })
        await p.worker.drain()
        return (await p.services.runs.get(TENANT, runId))!.run
      }
      expect((await run('vote-1', '2x SKU-1')).status).toBe('finished')
      const apart = await run('vote-2', 'three SKU-1')
      expect(apart.status).toBe('failed')
      expect(JSON.stringify(apart.error)).toMatch(/models disagreed/)
    } finally {
      await p.close()
    }
  })

  it('does not override an explicit single-model request with the box policy', async () => {
    const cheapRoleComp = defineComponent({
      kind: 'agent',
      name: 'agents/role-override-check',
      description: 'Calls an explicit single model even when box config.model is a policy.',
      config: z.object({ model: modelSpecSchema, roleModel: z.string() }),
      input: z.object({ text: z.string() }),
      output: z.object({ used: z.string() }),
      async run({ input, config, ctx }) {
        const res = await ctx.model.generate({ model: config.roleModel, prompt: input.text })
        return { used: res.model }
      },
    })

    const p = await createPlatform({
      components: [cheapRoleComp],
      fakeModel: (req) => ({ ok: true, model: req.model }),
    })

    try {
      await p.services.admin.ensureTenant(TENANT)
      const ir = parseWorkflowYaml(`
workflow: role-override-demo
nodes:
  t:
    use: triggers/email
    config: { mailbox: orders }
  box:
    use: agents/role-override-check
    config:
      model:
        strategy: fallback
        models: [fake-main, fake-main2]
      roleModel: fake-cheap
    in: { text: $.trigger.body }
edges:
  - t -> box
`)
      const bundle = await p.services.deployments.createBundle(TENANT, { workflow: 'role-override-demo', ir })
      await p.services.deployments.setLabel(TENANT, 'role-override-demo', 'live', bundle.id)

      const { runId } = await p.services.ingress.api(TENANT, 'role-override-demo', {
        messageId: 'msg-role-1',
        from: 'a@b.test',
        subject: 'hi',
        body: 'compact me',
      })
      await p.worker.drain()

      const run = await p.services.runs.get(TENANT, runId)
      expect(run?.run.status).toBe('finished')
      expect(p.fake.calls.map((c) => c.model)).toEqual(['fake-cheap'])
      expect(run?.nodes.find((n) => n.nodeId === 'box')?.model).toBe('fake-cheap')
    } finally {
      await p.close()
    }
  })
})
