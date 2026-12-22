import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { LeadFields } from './schemas.ts'

const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'proton.me', 'aol.com'])

/** Starts a run from a web form submission. Cleans the email and notes whether it is a free mailbox. */
export default defineComponent({
  kind: 'trigger',
  name: 'triggers/lead-form',
  description: 'Someone fills in the contact or demo form on the website.',
  config: z.object({ form: z.string().default('contact') }),
  input: z.object({
    name: z.string().min(1),
    email: z.string().regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'not an email address'),
    company: z.string().optional(),
    message: z.string(),
    budget: z.number().optional(),
    teamSize: z.number().optional(),
    source: z.string().optional(),
  }),
  output: LeadFields,
  async run({ input }) {
    const email = input.email.trim().toLowerCase()
    const emailDomain = email.split('@')[1]
    return { ...input, email, emailDomain, freeMail: FREE_MAIL.has(emailDomain) }
  },
})
