import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

/** Setting up who is told when a run waits for a person. The agency owner only (`alerts.write`). See docs/api.md. */
export function mountReviewNotices<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't' | 'json'>) {
  const n = p.reviewNotices
  const view = async (tenant: string) => ({
    ...(await n.settings(tenant)),
    ...n.linkBase(),
    mailConfigured: p.mailer.configured,
    failures: await n.failures(tenant),
    // the people who can sign in and answer here, to pick addresses from
    people: (await p.accounts.members()).filter((m) => m.status === 'active' && (m.tenantId === null || m.tenantId === tenant)).map((m) => ({ email: m.email, name: m.name, role: m.role })),
  })
  app.get('/v1/review-notices', async (c: Context<E>) => c.json(await view(k.t(c))))
  app.put('/v1/review-notices', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ enabled: z.boolean().optional(), emails: z.array(z.string().max(254)).max(200).optional(), webhookUrl: z.string().max(500).nullable().optional(), webhookEnv: z.string().max(60).nullable().optional(), answerLinks: z.boolean().optional(), linkHours: z.number().int().min(1).max(168).optional(), slackButtons: z.object({ botEnv: z.string().max(60), signingEnv: z.string().max(60), channel: z.string().max(80), users: z.array(z.object({ id: z.string().max(30), email: z.string().max(254) })).max(50) }).nullable().optional() }))
    await n.save(k.t(c), b)
    return c.json(await view(k.t(c)))
  })
  app.post('/v1/review-notices/test', async (c: Context<E>) => c.json({ results: await n.test(k.t(c)) }))
}
