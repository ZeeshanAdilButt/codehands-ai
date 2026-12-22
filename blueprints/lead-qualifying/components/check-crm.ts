import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { CrmCheck } from './schemas.ts'

/** Looks the person and their company up in the CRM (read only), so a known customer is never treated as new. */
export default defineComponent({
  kind: 'code',
  name: 'code/check-crm',
  description: 'Finds an existing contact by email and an existing account by email domain.',
  config: z.object({ connection: z.string().default('crm') }),
  connections: ['crm'],
  input: z.object({ email: z.string(), emailDomain: z.string(), freeMail: z.boolean() }),
  output: CrmCheck,
  async run({ input, config, ctx }) {
    const db = await ctx.connections.database(config.connection)
    const contact = (await db.query<{ status: string }>('select status from contacts where lower(email) = lower($1)', [input.email]))[0]
    // a company is only recognised by its domain when the domain is the company's own, not a free mailbox
    const account = input.freeMail ? undefined : (await db.query<{ owner: string }>('select owner from accounts where lower(domain) = lower($1)', [input.emailDomain]))[0]
    return { existingContact: !!contact, existingStatus: contact?.status ?? null, knownAccount: !!account, accountOwner: account?.owner ?? null }
  },
})
