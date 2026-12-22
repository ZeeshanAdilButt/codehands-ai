import { z } from 'zod'
import { defineComponent } from '../define.ts'

/**
 * One call to a named HTTP connection: a generic REST connector, HubSpot, Odoo, Business Central. Which system, which
 * credentials and which limits are the connection's business. A GET is a read; anything else is a write, so it stays
 * off during replay (`dryRun`) and carries the idempotency key, and a read-only connection refuses it anyway.
 */
export default defineComponent({
  kind: 'action',
  name: 'actions/http-request',
  description: 'Calls a path on a named HTTP connection (REST, HubSpot, Odoo, Business Central) and returns the answer.',
  config: z.object({
    connection: z.string(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    /** May hold `{name}` placeholders filled from `input.params`. */
    path: z.string(),
    /** Accept these statuses as success. */
    okStatuses: z.array(z.number()).default([200, 201, 202, 204]),
  }),
  connections: ['*'],
  input: z.object({ params: z.record(z.string(), z.union([z.string(), z.number()])).default({}), body: z.any().optional() }),
  output: z.object({ status: z.number(), body: z.any() }),
  async run({ input, config, ctx }) {
    const path = config.path.replace(/\{(\w+)\}/g, (_m, k) => encodeURIComponent(String(input.params[k] ?? '')))
    if (config.method !== 'GET' && ctx.dryRun) return { status: 0, body: { dryRun: true } }
    const http = await ctx.connections.http(config.connection)
    const r = await http.request({ method: config.method, url: path, body: input.body, idempotencyKey: config.method === 'GET' ? undefined : ctx.idempotencyKey })
    if (!config.okStatuses.includes(r.status)) throw new Error(`${config.connection} answered ${r.status} for ${config.method} ${path}: ${JSON.stringify(r.body).slice(0, 200)}`)
    return { status: r.status, body: r.body }
  },
})
