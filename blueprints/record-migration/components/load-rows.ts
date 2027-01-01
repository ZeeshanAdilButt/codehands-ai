import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent, numberFrom } from '@ap/components'
import { OldRecord, Target } from './schemas.ts'

const EXAMPLES = 20
const Control = z.object({ count: z.number(), total: z.number() })
const cents = (ns: number[]) => Math.round(ns.reduce((a, n) => a + Math.round(n * 1000), 0)) / 1000

/**
 * Reads one export of the old system and fixes its count and its total before anything is changed. Writes down for the
 * agent what each field holds, and twenty whole records. A file that is cut short or holds a number twice is not loaded.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/load-rows',
  description: 'Loads an export of an old system: the records, their count and their total, checked against the last line of the file. Leaves through `broken` when the file is not whole. `brief` describes the old and the new fields for the one who works out the mapping.',
  config: z.object({
    number: z.string().default('KNR').meta({ title: 'Field with the number of a record' }),
    total: z.string().default('SALDO').meta({ title: 'Field that is added up' }),
    decimal: z.enum([',', '.']).default(',').meta({ title: 'Decimal sign of that field' }),
    fields_table: z.string().default('migration_fields'),
    examples_table: z.string().default('migration_examples'),
    targets: z.array(Target).min(1).meta({ title: 'The fields of the new system' }),
  }),
  ports: ['default', 'broken'],
  tools: ['table-insert'],
  input: z.object({ text: z.string(), filename: z.string() }),
  output: z.object({
    load: z.string(),
    /** Where the old system is asked what changed since. */
    place: z.object({ list: z.string(), since: z.string() }),
    /** Where the new system is asked what it holds of this load. */
    place_in_new: z.object({ load: z.string() }),
    fields: z.array(z.string()), records: z.array(OldRecord), control: Control, targets: z.array(Target), brief: z.string(), why: z.array(z.string()),
  }),
  async run({ input, config, ctx }) {
    const lines = input.text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim())
    const [mark, list = '', since = ''] = (lines[0] ?? '').split(';')
    const end = lines.at(-1)!.split(';')
    const whole = end[0] === '#END'
    const fields = (lines[1] ?? '').split(';').map((f) => f.trim())
    const why: string[] = []
    if (mark !== '#EXPORT' || !list || Number.isNaN(Date.parse(since.replace(' ', 'T')))) why.push('The first line does not say which list this is and when it was exported')
    for (const f of [config.number, config.total]) if (!fields.includes(f)) why.push(`There is no field ${f}`)
    if (!whole) why.push('The last line with the count and the total is missing, so the file was cut short')

    const records: OldRecord[] = []
    for (const [i, line] of (why.length ? [] : lines.slice(2, -1)).entries()) {
      const cells = line.split(';')
      const values = Object.fromEntries(fields.map((f, n) => [f, (cells[n] ?? '').trim()]))
      const amount = numberFrom(values[config.total], config.decimal)
      if (cells.length !== fields.length) why.push(`Line ${i + 3} has ${cells.length} values and not ${fields.length}`)
      else if (!values[config.number]) why.push(`Line ${i + 3} has no ${config.number}`)
      else if (amount === undefined) why.push(`${config.total} of ${values[config.number]} is "${values[config.total]}", which is not an amount`)
      else records.push({ number: values[config.number]!, amount, fields: values })
    }
    const seen = new Set<string>()
    for (const r of records) { if (seen.has(r.number)) why.push(`${config.number} ${r.number} is there twice`); seen.add(r.number) }
    const control = { count: records.length, total: cents(records.map((r) => r.amount)) }
    if (!why.length) {
      if (Number(end[1]) !== control.count) why.push(`The file says it has ${end[1]} records, and ${control.count} are there`)
      if (numberFrom(end[2], config.decimal) !== control.total) why.push(`The file says ${config.total} adds up to ${end[2]}, and it adds up to ${control.total}`)
    }
    const load = `${list} ${since}`
    const place = { list, since }
    const place_in_new = { load }
    if (why.length) return exit('broken', { load, place, place_in_new, fields, records: [], control, targets: config.targets, brief: '', why: why.slice(0, 20) })

    const about: string[] = []
    for (const field of fields) {
      const counts = new Map<string, number>()
      for (const r of records) if (r.fields[field]) counts.set(r.fields[field]!, (counts.get(r.fields[field]!) ?? 0) + 1)
      const values = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([value, times]) => ({ value, times }))
      const filled = [...counts.values()].reduce((a, n) => a + n, 0)
      await ctx.tools.call('table-insert', { table: config.fields_table, row: { load, field, filled, different: counts.size, values } })
      about.push(`- ${field}: filled in ${filled} of ${records.length}, ${counts.size} different${values.length ? `, such as ${values.slice(0, 3).map((v) => v.value).join(' | ')}` : ''}`)
    }
    const step = Math.max(1, Math.floor(records.length / EXAMPLES))
    for (const r of records.filter((_, i) => i % step === 0).slice(0, EXAMPLES)) await ctx.tools.call('table-insert', { table: config.examples_table, row: { load, number: r.number, record: r.fields } })

    const brief = [
      `Load: ${load}`, 'Old fields:', ...about,
      'New fields:', ...config.targets.map((t) => `- ${t.name} (${t.kind}${t.required ? ', needed' : ''}${t.values.length ? `: ${t.values.join(', ')}` : ''}): ${t.what}`),
    ].join('\n')
    return exit('default', { load, place, place_in_new, fields, records, control, targets: config.targets, brief, why })
  },
})
