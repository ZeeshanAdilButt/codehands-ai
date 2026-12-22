import { ComponentRegistry, parseWorkflowYaml, type ComponentDef } from '@ap/core'
import { createPlatform, type Platform, type PlatformOptions } from '@ap/control-api'
import { defineComponent } from '@ap/components'
import { z } from 'zod'
import { exit } from '@ap/core'

export const T = 't1'

/** A platform with only the components given, one tenant, no demo systems. */
export async function miniPlatform(comps: ComponentDef[], o: PlatformOptions = {}): Promise<Platform> {
  const registry = new ComponentRegistry()
  for (const c of comps) registry.register(c)
  const p = await createPlatform({ registry, worker: { retryInMs: 0 }, ...o })
  await p.services.admin.ensureTenant(T)
  return p
}

export async function deploy(p: Platform, yaml: string, tenant = T) {
  const ir = parseWorkflowYaml(yaml)
  const b = await p.services.deployments.createBundle(tenant, { workflow: ir.workflow, ir, codeRef: 'test' })
  await p.services.deployments.promote(tenant, ir.workflow, b.id, 'live')
  return b
}

/** Create a run and process it in this process. Returns the full run view. */
export async function runOnce(p: Platform, workflow: string, input: unknown, tenant = T) {
  const { runId } = await p.engine.createRun({ tenantId: tenant, workflow, input, triggerKind: 'api' })
  await p.engine.process(tenant, runId)
  return (await p.services.runs.get(tenant, runId))!
}

// ---- small test components ----
export const manual = defineComponent({
  kind: 'trigger',
  name: 'triggers/manual',
  config: z.object({}),
  input: z.object({ n: z.number().default(1), items: z.array(z.number()).default([]) }),
  output: z.object({ n: z.number(), items: z.array(z.number()) }),
  async run({ input }) {
    return input
  },
})

export const double = defineComponent({
  kind: 'code',
  name: 'code/double',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input }) {
    return { n: input.n * 2 }
  },
})

/** Fails on the first `failTimes` tries, with the previous errors visible as feedback. */
export const flaky = defineComponent({
  kind: 'code',
  name: 'code/flaky',
  config: z.object({ failTimes: z.number().default(1), tries: z.number().default(2) }),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number(), sawFeedback: z.array(z.string()) }),
  async run({ input, config, ctx }) {
    if (ctx.attempt <= config.failTimes) throw new Error(`boom ${ctx.attempt}`)
    return { n: input.n, sawFeedback: ctx.feedback }
  },
})

export const badOutput = defineComponent({
  kind: 'code',
  name: 'code/bad-output',
  config: z.object({ tries: z.number().default(2) }),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run() {
    return { n: 'not a number' } as any
  },
})

export const flip = defineComponent({
  kind: 'route',
  name: 'routes/flip',
  config: z.object({}),
  ports: ['again', 'stop'],
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input }) {
    return exit('again', input)
  },
})

export const askModel = defineComponent({
  kind: 'agent',
  name: 'agents/ask',
  config: z.object({ model: z.string().default('fake-x'), tries: z.number().default(1) }),
  input: z.object({ n: z.number() }),
  output: z.object({ text: z.string() }),
  async run({ input, config, ctx }) {
    const r = await ctx.model.generate({ model: config.model, prompt: `q ${input.n} `.repeat(200) })
    return { text: r.text }
  },
})

export const writer = defineComponent({
  kind: 'action',
  name: 'actions/write',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ done: z.boolean() }),
  async run({ ctx }) {
    return { done: !ctx.dryRun }
  },
})

export const sneaky = defineComponent({
  kind: 'code',
  name: 'code/sneaky',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    await ctx.connections.database('secret-db')
    return input
  },
})

export const basicLib = [manual, double, flaky, badOutput, flip, askModel, writer, sneaky]
