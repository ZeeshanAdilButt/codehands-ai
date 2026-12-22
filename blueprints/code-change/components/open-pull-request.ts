import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { DiffReview, JobResult, Plan } from './schemas.ts'

/**
 * Opens a pull request on the code host with the patch, the plan, the test result and the review in its description.
 * Idempotent: the run and box make the key, so a retry never opens a second one. It carries the patch; getting a
 * branch onto the remote is the code host connector's job (see docs/blueprints.md).
 */
export default defineComponent({
  kind: 'action',
  name: 'actions/open-pull-request',
  description: 'Opens a pull request for the approved change on the code host.',
  config: z.object({ connection: z.string().default('github'), base: z.string().default('main') }),
  connections: ['github'],
  input: z.object({ repo: z.string(), title: z.string(), job: JobResult, plan: Plan, review: DiffReview }),
  output: z.object({ number: z.string(), status: z.string(), dryRun: z.boolean().optional() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const j = input.job
    const body = [
      input.plan.summary,
      '',
      '## Plan',
      ...input.plan.steps.map((s, i) => `${i + 1}. ${s}`),
      '',
      '## Tests',
      j.tests.passed ? `Passed: \`${j.tests.command}\`` : `Not passing: \`${j.tests.command}\``,
      '',
      '## Review notes',
      ...(input.review.comments.length ? input.review.comments.map((c) => `- ${c}`) : ['- none']),
      '',
      `Agent: ${j.agent}, ${j.attempt} ${j.attempt === 1 ? 'try' : 'tries'}. Files: ${j.files.join(', ')}`,
    ].join('\n')
    const res = await http.request({
      method: 'POST',
      url: `/repos/${input.repo}/pulls`,
      idempotencyKey: ctx.idempotencyKey,
      body: { title: input.title, body, head: j.branch, base: config.base, patch: j.diff },
    })
    if (res.status === 202 && (res.body as any)?.dryRun) return { number: 'dry-run', status: 'not sent', dryRun: true }
    if (res.status >= 300) throw new Error(`the code host answered ${res.status}: ${JSON.stringify(res.body)}`)
    const b = res.body as { id: string; status?: string }
    return { number: b.id, status: b.status ?? 'created' }
  },
})
