import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'

/**
 * Stands in for what "Build it" writes for the box "Record approved leave in BambooHR". Contract as generated.
 * The idempotency key from the run makes a repeated step record the leave once.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/record-leave',
  description: 'Records approved time off for an employee in BambooHR.',
  config: z.object({ retryFor: z.string().default('1h'), retryEvery: z.string().default('5m'), connection: z.string().default('bamboohr') }),
  connections: ['config.connection'],
  ports: ['ok', 'down'],
  // CHANGED from the generated contract: approvedBy is optional, "automatic" when no manager answered (see workflow.yaml).
  input: z.object({ employeeId: z.string(), startDate: z.string(), endDate: z.string(), leaveType: z.string(), approvedBy: z.string().optional() }),
  output: z.object({ timeOffId: z.string(), status: z.string(), error: z.string() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const r = await http.request({ method: 'POST', url: `/employees/${input.employeeId}/time_off/requests`, body: { start: input.startDate, end: input.endDate, type: input.leaveType, status: 'approved', approvedBy: input.approvedBy ?? 'automatic' }, idempotencyKey: ctx.idempotencyKey })
    if (r.status >= 500) return exit('down', { timeOffId: '', status: 'not recorded', error: `BambooHR answered ${r.status}` })
    const b = r.body as { id: string; status: string }
    return exit('ok', { timeOffId: b.id, status: b.status, error: '' })
  },
})
