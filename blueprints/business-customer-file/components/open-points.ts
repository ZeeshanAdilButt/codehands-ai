import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import { CustomerFile, Point } from './schemas.ts'

/**
 * Who has to look at the file. It decides nothing about the customer: a file with nothing open goes to the analyst, an unusual
 * one to two people, and one with an open point back to the analyst until each point has a note.
 */
export default defineComponent({
  kind: 'decision',
  name: 'decisions/open-points',
  description: 'Collects what is missing and what differs in the file of a new business customer. Exit `clean`: one person is enough. `hard`: it needs two. `open`: a point has no note yet on how it was cleared up. Notes and corrections made before are kept.',
  config: z.object({}),
  ports: ['clean', 'hard', 'open'],
  input: z.object({
    file: CustomerFile,
    points: z.array(Point),
    register: z.array(Point),
    compared: z.object({ rows: z.array(z.object({ question: z.string(), status: z.string() })), why: z.array(z.string()) }),
    special: z.array(z.string()),
    /** The file as the analyst gave it back. */
    before: CustomerFile.nullish(),
  }),
  output: z.object({ file: CustomerFile, why: z.array(z.string()) }),
  async run({ input }) {
    const differ = input.compared.rows.filter((r) => r.status === 'differ').map((r, i) => ({ point: `differs: ${r.question}`, what: input.compared.why[i] ?? r.question }))
    const earlier = input.before?.open ?? []
    // one name can stand for two things, such as two lines of one list: both are shown, and a note belongs to the sentence
    const now = [...input.points, ...input.register, ...differ].map((p) => ({ ...p, resolved: earlier.find((e) => e.point === p.point && e.what === p.what)?.resolved.trim() ?? '' }))
    // a point that is gone, such as a number that was read wrong, stays with its note: that is how it was cleared up
    const gone = earlier.filter((e) => e.resolved.trim() && !now.some((p) => p.point === e.point && p.what === e.what))
    const file = { ...(input.before ?? input.file), open: [...now, ...gone] }
    const left = now.filter((p) => !p.resolved)
    if (left.length) return exit('open', { file, why: [...left.map((p) => p.what), ...(input.before ? ['These points have no note yet on how they were cleared up'] : [])] })
    const why = [...(file.open.length ? [`${file.open.length === 1 ? 'One point was' : `${file.open.length} points were`} cleared up by the analyst, see "open"`] : []), ...input.special]
    return exit(why.length ? 'hard' : 'clean', { file, why })
  },
})
