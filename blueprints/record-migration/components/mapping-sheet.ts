import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { convert, problemsOf } from './mapping.ts'
import { groupsOf, MappingLine, OldRecord, Sheet, Target } from './schemas.ts'

/** Turns what the agent found into one line for each old field, and tries it on every record. What it did not finish is open. */
export default defineComponent({
  kind: 'code',
  name: 'code/mapping-sheet',
  description: 'Makes the table that the owner of the data agrees: one line for each old field, open where nothing usable was proposed. `why` says what is open, or how many records the proposal would move in a trial.',
  config: z.object({}),
  input: z.object({
    facts: z.record(z.string(), z.any()),
    agent: z.object({ status: z.string(), reason: z.string().optional(), detail: z.string().optional() }),
    fields: z.array(z.string()), records: z.array(OldRecord), targets: z.array(Target),
  }),
  output: z.object({ sheet: Sheet, why: z.array(z.string()) }),
  async run({ input }) {
    const mapping = input.fields.map((from): MappingLine => {
      const fact = input.facts[from]
      const line = MappingLine.safeParse({ ...(typeof fact === 'object' ? fact : {}), from })
      return line.success && line.data.how ? line.data : MappingLine.parse({ from, how: 'open' })
    })
    const why = input.agent.status === 'done' ? [] : [`The agent stopped before it was finished: ${input.agent.detail ?? input.agent.reason ?? 'no reason given'}`]
    const problems = problemsOf(mapping, input.fields, input.targets)
    if (problems.length) return { sheet: { mapping }, why: [...why, ...problems] }
    const { issues } = convert(input.records, mapping, input.targets)
    const odd = new Set(issues.map((i) => i.number)).size
    return { sheet: { mapping }, why: [...why, `In a trial ${input.records.length - odd} of ${input.records.length} records move as they are${odd ? ` and ${odd} need a decision: ${groupsOf(issues).map((g) => `${g.problem} (${g.count})`).join(', ')}` : ''}`] }
  },
})
