import { z } from 'zod'
import { FatalError, exit } from '@ap/core'
import { defineComponent } from '@ap/components'

/** Monday to Friday between two ISO dates, both included. */
export function workingDays(start: string, end: string): number {
  const a = new Date(`${start}T00:00:00Z`)
  const b = new Date(`${end}T00:00:00Z`)
  let n = 0
  for (let d = a; d <= b; d = new Date(d.getTime() + 86400000)) if (d.getUTCDay() % 6 !== 0) n++
  return n
}

const output = z.object({
  employeeId: z.string(),
  employeeFound: z.boolean(),
  employeeName: z.string(),
  employeeEmail: z.string(),
  managerName: z.string(),
  managerEmail: z.string(),
  leaveType: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  workingDays: z.number(),
  balanceDays: z.number(),
  balanceEnough: z.boolean(),
  error: z.string(),
})

/**
 * Stands in for what "Build it" writes for the box "Check balance and manager in BambooHR". The config, input,
 * output and exits are the generated contract (clients/.../components/code/check-balance/contract.ts), unchanged.
 * Unpaid leave needs no balance. BambooHR answering 5xx leaves through `down`.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/check-balance',
  description: 'Finds the employee by email in BambooHR, reads the balance for the leave type and the manager.',
  config: z.object({ retryFor: z.string().default('1h'), retryEvery: z.string().default('5m'), connection: z.string().default('bamboohr') }),
  connections: ['config.connection'],
  ports: ['ok', 'down'],
  // CHANGED from the generated contract: the four fields come from extract-fields, whose `fields` the compiler
  // sees as "may be missing", so required strings were refused. "Is the request complete" runs first, so they are there.
  input: z.object({ senderEmail: z.string(), employeeName: z.string().optional(), startDate: z.string().optional(), endDate: z.string().optional(), leaveType: z.string().optional() }),
  output,
  async run({ input: raw, config, ctx }) {
    if (!raw.employeeName || !raw.startDate || !raw.endDate || !raw.leaveType) throw new FatalError('the leave request is not complete; "Is the request complete" should have stopped it', 'input_invalid')
    const input = raw as Required<typeof raw>
    const days = workingDays(input.startDate, input.endDate)
    const base = { employeeId: '', employeeFound: false, employeeName: input.employeeName, employeeEmail: input.senderEmail, managerName: '', managerEmail: '', leaveType: input.leaveType, startDate: input.startDate, endDate: input.endDate, workingDays: days, balanceDays: 0, balanceEnough: false, error: '' }
    const http = await ctx.connections.http(config.connection)
    const r = await http.request({ method: 'GET', url: `/employees?email=${encodeURIComponent(input.senderEmail)}` })
    if (r.status >= 500) return exit('down', { ...base, error: `BambooHR answered ${r.status}` })
    const emp = (r.body as any[])?.[0]
    if (!emp) return exit('ok', { ...base, error: `no employee with the email ${input.senderEmail}` })
    const balanceDays = Number(emp.balances?.[input.leaveType] ?? 0)
    const balanceEnough = input.leaveType === 'unpaid' || balanceDays >= days
    return exit('ok', { ...base, employeeId: emp.id, employeeFound: true, employeeName: emp.name, managerName: emp.managerName, managerEmail: emp.managerEmail, balanceDays, balanceEnough })
  },
})
