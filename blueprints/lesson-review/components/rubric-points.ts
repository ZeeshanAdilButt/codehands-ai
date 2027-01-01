import { z } from 'zod'
import { CHECK_ANSWERS } from '@ap/core'
import { defineComponent } from '@ap/components'
import { OpenPoints, Point } from './schemas.ts'

const Answers = z.array(z.object({ id: z.string(), question: z.string(), answer: z.enum(CHECK_ANSWERS), quote: z.string(), reason: z.string(), proof: z.string() }))

/**
 * Puts the words and the reason of each judge beside the comparison, and keeps apart what a person has to settle: every
 * question the judges answered differently, that only one of them answered, or that none could answer. A yes that came
 * without words of the lesson is marked, and so is an answer that does not count because its words are not in the lesson.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/rubric-points',
  description: 'Sorts the questions of a rubric into agreed and open after code/compare-answers, each with the quote and the reason of every judge. Map the rows of the comparison to `rows` and the answers of each judge to an input named after them. `open` goes to a person, who writes an answer for each point under `settled`.',
  config: z.object({}),
  input: z.object({ rows: z.array(z.object({ question: z.string(), status: z.string() })) }).catchall(Answers),
  output: z.object({ agreed: z.array(Point), open: OpenPoints, openCount: z.number(), why: z.array(z.string()) }),
  async run({ input }) {
    const { rows, ...judges } = input as { rows: { question: string; status: string }[] } & Record<string, z.infer<typeof Answers>>
    const agreed: Point[] = []
    const open: Point[] = []
    const why: string[] = []
    for (const row of rows) {
      const said = Object.entries(judges as Record<string, z.infer<typeof Answers>>).flatMap(([judge, answers]) => answers.filter((a) => a.question === row.question).map((a) => ({ judge, ...a })))
      const point: Point = {
        id: said[0]!.id, question: row.question,
        // words that are not in the lesson are not shown again. What the judge meant by them is, because it may have been a no
        judges: said.map(({ judge, answer, quote, reason, proof }) => (proof === 'not in the text'
          ? { judge, answer, quote: '', reason: `It quoted words that are not in the lesson, so its answer does not count.${reason ? ` Its own reason was: ${reason}` : ''}`, proof }
          : { judge, answer, quote, reason, proof })),
      }
      if (row.status === 'agree') { agreed.push(point); continue }
      open.push(point)
      const each = point.judges.map((j) => `${j.judge} says ${j.answer}${j.proof === 'not in the text' ? ', because its words are not in the lesson' : j.answer === 'yes' && !j.quote.trim() ? ' without words of the lesson' : ''}`).join(', ')
      why.push(row.status === 'silent' ? `${row.question} No judge could tell from the text, so it is not rated` : row.status === 'alone' ? `${row.question} Only one judge could tell: ${each}` : `${row.question} The judges differ: ${each}`)
    }
    return { agreed, open: { settled: Object.fromEntries(open.map((p) => [p.id, ''])), points: open }, openCount: open.length, why }
  },
})
