import { z } from 'zod'
import { defineComponent } from '../define.ts'
import { AttachmentRef, domainOf } from '../schemas.ts'

/** Starts a run from an email. Ingress has already stored the attachments; this checks and shapes the message. */
export default defineComponent({
  kind: 'trigger',
  name: 'triggers/email',
  description: 'An email arrives in a mailbox. Gives the sender, subject, text and a reference to each attachment.',
  config: z.object({ mailbox: z.string().default('orders') }),
  input: z.object({
    messageId: z.string(),
    from: z.string(),
    to: z.string().optional(),
    subject: z.string(),
    body: z.string(),
    attachments: z.array(AttachmentRef).default([]),
    /** When it was sent, as its sender's mail program says. Not every mail has it. */
    date: z.string().optional(),
  }),
  output: z.object({
    messageId: z.string(),
    from: z.string(),
    fromDomain: z.string(),
    /** The mailbox it was sent to, when the mail system says (sales@, purchasing@, accounts@). */
    to: z.string().optional(),
    subject: z.string(),
    body: z.string(),
    attachments: z.array(AttachmentRef),
    date: z.string().optional(),
  }),
  async run({ input }) {
    return { messageId: input.messageId, from: input.from, fromDomain: domainOf(input.from), ...(input.to ? { to: input.to } : {}), subject: input.subject, body: input.body, attachments: input.attachments, ...(input.date ? { date: input.date } : {}) }
  },
})
