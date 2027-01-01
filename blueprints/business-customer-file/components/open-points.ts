import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import { CustomerFile, Point } from './schemas.ts'

const UNCONFIRMED = /^(owners from |directors$|address$)/
const shown = (v: unknown) => (Array.isArray(v) ? v.join(', ') : String(v ?? ''))

/**
 * Who has to look at the file. It decides nothing about the customer: a file with nothing open goes to the analyst, an unusual
 * one to two people, and one with an open point back to the analyst until each point has a note.
 */
export default defineComponent({
  kind: 'decision',
  name: 'decisions/open-points',
  description: 'Collects what is missing, what differs and what only one source says in the file of a new business customer. Exit `clean`: one person is enough. `hard`: it needs two. `open`: a point has no note yet on how it was cleared up. Notes and corrections made before are kept.',
  config: z.object({}),
  ports: ['clean', 'hard', 'open'],
  input: z.object({
    file: CustomerFile,
    points: z.array(Point),
    register: z.array(Point),
    compared: z.object({
      rows: z.array(z.object({ question: z.string(), status: z.string(), answers: z.array(z.object({ source: z.string(), answer: z.any() })).default([]) })),
      why: z.array(z.string()),
    }),
    special: z.array(z.string()),
    /** The file as the analyst gave it back. */
    before: CustomerFile.nullish(),
    /** What this box showed the analyst, so that a point taken out of the list is not forgotten. */
    shown: CustomerFile.nullish(),
  }),
  output: z.object({ file: CustomerFile, why: z.array(z.string()) }),
  async run({ input }) {
    const differ = input.compared.rows.filter((r) => r.status === 'differ').map((r, i) => ({ point: `differs: ${r.question}`, what: input.compared.why[i] ?? r.question }))
    // who owns it, who directs it and where it is: one source that nobody confirms is not enough to call it checked
    const alone = input.compared.rows.filter((r) => r.status === 'alone' && UNCONFIRMED.test(r.question)).map((r) => {
      const [only] = r.answers
      return { point: `alone: ${r.question}`, what: `${r.question}: only ${only?.source ?? 'one source'} says ${shown(only?.answer)}, and nothing else confirms it` }
    })
    const found = [...input.points, ...input.register, ...differ, ...alone]
    // a point that is gone, such as a number that was read wrong, stays and needs its note too: that is how it was cleared up
    const gone = (input.shown?.open ?? []).filter((e) => !found.some((p) => p.point === e.point && p.what === e.what))
    // one name can stand for two things, such as two lines of one list, so a note belongs to the whole sentence
    const open = [...found, ...gone].map(({ point, what }) => ({ point, what, resolved: input.before?.open.find((e) => e.point === point && e.what === what)?.resolved.trim() ?? '' }))
    const file = { ...(input.before ?? input.file), open }
    const left = open.filter((p) => !p.resolved)
    if (left.length) return exit('open', { file, why: [...left.map((p) => p.what), ...(input.before ? ['These points have no note yet on how they were cleared up'] : [])] })
    const why = [...(file.open.length ? [`${file.open.length === 1 ? 'One point was' : `${file.open.length} points were`} cleared up by the analyst, see "open"`] : []), ...input.special]
    return exit(why.length ? 'hard' : 'clean', { file, why })
  },
})
