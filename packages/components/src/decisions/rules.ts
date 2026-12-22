import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '../define.ts'

type Op = '==' | '!=' | '>=' | '<=' | '>' | '<' | 'contains' | 'exists' | 'missing'
interface Rule {
  path: string[]
  op: Op
  value?: unknown
}

function literal(text: string): unknown {
  const t = text.trim()
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  const q = /^(['"])(.*)\1$/.exec(t)
  return q ? q[2] : t
}

/** One rule in plain form: `data.total < 5000`, `data.tests.passed == true`, `data.tags contains vip`, `data.reply exists`. */
export function parseRule(text: string): Rule | undefined {
  const m = /^\s*([A-Za-z_][\w.]*)\s*(==|!=|>=|<=|>|<|contains|exists|missing)\s*(.*)$/.exec(text)
  if (!m) return undefined
  const op = m[2] as Op
  if ((op === 'exists' || op === 'missing') !== (m[3].trim() === '')) return undefined
  return { path: m[1].split('.'), op, value: m[3].trim() === '' ? undefined : literal(m[3]) }
}

function at(data: unknown, path: string[]): unknown {
  let cur: unknown = data
  for (const seg of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

export function evalRule(r: Rule, data: unknown): { ok: boolean; actual: unknown } {
  const actual = at(data, r.path)
  const v = r.value
  switch (r.op) {
    case 'exists': return { ok: actual !== undefined && actual !== null && actual !== '', actual }
    case 'missing': return { ok: actual === undefined || actual === null || actual === '', actual }
    case '==': return { ok: actual === v, actual }
    case '!=': return { ok: actual !== v, actual }
    case 'contains':
      return { ok: Array.isArray(actual) ? actual.includes(v) : typeof actual === 'string' && typeof v === 'string' && actual.toLowerCase().includes(v.toLowerCase()), actual }
    default: {
      if (typeof actual !== 'number' || typeof v !== 'number') return { ok: false, actual }
      return { ok: r.op === '>=' ? actual >= v : r.op === '<=' ? actual <= v : r.op === '>' ? actual > v : actual < v, actual }
    }
  }
}

/** Generic yes/no decision over any data, with the rules written in plain form. */
export default defineComponent({
  kind: 'decision',
  name: 'decisions/rules',
  description: 'Rules written in plain form such as "data.total < 5000". All pass: exit yes. Any fails: exit no, and the output says which.',
  config: z.object({ rules: z.array(z.string()).min(1) }).superRefine((c, ctx) => {
    for (const [i, s] of c.rules.entries()) if (!parseRule(s)) ctx.addIssue({ code: 'custom', path: ['rules', i], message: `cannot read rule "${s}"; write it like "data.total < 5000"` })
  }),
  ports: ['yes', 'no'],
  input: z.object({ data: z.any() }),
  output: z.object({ passed: z.boolean(), failed: z.array(z.string()), results: z.array(z.object({ rule: z.string(), ok: z.boolean(), actual: z.any().optional() })) }),
  async run({ input, config }) {
    // rules read "data.x": the input is wrapped so the word "data" is the first step of every path
    const results = config.rules.map((rule) => ({ rule, ...evalRule(parseRule(rule)!, { data: input.data }) }))
    const failed = results.filter((r) => !r.ok).map((r) => r.rule)
    return exit(failed.length ? 'no' : 'yes', { passed: failed.length === 0, failed, results })
  },
})
