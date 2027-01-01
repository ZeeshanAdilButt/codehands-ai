import { z } from 'zod'
import { exit, stableStringify } from '@ap/core'
import { defineComponent } from '../define.ts'

type Row = Record<string, unknown>
const Rows = z.array(z.record(z.string(), z.unknown()))
const empty = (v: unknown) => v === null || v === undefined || v === ''
const NUMBER = /^-?\d+(\.\d+)?$/
const isNumber = (v: unknown) => (typeof v === 'number' || typeof v === 'string') && NUMBER.test(String(v).trim())
const SHOWN = 20
const minus = (v: unknown) => { const t = String(v).trim(); return t.startsWith('-') ? t.slice(1) : `-${t}` }

/** Adds amounts digit by digit, so that 0.1 + 0.2 is 0.3 and a total is never off by the way a computer keeps numbers. */
function sum(values: unknown[]): number {
  const parts = values.map((v) => String(v).trim().split('.') as [string, string?])
  const places = Math.max(0, ...parts.map(([, d = '']) => d.length))
  const units = parts.reduce((n, [whole, d = '']) => n + BigInt(whole + d.padEnd(places, '0')), 0n)
  const digits = String(units < 0n ? -units : units).padStart(places + 1, '0')
  return Number(`${units < 0n ? '-' : ''}${digits.slice(0, digits.length - places)}${places ? `.${digits.slice(-places)}` : ''}`)
}

function same(a: unknown, b: unknown, within: number, amount: boolean): boolean {
  if (empty(a) || empty(b)) return empty(a) && empty(b)
  // "007" and "7" are two texts, unless the field is one that is added up; a number and a text that writes it are one value
  if (isNumber(a) && isNumber(b) && (amount || typeof a === 'number' || typeof b === 'number')) return Math.abs(sum([a, minus(b)])) <= within
  return typeof a === 'object' || typeof b === 'object' ? stableStringify(a) === stableStringify(b) : String(a) === String(b)
}

