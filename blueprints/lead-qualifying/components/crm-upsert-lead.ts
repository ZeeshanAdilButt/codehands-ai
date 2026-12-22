import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { CrmCheck, LeadFields, Scoring } from './schemas.ts'

/** Creates or updates the lead in the CRM. An upsert by email, so the same person is never entered twice. */
export default defineComponent({
  kind: 'action',
  name: 'actions/crm-upsert-lead',
  description: 'Creates or updates the lead in the CRM with its score, reasons and status. Keeps the existing owner if there is one.',
  config: z.object({ connection: z.string().default('crm-api'), status: z.enum(['hot', 'nurture']).default('nurture') }),
  connections: ['crm-api'],
  input: z.object({ lead: LeadFields, scoring: Scoring, crm: CrmCheck }),
  output: z.object({ leadId: z.string(), status: z.string(), updated: z.boolean(), dryRun: z.boolean().optional() }),
  async run({ input, config, ctx }) {
    const http = await ctx.connections.http(config.connection)
    const l = input.lead
    const res = await http.request({
      method: 'PUT',
      url: `/leads/${encodeURIComponent(l.email)}`,
      idempotencyKey: ctx.idempotencyKey,
      body: {
        name: l.name, email: l.email, company: l.company, source: l.source, status: config.status, score: input.scoring.score,
        reasons: input.scoring.reasons, nextStep: input.scoring.nextStep, owner: input.crm.accountOwner ?? undefined, message: l.message,
      },
    })
    if (res.status === 202 && (res.body as any)?.dryRun) return { leadId: 'dry-run', status: 'not sent', updated: false, dryRun: true }
    if (res.status >= 300) throw new Error(`CRM answered ${res.status}: ${JSON.stringify(res.body)}`)
    const b = res.body as { id: string; status?: string }
    return { leadId: b.id, status: config.status, updated: b.status === 'updated' }
  },
})
