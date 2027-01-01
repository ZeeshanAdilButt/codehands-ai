import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import { convert, problemsOf, trial } from './mapping.ts'
import { Group, groupsOf, Issue, NewRecord, OldRecord, Sheet, Target } from './schemas.ts'

/**
 * Converts every record with the agreed mapping, in code and without a model. The owner agrees a mapping with its trial
 * beside it. A mapping the owner changed has had no trial yet, so it goes back once, with what it would do.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/apply-mapping',
  description: 'Applies an agreed mapping to all records. Leaves through `refused` while a field is open or the mapping does not fit the new system, through `changed` when the mapping is not the one that was shown with its trial, and through `odd` when some values need a person: records with the same problem are one group.',
  config: z.object({}),
  ports: ['default', 'refused', 'changed', 'odd'],
  input: z.object({
    sheet: Sheet, fields: z.array(z.string()), records: z.array(OldRecord), targets: z.array(Target),
    /** The mapping the owner was shown the last time. Without it, nothing is asked twice. */
    shown: Sheet.nullish(),
  }),
  output: z.object({
    sheet: Sheet, rows: z.array(z.object({ number: z.string(), values: NewRecord })), issues: z.array(Issue),
    ask: z.object({ groups: z.array(Group) }), why: z.array(z.string()),
  }),
  async run({ input }) {
    const why = problemsOf(input.sheet.mapping, input.fields, input.targets)
    if (why.length) return exit('refused', { sheet: input.sheet, rows: [], issues: [], ask: { groups: [] }, why })
    if (input.shown && JSON.stringify(input.shown.mapping) !== JSON.stringify(input.sheet.mapping)) {
      const tried = ['You changed the mapping. This is what it would do. Nothing was written yet, and your yes to this table starts the move', ...trial(input.records, input.sheet.mapping, input.targets)]
      return exit('changed', { sheet: input.sheet, rows: [], issues: [], ask: { groups: [] }, why: tried })
    }
    const { rows, issues } = convert(input.records, input.sheet.mapping, input.targets)
    const out = { sheet: input.sheet, rows, issues, ask: { groups: groupsOf(issues) }, why }
    return exit(issues.length ? 'odd' : 'default', out)
  },
})
