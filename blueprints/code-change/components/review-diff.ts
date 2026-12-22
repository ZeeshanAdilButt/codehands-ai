import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { DiffReview, JobResult, TaskFields } from './schemas.ts'

/** A second reader looks at the diff before a person does: does it do what was asked, is anything risky or left over. */
export default defineComponent({
  kind: 'agent',
  name: 'agents/review-diff',
  description: 'Reviews the diff against the request and the test results, and lists comments for the person who approves.',
  config: z.object({ model: z.string(), prompt: z.string().default('review-diff.main'), tries: z.number().int().min(1).default(2), timeout: z.number().default(120) }),
  prompts: ['review-diff.main'],
  input: z.object({ task: TaskFields, job: JobResult }),
  output: DiffReview,
  async run({ input, config, ctx }) {
    const p = await ctx.prompt(config.prompt, { title: input.task.title, description: input.task.description, diff: input.job.diff, tests: input.job.tests.passed ? 'passed' : `failed: ${input.job.tests.outputTail}` })
    const hint = ctx.feedback.length ? `\n\nEarlier tries failed: ${ctx.feedback.join(' | ')}` : ''
    const res = await ctx.model.generate({ model: config.model, prompt: p.text + hint, meta: { promptKey: config.prompt }, schema: { type: 'object', properties: { verdict: { enum: ['approve', 'changes'] }, comments: { type: 'array' }, risk: { enum: ['low', 'medium', 'high'] } }, required: ['verdict', 'comments', 'risk'] } })
    const raw = (res.json ?? {}) as Record<string, unknown>
    // the files and the test result come from the runner, not from the model
    return DiffReview.parse({ ...raw, files: input.job.files, testsPassed: input.job.tests.passed })
  },
})
