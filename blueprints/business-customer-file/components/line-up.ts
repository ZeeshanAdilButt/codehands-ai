import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { addressKey, companyKey, numberKey, personKey, Point, Source } from './schemas.ts'

const Entry = z.object({ number: z.string(), name: z.string(), status: z.string(), address: z.string().nullish(), directors: z.array(z.string()).default([]) })
const REGISTER = 'the company register'

/**
 * Puts the entry of the company register beside the documents, and writes the same thing the same way in all of them, so that
 * the comparison after it only speaks up when something really differs. Too many false alarms make people stop looking.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/line-up',
  description: 'Adds the answer of the company register to what the documents say, and gives an address or a name that is written in two ways one spelling. An unknown number and a company that is no longer active become points for a person.',
  config: z.object({}),
  input: z.object({
    sources: z.array(Source),
    /** What the register answered: 404 when it does not know the number. */
    register: z.object({ status: z.number(), body: z.any() }),
    asked: z.object({ number: z.string() }),
    /** The number after a person compared it with the scan. */
    corrected: z.object({ number: z.string() }).nullish(),
  }),
  output: z.object({ sources: z.array(Source), points: z.array(Point) }),
  async run({ input }) {
    const points: Point[] = []
    const asked = input.corrected?.number ?? input.asked.number
    // what was copied from a scan gives way to what a person read in it
    const sources: Source[] = input.sources.map((s) => (input.corrected && s.scan && s.answers.number ? { ...s, answers: { ...s.answers, number: asked } } : s))
    if (input.register.status === 404) {
      if (asked) points.push({ point: 'register', what: `The register has no company with the number ${asked}` })
    } else {
      const entry = Entry.parse(input.register.body)
      if (entry.status !== 'active') points.push({ point: 'register', what: `The register says that ${entry.name} is ${entry.status}` })
      sources.push({ name: REGISTER, scan: false, answers: { company: entry.name, number: entry.number, ...(entry.address ? { address: entry.address } : {}), ...(entry.directors.length ? { directors: entry.directors } : {}) } })
    }

    const seen = new Map<string, string>()
    const one = (question: string, value: string) => {
      const key = question === 'company' ? companyKey(value) : question === 'number' ? numberKey(value) : question === 'address' ? addressKey(value) : personKey(value)
      const id = `${question}|${key}`
      if (!seen.has(id)) seen.set(id, question === 'number' ? key : value)
      return seen.get(id)!
    }
    return {
      points,
      sources: sources.map((s) => ({ ...s, answers: Object.fromEntries(Object.entries(s.answers).map(([q, v]) => [q, Array.isArray(v) ? v.map((x) => one(q, String(x))) : one(q, String(v))])) })),
    }
  },
})
