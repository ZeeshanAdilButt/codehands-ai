import { z } from 'zod'
import { exit, modelRequestTarget, modelSpecSchema } from '@ap/core'
import { defineComponent } from '../define.ts'

/** Reads a message and picks one exit from a list of classes. */
export default defineComponent({
  kind: 'route',
  name: 'routes/classify',
  description: 'A model decides which kind of message this is and the run leaves through that exit.',
  config: z.object({
    prompt: z.string().default('route.kind'),
    model: modelSpecSchema,
    classes: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).min(2),
    tries: z.number().int().min(1).default(2),
  }),
  ports: (c) => c.classes,
  prompts: ['route.kind'],
  input: z.object({ subject: z.string(), body: z.string() }),
  output: z.object({ label: z.string(), reason: z.string().optional() }),
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { subject: input.subject, body: input.body, classes: config.classes.join(', ') })
    const hint = ctx.feedback.length ? `\n\nEarlier tries failed: ${ctx.feedback.join(' | ')}` : ''
    const res = await ctx.model.generate({
      ...modelRequestTarget(config.model),
      prompt: p.text + hint,
      meta: { promptKey: config.prompt },
      schema: { type: 'object', properties: { label: { type: 'string', enum: config.classes }, reason: { type: 'string' } }, required: ['label'] },
      // models that agree on the kind word their reason differently
      voteOn: ['label'],
    })
    const j = (res.json ?? {}) as { label?: string; reason?: string }
    if (!j.label || !config.classes.includes(j.label)) throw new Error(`label must be one of ${config.classes.join(', ')}, got ${JSON.stringify(j.label)}`)
    return exit(j.label, { label: j.label, reason: j.reason })
  },
})