/**
 * Holds what should be there against what is there: an old system and a new one, payments and a bank statement, a stock
 * list and a count. It explains nothing away. Equal counts are not enough: one record twice and another missing is off.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/reconcile',
  description: 'Compares two lists of records by a key, in code: what should be there (`expected`) with what is there (`actual`), such as payments and a bank statement. Exit `balanced` when every record is there once, every compared field is the same and the totals match, else `off`. The result has the counts, the totals and each record that is missing, extra, there twice or different, and `why` says it in sentences for a person. `left_out` is for records that were left out on purpose.',
  config: z.object({
    key: z.array(z.string().min(1)).min(1).meta({ title: 'Fields that tell one record from another', description: 'One in each line, such as number.' }),
    fields: z.array(z.string().min(1)).optional().meta({ title: 'Fields to compare', description: 'One in each line. Without any, every field that an expected record has.' }),
    totals: z.array(z.string().min(1)).default([]).meta({ title: 'Fields to add up', description: 'One in each line, such as amount.' }),
    within: z.number().min(0).default(0).meta({ title: 'A number in a record may differ by', description: 'Totals always have to match exactly.' }),
  }),
  ports: ['balanced', 'off'],
  input: z.object({ expected: Rows, actual: Rows, left_out: Rows.nullish() }),
  output: z.object({
    balanced: z.boolean(),
    counts: z.object({ expected: z.number(), actual: z.number(), leftOut: z.number(), matched: z.number() }),
    totals: z.array(z.object({ field: z.string(), expected: z.number(), leftOut: z.number(), actual: z.number(), difference: z.number() })),
    missing: z.array(z.string()),
    extra: z.array(z.string()),
    repeated: z.array(z.object({ key: z.string(), list: z.enum(['expected', 'actual', 'left out']), times: z.number() })),
    different: z.array(z.object({ key: z.string(), field: z.string(), expected: z.any(), actual: z.any() })),
    why: z.array(z.string()),
  }),
  async run({ input, config }) {
    const lists = { expected: input.expected, actual: input.actual, 'left out': input.left_out ?? [] }
    const why: string[] = []
    const some = (what: string, of: string[]) => { if (of.length) why.push(...of.slice(0, SHOWN), ...(of.length > SHOWN ? [`and ${of.length - SHOWN} more ${what}`] : [])) }

    const repeated: { key: string; list: 'expected' | 'actual' | 'left out'; times: number }[] = []
    const noKey: string[] = []
    const byKey = Object.fromEntries(Object.entries(lists).map(([list, rows]) => {
      const map = new Map<string, Row[]>()
      for (const [i, row] of rows.entries()) {
        const parts = config.key.map((k) => row[k])
        if (parts.some(empty)) { noKey.push(`Record ${i + 1} of the ${list} ones has no ${config.key.filter((k) => empty(row[k])).join(' and no ')}`); continue }
        const key = parts.map((p) => (typeof p === 'object' ? stableStringify(p) : String(p).trim())).join(' / ')
        map.set(key, [...(map.get(key) ?? []), row])
      }
      for (const [key, all] of map) if (all.length > 1) repeated.push({ key, list: list as 'expected', times: all.length })
      return [list, map]
    })) as Record<keyof typeof lists, Map<string, Row[]>>
    const { expected, actual, 'left out': out } = byKey

    const missing = [...expected.keys()].filter((k) => !actual.has(k) && !out.has(k))
    const extra = [...actual.keys()].filter((k) => !expected.has(k))
    const both = [...out.keys()].filter((k) => actual.has(k))
    const unknown = [...out.keys()].filter((k) => !expected.has(k))
    const different: { key: string; field: string; expected: unknown; actual: unknown }[] = []
    let matched = 0
    for (const [key, [was]] of expected) {
      const is = actual.get(key)?.[0]
      if (!is) continue
      const off = (config.fields ?? Object.keys(was!).filter((f) => !config.key.includes(f))).filter((f) => !same(was![f], is[f], config.within, config.totals.includes(f)))
      if (off.length) different.push(...off.map((field) => ({ key, field, expected: was![field] ?? null, actual: is[field] ?? null })))
      else matched++
    }

    const notNumbers: string[] = []
    const totals = config.totals.map((field) => {
      const values = (list: keyof typeof lists) => lists[list].map((r) => r[field]).filter((v, i) => {
        if (isNumber(v)) return true
        notNumbers.push(`${field} of record ${i + 1} of the ${list} ones is ${empty(v) ? 'empty' : `"${String(v)}", which is not a plain number`}, so the total is not complete`)
        return false
      })
      const [e, l, a] = [values('expected'), values('left out'), values('actual')]
      return { field, expected: sum(e), leftOut: sum(l), actual: sum(a), difference: sum([...a, ...l, ...e.map(minus)]) }
    })

    const nothing = !input.expected.length && !input.actual.length
    if (nothing) why.push('Both lists are empty, so there is nothing to compare')
    else if (input.expected.length !== input.actual.length + lists['left out'].length) why.push(`${input.expected.length} records were expected, ${input.actual.length} are there${lists['left out'].length ? ` and ${lists['left out'].length} were left out` : ''}`)
    some('without a key', noKey)
    some('missing', missing.map((k) => `${k} is missing`))
    some('extra', extra.map((k) => `${k} was not expected`))
    some('repeated', repeated.map((r) => `${r.key} is ${r.times} times in the ${r.list} ones`))
    some('different', different.map((d) => `${d.key}: ${d.field} should be ${empty(d.expected) ? 'empty' : JSON.stringify(d.expected)} and is ${empty(d.actual) ? 'empty' : JSON.stringify(d.actual)}`))
    some('left out and still there', both.map((k) => `${k} was left out, and it is there`))
    some('left out and not expected', unknown.map((k) => `${k} was left out, and nobody expected it`))
    some('that are not numbers', notNumbers)
    for (const t of totals) if (t.difference !== 0) why.push(`The total of ${t.field} is off by ${t.difference}: ${t.expected} expected, ${t.actual} there${t.leftOut ? `, ${t.leftOut} left out` : ''}`)
    const balanced = !why.length
    return exit(balanced ? 'balanced' : 'off', { balanced, counts: { expected: input.expected.length, actual: input.actual.length, leftOut: lists['left out'].length, matched }, totals, missing, extra, repeated, different, why })
  },
})
