import { z } from 'zod'
import { InputError, stableStringify } from '@ap/core'
import { defineComponent } from '../define.ts'

const at = (v: unknown, path: string | undefined): unknown => (path ? path.split('.').reduce<unknown>((x, k) => (x === null || x === undefined ? undefined : (x as Record<string, unknown>)[k]), v) : v)
const EXIT = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/
/** One item of a finished for-each: what each step of the loop gave, and the exit it left through. */
interface Turn { index: number; nodes: Record<string, unknown>; ports: Record<string, string | null> }
const isTurn = (v: unknown): v is Turn => !!v && typeof v === 'object' && 'nodes' in v && 'ports' in v && 'index' in v
const plain = (v: unknown) => String(v).trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * After a loop: one list out of what the turns gave. Nothing is dropped without a word: what left through another exit,
 * turns that gave nothing and expected names that nobody gave are each named.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/gather',
  description: 'Makes one list out of the results of a for-each: map its `items` to `results` and name in `from` the step of the loop to take (several: the first that gave something). `path` takes a field of it; a list there is added entry by entry. `apart: [check.failed]` keeps what left through that exit in a list of its own. `more` is another list to add. With `expected` names and `name`, the field that holds the name, `missing` says which ones nobody gave.',
  config: z.object({
    from: z.array(z.string().min(1)).default([]).meta({ title: 'Take the result of', description: 'The short name of a step inside the loop, one in each line. The first that gave something counts.' }),
    path: z.string().optional().meta({ title: 'Only this field of it' }),
    apart: z.array(z.string().regex(EXIT, 'is a step and its exit, such as check.failed')).default([]).meta({ title: 'Keep apart what left through', description: 'A step and its exit, such as check.failed, one in each line.' }),
    name: z.string().optional().meta({ title: 'Field that holds the name' }),
    expected: z.array(z.string().min(1)).default([]).meta({ title: 'Names that have to be there', description: 'One in each line.' }),
    sort: z.string().optional().meta({ title: 'Sort by this field' }),
    order: z.array(z.string()).default([]).meta({ title: 'In this order', description: 'The values of that field, the first one on top, one in each line. Without it: smallest first.' }),
  }).superRefine((c, ctx) => {
    if (c.expected.length && !c.name) ctx.addIssue({ code: 'custom', path: ['name'], message: 'is needed to look for the expected names' })
  }),
  input: z.object({
    results: z.array(z.any()),
    /** Another list, added after the results. */
    more: z.array(z.any()).nullish(),
    /** Names that have to be there, when they come from an earlier step. They are added to the ones in the settings. */
    expected: z.array(z.string()).nullish(),
  }),
  output: z.object({
    list: z.array(z.any()),
    count: z.number(),
    apart: z.array(z.object({ number: z.number(), step: z.string(), exit: z.string(), value: z.any() })),
    apartCount: z.number(),
    /** Turns of the loop that gave nothing, counted from 1. */
    empty: z.array(z.number()),
    emptyCount: z.number(),
    /** Expected names that are neither in the list nor kept apart. */
    missing: z.array(z.string()),
    missingCount: z.number(),
  }),
  check: ({ config, in: given, nodes }) => [
    ...[...config.from, ...config.apart.map((a) => EXIT.exec(a)![1]!)].filter((id) => !nodes[id]).map((id) => `there is no step "${id}"`),
    ...(given.expected !== undefined && !config.name ? ['it needs `name`, the field to look for the expected names in'] : []),
  ],
  async run({ input, config }) {
    const list: unknown[] = []
    const apart: { number: number; step: string; exit: string; value: unknown }[] = []
    const empty: number[] = []
    const add = (v: unknown) => { const all = (Array.isArray(v) ? v : [v]).filter((x) => x !== null && x !== undefined); list.push(...all) }
    for (const [i, turn] of input.results.entries()) {
      if (!isTurn(turn)) {
        if (at(turn, config.path) === undefined || at(turn, config.path) === null) empty.push(i + 1)
        else add(at(turn, config.path))
        continue
      }
      if (!config.from.length) throw new InputError('these are the results of a for-each, so `from` has to name the step of the loop whose result is taken')
      const left = config.apart.map((a) => EXIT.exec(a)!).find(([, step, exit]) => turn.ports[step!] === exit)
      if (left) {
        apart.push({ number: turn.index + 1, step: left[1]!, exit: left[2]!, value: turn.nodes[left[1]!] ?? null })
        continue
      }
      const found = config.from.map((id) => at(turn.nodes[id], config.path)).find((v) => v !== null && v !== undefined)
      if (found === undefined) empty.push(turn.index + 1)
      else add(found)
    }
    if (input.more) add(input.more)

    if (config.sort) {
      const rank = (v: unknown) => { const n = config.order.map(plain).indexOf(plain(at(v, config.sort))); return n < 0 ? config.order.length : n }
      const value = (v: unknown) => at(v, config.sort)
      list.sort((a, b) => {
        if (rank(a) !== rank(b)) return rank(a) - rank(b)
        const [x, y] = [value(a), value(b)]
        if (x === undefined || x === null || y === undefined || y === null) return Number(x === undefined || x === null) - Number(y === undefined || y === null)
        if (typeof x === 'number' && typeof y === 'number') return x - y
        const [s, t] = [x, y].map((z) => (typeof z === 'object' ? stableStringify(z) : String(z))) as [string, string]
        return s < t ? -1 : s > t ? 1 : 0
      })
    }
    const names = new Set([...list, ...apart.flatMap((a) => (Array.isArray(a.value) ? a.value : [a.value]))].map((v) => at(v, config.name)).filter((v) => v !== null && v !== undefined).map(plain))
    const missing = [...new Map([...config.expected, ...(input.expected ?? [])].map((n) => [plain(n), n])).entries()].filter(([key]) => !names.has(key)).map(([, n]) => n)
    return { list, count: list.length, apart, apartCount: apart.length, empty, emptyCount: empty.length, missing, missingCount: missing.length }
  },
})
