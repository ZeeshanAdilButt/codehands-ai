import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { codeCounts, countLine } from './mapping.ts'
import { NewRecord, OldRecord, Sheet } from './schemas.ts'

const Held = z.record(z.string(), z.any())

/**
 * What the two people who sign get to see. The comparison before it only knows what was written: a code that was mapped
 * the wrong way round is written, read back and found equal. So this puts beside the counts what a person can judge: what
 * each old code became, and some records with the old fields and the new fields next to each other.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/move-summary',
  description: 'Lays out a finished move for the people who sign it: in words what was compared with what, the counts and totals, how many records each old code became which new value, and a few records side by side, old fields as exported and new fields as the new system holds them. It checks nothing and decides nothing.',
  config: z.object({
    number: z.string().default('old_number').meta({ title: 'New field with the old number' }),
    examples: z.number().int().min(1).max(50).default(6).meta({ title: 'Records to show side by side, at most' }),
  }),
  input: z.object({
    loaded: z.array(OldRecord), sheet: Sheet,
    /** What the new system answered when it was read back. */
    actual: z.array(Held),
    /** What the comparison found. */
    result: z.object({
      counts: z.object({ expected: z.number(), actual: z.number(), leftOut: z.number(), matched: z.number() }),
      totals: z.array(z.object({ field: z.string(), expected: z.number(), leftOut: z.number(), actual: z.number(), difference: z.number() })),
    }),
    left_out: z.array(NewRecord).nullish(),
  }),
  output: z.object({
    compared: z.array(z.string()),
    counts: z.object({ expected: z.number(), actual: z.number(), leftOut: z.number(), matched: z.number() }),
    totals: z.array(z.object({ field: z.string(), expected: z.number(), leftOut: z.number(), actual: z.number(), difference: z.number() })),
    /** Such as "STAT 1: 185 records became active". */
    codes: z.array(z.string()),
    examples: z.array(z.object({ number: z.string(), old: z.record(z.string(), z.string()), new: Held })),
    left_out: z.array(NewRecord),
  }),
  async run({ input, config }) {
    const held = new Map(input.actual.map((a) => [String(a[config.number] ?? ''), a]))
    const counts = codeCounts(input.loaded, input.sheet.mapping, (number, target) => held.get(number)?.[target])
    // one record for each thing a code became, so that a code mapped the wrong way shows. Then some more, spread over the export
    const picked = new Set(counts.filter((c) => c.value !== undefined).map((c) => c.example).slice(0, config.examples))
    const step = Math.max(1, Math.floor(input.loaded.length / config.examples))
    for (const r of input.loaded.filter((_, i) => i % step === 0)) if (picked.size < Math.min(3, config.examples) && held.has(r.number)) picked.add(r.number)
    const { counts: n, totals } = input.result
    const amounts = totals.map((t) => t.field).join(' and ')
    return {
      compared: [
        `Each of the ${n.actual} records in the new system was compared, field by field, with what was written to it: ${n.matched} are the same`,
        `The number of each record${amounts ? ` and its ${amounts}` : ''} were compared with the old export, and so were the count${amounts ? ' and the total' : ''}: ${n.expected} records in the export, ${n.actual} in the new system, ${n.leftOut} left out`,
        'This does not show that the mapping is right. A field or a code that was mapped wrongly is written that way and read back that way. Look at what each code became and at the records side by side',
      ],
      counts: n, totals,
      codes: counts.map((c) => countLine(c, 'became', c.count === 1 ? 'is not in the new system' : 'are not in the new system')),
      examples: input.loaded.filter((r) => picked.has(r.number)).map((r) => ({ number: r.number, old: r.fields, new: held.get(r.number)! })),
      left_out: input.left_out ?? [],
    }
  },
})
