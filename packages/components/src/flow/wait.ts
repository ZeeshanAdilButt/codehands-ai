import { z } from 'zod'
import { InputError, exit, isPath, parseDuration, splitPath } from '@ap/core'
import type { WaitingContext } from '@ap/ports'
import { defineComponent } from '../define.ts'
import { AttachmentRef, domainOf } from '../schemas.ts'

const LONGEST = 366 * 86_400_000
/** What an email trigger gives, so every box that reads an email reads a reply too. */
const Reply = { messageId: z.string(), from: z.string(), fromDomain: z.string(), to: z.string().optional(), subject: z.string(), body: z.string(), attachments: z.array(AttachmentRef) }
const until = z.string().optional()

/** Lets time pass, or waits for the reply to an email. The run is saved and the worker lets go, so a wait of a month costs one row in the database. */
export default defineComponent({
  kind: 'wait',
  name: 'flow/wait',
  description: 'Waits before the next box: for a while (`for: 2h`), until a date from the data (`until`), or for the reply to an email the run sent (`sent`, from the box that sent it), at most that long. It has one exit, and with `sent` two: `message` with the reply, and `expired`. A date in the past goes on at once.',
  config: z.object({
    for: z.union([z.string(), z.number()]).optional().refine((v) => v === undefined || (parseDuration(v) ?? Infinity) <= LONGEST, 'is a duration like 30m, 2h or 3d, of at most 366d'),
  }),
  ports: (_config, given) => (given.sent === undefined ? ['default'] : ['message', 'expired']),
  input: z.object({
    /** A date (`2027-01-05`, the start of that day in UTC) or a date with a time. */
    until: z.string().optional(),
    /** The message id that the box which sent the email gave. */
    sent: z.string().optional(),
  }),
  output: z.object({ until, ...z.object(Reply).partial().shape }),
  outputs: ({ in: given }) => (given.sent === undefined ? z.object({ until: z.string() }) : z.object({ until, ...Reply })),
  check: ({ config, in: given, exits, nodes }) => {
    const wrong = (config.for !== undefined) === (given.until !== undefined) ? ['it needs either the setting "for" (like 2h or 3d) or the input "until" (a date), not both'] : []
    if (given.sent === undefined) return wrong
    const [root, box, field, more] = isPath(given.sent) ? splitPath(given.sent) : []
    if (root !== 'nodes' || field !== 'messageId' || more !== undefined || !nodes[box!]) wrong.push('"sent" names the box that sent the email, like $.nodes.ask.messageId')
    else if (nodes[box!]!.in.to === undefined) wrong.push(`"${box}" has no input "to", so nobody can say whose reply counts`)
    for (const e of ['message', 'expired']) if (!exits.includes(e)) wrong.push(`its exit "${e}" has to lead somewhere`)
    return wrong
  },
  async run({ input, config, ctx }) {
    const date = input.until === undefined ? undefined : new Date(input.until)
    if (date && Number.isNaN(date.getTime())) throw new InputError(`"${input.until}" is not a date, so the wait has no end`)
    if (date && date.getTime() - Date.now() > LONGEST) throw new InputError(`${input.until} is more than a year away, which is further than a run waits`)
    if (!date && config.for === undefined) throw new InputError('the date to wait until is missing')
    const time = date ? { until: date } : { forMs: parseDuration(config.for)! }
    if (!('sent' in input)) return { until: (await (ctx as WaitingContext).wait({ kind: 'time', ...time })).until! }
    // a replay sends nothing, so there is no message; how the wait ended comes from the record
    if (!input.sent && !ctx.dryRun) throw new InputError('the box that sent the email gave no message id, so a reply cannot be told from other mail')
    const w = await (ctx as WaitingContext).wait({ kind: 'message', sent: input.sent, ...time })
    if (w.state === 'expired') return exit('expired', { until: w.until })
    const mail = w.result as { messageId: string; from: string; to?: string; subject: string; body: string; attachments: z.infer<typeof AttachmentRef>[] }
    return exit('message', { until: w.until, ...mail, fromDomain: domainOf(mail.from) })
  },
})
