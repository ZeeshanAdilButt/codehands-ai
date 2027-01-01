import { z } from 'zod'

/** A field of the new system. What may go into it depends on its kind. */
export const Target = z.object({
  name: z.string(),
  kind: z.enum(['text', 'number', 'date', 'codes', 'link']),
  what: z.string(),
  required: z.boolean().default(false),
  /** For `codes`: the values the new system knows. */
  values: z.array(z.string()).default([]),
})
export type Target = z.infer<typeof Target>

/** One old record as it was exported. `amount` was read before anybody decided a mapping. */
export const OldRecord = z.object({ number: z.string(), amount: z.number(), fields: z.record(z.string(), z.string()) })
export type OldRecord = z.infer<typeof OldRecord>

const text = z.string().default('')
/**
 * Where one old field goes. All of it is plain text in one line, so that the owner of the data can correct it in a table.
 * `how` is copy, number, date, codes, link, leave out or open.
 */
export const MappingLine = z.object({
  from: z.string(),
  to: text,
  how: text,
  /** How a number or a date is written. */
  form: text,
  /** Such as `1 = active, 9 = on hold`. */
  codes: text,
  /** What the codes meant before `changed_on`, going by the date in the field `changed_by`. */
  codes_before: text,
  changed_on: text,
  changed_by: text,
  why: text,
})
export type MappingLine = z.infer<typeof MappingLine>
export const Sheet = z.object({ mapping: z.array(MappingLine) })

/** One value of one record that code could not decide. */
export const Issue = z.object({ problem: z.string(), number: z.string(), target: z.string(), raw: z.string() })
export type Issue = z.infer<typeof Issue>

/** All records with one problem. A person writes `decision` and `reason`, once for all of them. */
export const Group = z.object({ problem: z.string(), count: z.number(), records: z.string(), decision: text, reason: text, by: text })
export type Group = z.infer<typeof Group>

export const NewRecord = z.record(z.string(), z.union([z.string(), z.number()]))
export type NewRecord = z.infer<typeof NewRecord>

export function groupsOf(issues: Issue[]): Group[] {
  const groups = new Map<string, Issue[]>()
  for (const i of issues) groups.set(i.problem, [...(groups.get(i.problem) ?? []), i])
  return [...groups].map(([problem, all]) => ({ problem, count: all.length, records: all.map((i) => (i.raw ? `${i.number} (${i.raw})` : i.number)).join(', '), decision: '', reason: '', by: '' }))
}
