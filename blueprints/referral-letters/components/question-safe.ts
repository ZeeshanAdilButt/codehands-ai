import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import { foundOfPatient, Message } from './schemas.ts'

/** The last look at a question before it is sent, after the person who may have changed it. */
export default defineComponent({
  kind: 'decision',
  name: 'decisions/question-safe',
  description: 'Exit `yes` when the question has one email address and holds neither the name nor the date of birth of the patient, however they are written. Exit `no` says in `why` what is wrong. It knows only what was read from the letter. `draft` is the fixed question before a person changed it: a family name that is also an ordinary word passes in small letters only where the draft has that word.',
  config: z.object({}),
  ports: ['yes', 'no'],
  input: z.object({ message: Message, patients: z.array(z.string()), birthDates: z.array(z.string()), draft: Message.nullish() }),
  output: z.object({ ok: z.boolean(), why: z.array(z.string()) }),
  async run({ input }) {
    const { to, subject, text } = input.message
    const why: string[] = []
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to.trim())) why.push('It was not sent: there is no email address of the practice yet')
    const found = foundOfPatient(`${subject}\n${text}`, input.patients, input.birthDates, input.draft ? `${input.draft.subject}\n${input.draft.text}` : '')
    if (found.length) why.push(`It was not sent: it holds the name or the date of birth of the patient (${found.map((f) => `"${f}"`).join(', ')}). Take it out, or say no and call them`)
    return exit(why.length ? 'no' : 'yes', { ok: !why.length, why })
  },
})
