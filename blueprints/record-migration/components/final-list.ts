import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import { decided } from './mapping.ts'
import { Group, groupsOf, Issue, NewRecord, OldRecord, Target } from './schemas.ts'

const Ask = z.object({ groups: z.array(Group) })
const LEAVE = 'leave out'

/**
 * Joins the clean records with the decided ones. A record is only left out with a reason and the name of the person who
 * said so. Leaving one out can break another one that points to it, which is then the next question.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/final-list',
  description: 'Makes the list that is written to the new system and the list of what is left out, with the reason and the name beside each record. Leaves through `again` while a group of odd records has no usable decision, or when a record points to one that was left out.',
  config: z.object({
    number: z.string().default('old_number').meta({ title: 'New field with the old number' }),
    total: z.string().default('balance').meta({ title: 'New field that is added up' }),
  }),
  ports: ['default', 'again'],
  input: z.object({
    load: z.string(), loaded: z.array(OldRecord), targets: z.array(Target),
    rows: z.array(z.object({ number: z.string(), values: NewRecord })), issues: z.array(Issue),
    answer: Ask.nullish(), by: z.string().nullish(),
    /** What this box asked the last time, to know which decisions are new and whose they are. */
    before: Ask.nullish(),
  }),
  output: z.object({
    batch: z.object({ load: z.string(), records: z.array(NewRecord) }),
    /**
     * What has to be in the new system: the values as they are written, so after the mapping, with the number and the amount
     * of each record as the export gave them. Comparing with it shows what the new system lost or changed, and that every old
     * record and the whole amount are there. It cannot show that the mapping was right.
     */
    expected: z.array(NewRecord),
    left_out: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
    ask: Ask, notes: z.array(z.string()),
  }),
  async run({ input, config }) {
    const values = new Map(input.rows.map((r) => [r.number, { ...r.values }]))
    const left = new Map<string, { reason: string; by: string }>()
    const groups: Group[] = []
    const why: string[] = []
    const links = input.targets.filter((t) => t.kind === 'link')

    const settle = (issues: Issue[]) => {
      for (const group of groupsOf(issues)) {
        const { decision = '', reason = '' } = input.answer?.groups.find((g) => g.problem === group.problem) ?? {}
        const was = input.before?.groups.find((g) => g.problem === group.problem)
        const by = was?.by && was.decision === decision && was.reason === reason ? was.by : decision.trim() ? (input.by ?? '') : ''
        groups.push({ ...group, decision, reason, by })
        if (!decision.trim()) { why.push(`${group.problem}: no decision yet`); continue }
        if (!by) { why.push(`${group.problem}: nobody's name is on the decision`); continue }
        // "7003 = 2011-04-03; 7007 = leave out" decides each record by itself
        const each = decision.includes('=') ? new Map(decision.split(';').map((p) => p.split('=').map((s) => s.trim()) as [string, string])) : undefined
        for (const issue of issues.filter((i) => i.problem === group.problem)) {
          const text = (each ? each.get(issue.number) ?? '' : decision).trim()
          if (text === LEAVE) {
            if (reason.trim()) left.set(issue.number, { reason: reason.trim(), by })
            else why.push(`${issue.number} is left out without a reason`)
            continue
          }
          const v = decided(text, issue, input.targets.find((t) => t.name === issue.target)!, (n) => values.has(n) && !left.has(n))
          if (v === undefined) why.push(text ? `${issue.number}: "${text}" does not fit ${issue.target}` : `${issue.number} has no decision`)
          else values.get(issue.number)![issue.target] = v
        }
      }
    }
    settle(input.issues)
    // a record that points to one that was left out, again and again, as leaving that one out can break the next
    for (const asked = new Set<string>(); ;) {
      const broken = [...values].filter(([n]) => !left.has(n)).flatMap(([number, v]) => links
        .filter((t) => left.has(String(v[t.name] ?? '')) && !asked.has(`${number} ${t.name} ${v[t.name]}`))
        .map((t): Issue => ({ problem: `${t.name} points to ${v[t.name]}, which was left out`, number, target: t.name, raw: '' })))
      if (!broken.length) break
      for (const b of broken) asked.add(`${b.number} ${b.target} ${values.get(b.number)![b.target]}`)
      settle(broken)
    }
    const ask = { groups }
    if (why.length) return exit('again', { batch: { load: input.load, records: [] }, expected: [], left_out: [], ask, notes: why.slice(0, 20) })

    const moved = input.loaded.filter((r) => !left.has(r.number))
    return exit('default', {
      batch: { load: input.load, records: moved.map((r) => values.get(r.number)!) },
      expected: input.loaded.map((r) => ({ ...(left.has(r.number) ? {} : values.get(r.number)!), [config.number]: r.number, [config.total]: r.amount })),
      left_out: input.loaded.filter((r) => left.has(r.number)).map((r) => ({ [config.number]: r.number, [config.total]: r.amount, ...left.get(r.number)! })),
      ask,
      notes: left.size ? [...left].map(([n, l]) => `${n} was left out by ${l.by}: ${l.reason}`) : ['No record was left out'],
    })
  },
})
