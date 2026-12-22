import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Plan, TaskFields } from './schemas.ts'

/** Writes a short plan for the change, for a person to approve before any code is written. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/plan-change',
  description: 'Turns a change request into a short plan: what will change, in which files, how risky it is.',
  config: z.object({ model: z.string(), prompt: z.string().default('plan-change.main'), tries: z.number().int().min(1).default(2), timeout: z.number().default(120) }),
  prompts: ['plan-change.main'],
  input: z.object({ task: TaskFields }),
  output: Plan,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { title: input.task.title, description: input.task.description, repo: input.task.repo })
    const hint = ctx.feedback.length ? `\n\nEarlier tries failed: ${ctx.feedback.join(' | ')}` : ''
    const res = await ctx.model.generate({ model: config.model, prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(Plan, { io: 'input' }) })
    return Plan.parse(res.json)
  },
})
