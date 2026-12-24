import { z } from 'zod'
import { InputError, parseDuration } from '@ap/core'
import type { WaitingContext } from '@ap/ports'
import { defineComponent } from '../define.ts'

const LONGEST = 366 * 86_400_000

/** Lets time pass. The run is saved and the worker lets go, so a wait of a month costs one row in the database. */
export default defineComponent({
  kind: 'wait',
  name: 'flow/wait',
  description: 'Waits before the next box: for a while (`for: 2h`), or until a date from the data (`until`). A date in the past goes on at once.',
  config: z.object({
    for: z.union([z.string(), z.number()]).optional().refine((v) => v === undefined || (parseDuration(v) ?? Infinity) <= LONGEST, 'is a duration like 30m, 2h or 3d, of at most 366d'),
  }),
  input: z.object({
    /** A date (\`2027-01-05\`, the start of that day in UTC) or a date with a time. */
    until: z.string().optional(),
  }),
  output: z.object({ until: z.string() }),
  check: ({ config, in: given }) => ((config.for !== undefined) === (given.until !== undefined) ? ['it needs either the setting "for" (like 2h or 3d) or the input "until" (a date), not both'] : []),
  async run({ input, config, ctx }) {
    const until = input.until === undefined ? undefined : new Date(input.until)
    if (until && Number.isNaN(until.getTime())) throw new InputError(`"${input.until}" is not a date, so the wait has no end`)
    if (until && until.getTime() - Date.now() > LONGEST) throw new InputError(`${input.until} is more than a year away, which is further than a run waits`)
    if (!until && config.for === undefined) throw new InputError('the date to wait until is missing')
    const w = await (ctx as WaitingContext).wait(until ? { kind: 'time', until } : { kind: 'time', forMs: parseDuration(config.for)! })
    return { until: w.until! }
  },
})
