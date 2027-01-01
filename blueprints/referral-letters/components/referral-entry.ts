import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { Checked, Entry, spoken } from './schemas.ts'

/** Puts everything on one page for the person who decides, also when nothing could be read or nobody answered. */
export default defineComponent({
  kind: 'code',
  name: 'code/referral-entry',
  description: 'Makes the line for the referral list out of the letter and what became of the question. `queue` and `priority` are always empty: a person fills them in. `why` is what this person should know first.',
  config: z.object({
    /** How long the reply was waited for, for the sentence that says so. */
    waited: z.string().default('three days'),
  }),
  input: z.object({
    filename: z.string(),
    ref: z.string(),
    /** Empty when the file could not be read at all. */
    checked: Checked.nullish(),
    warnings: z.array(z.string()).nullish(),
    /** What the person said about the question: approved, rejected or expired. */
    decision: z.string().nullish(),
    /** The id of the question, when it was sent. */
    sent: z.string().nullish(),
    reply: z.string().nullish(),
    replyFiles: z.array(z.object({ filename: z.string() }).loose()).nullish(),
  }),
  output: z.object({ entry: Entry, why: z.array(z.string()) }),
  async run({ input, config }) {
    const c = input.checked
    const why: string[] = []
    if (!c) why.push('The file could not be read. Open it and fill this in by hand', ...(input.warnings ?? []))
    if (input.reply != null) {
      why.push('The practice answered. Read the answer and correct the fields: nothing was taken over from it')
      if (input.replyFiles?.length) why.push(`The answer has files: ${input.replyFiles.map((f) => f.filename).join(', ')}. They were not read`)
    } else if (input.sent) why.push(`The practice was asked and did not answer in ${config.waited}`)
    else if (input.decision === 'expired') why.push('Nobody looked at the question in time, so it was not sent')
    else if (input.decision === 'rejected') why.push('The question was not sent, because a person said no')
    if (c) {
      why.push(c.priorityWords.length ? `The letter says: ${c.priorityWords.map((s) => `"${s}"`).join(' ')}` : 'No words about how soon were found in the text that was read. Please look in the letter', ...c.notes)
    }
    return {
      entry: {
        file: input.filename,
        document: input.ref,
        // two names or two days are in the notes, and neither is put in the field
        patient: c?.patients.length === 1 ? c.patients[0]! : '',
        birthDate: c?.birthDates.length === 1 && c.patients.length < 2 ? c.birthDates[0]! : '',
        practice: c?.practice ?? '',
        question: c?.question ?? '',
        letterSaysHowSoon: c?.priorityWords ?? [],
        reply: input.reply ?? '',
        open: [...(c?.ask ?? []), ...(c && c.birthDates.length > 1 ? [`dates of birth in the letter: ${c.birthDates.map(spoken).join(' and ')}`] : []), ...(c && c.patients.length > 1 ? [`patients in the file: ${c.patients.join(' and ')}`] : [])],
        queue: '',
        priority: '',
      },
      why,
    }
  },
})
